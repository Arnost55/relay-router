#!/usr/bin/env bun
import { Hono } from "hono";
import { config } from "./config";
import { db } from "./db";
import {
  pruneLogsChunked,
  seedDefaultProvider,
  warnAboutSecretEncryption,
} from "./store";
import { pruneRateLimits } from "./limits";
import { sharedStateStatus } from "./state";
import { renderMetrics } from "./metrics";
import { corsMiddleware, securityHeaders } from "./middleware";
import { bodyLimitMiddleware, MAX_ADMIN_BODY_BYTES, MAX_PUBLIC_JSON_BYTES } from "./body-limit";
import { timingSafeEqualString } from "./constant-time";
import { otelMiddleware, shutdownOtel } from "./otel";
import { v1 } from "./routes/v1";
import { openai } from "./routes/openai";
import { admin, closeLogStreams } from "./routes/admin";
import { adminAccess } from "./routes/admin-access";
import { adminInsights } from "./routes/admin-insights";
import { adminOidc } from "./routes/admin-oidc";
import { oidcProvider } from "./routes/oidc-provider";
import { adminOps } from "./routes/admin-ops";
import { checkDatabaseWritable } from "./backup";
import { dashboard } from "./routes/dashboard";
import { oauth } from "./routes/oauth";
import { managed } from "./routes/managed";
import { mcp } from "./routes/mcp";
import {
  closeShutdownStreams,
  shutdownStreamMiddleware,
} from "./shutdown-stream";
import { migrateWebSearchEnterpriseConnector } from "./web-search-mcp";

seedDefaultProvider();
warnAboutSecretEncryption();
try {
  migrateWebSearchEnterpriseConnector();
} catch (error) {
  console.warn("[router] web-search connector migration failed:", error);
}

const app = new Hono();

// Correlate requests across logs and responses.
app.use("*", async (c, next) => {
  const incoming = c.req.header("x-request-id") || "";
  const requestId = /^[A-Za-z0-9._-]{1,128}$/.test(incoming)
    ? incoming
    : crypto.randomUUID();
  c.set("requestId", requestId);
  c.header("x-request-id", requestId);
  await next();
});

app.use("*", otelMiddleware);
app.use("*", shutdownStreamMiddleware);
app.use("*", securityHeaders);
app.use("*", corsMiddleware);
app.use("/admin/*", bodyLimitMiddleware(MAX_ADMIN_BODY_BYTES));
app.use("/v1/*", bodyLimitMiddleware(MAX_PUBLIC_JSON_BYTES));

app.get("/health", (c) =>
  c.json({
    status: "ok",
    version: config.version,
    uptime: Math.round(process.uptime()),
  }),
);

app.get("/livez", (c) => c.json({ status: "ok" }));

let readyzWritableCache: {
  at: number;
  result: ReturnType<typeof checkDatabaseWritable>;
} | null = null;

function cachedWritableProbe(): ReturnType<typeof checkDatabaseWritable> {
  if (readyzWritableCache && Date.now() - readyzWritableCache.at < 5000) {
    return readyzWritableCache.result;
  }
  const result = checkDatabaseWritable();
  readyzWritableCache = { at: Date.now(), result };
  return result;
}

app.get("/readyz", (c) => {
  try {
    db.query("SELECT 1 AS ok").get();
  } catch (err) {
    console.error(
      "[router] readiness database check failed:",
      err instanceof Error ? err.message : String(err),
    );
    return c.json(
      {
        status: "unavailable",
        checks: { database: "error", writable: "unknown" },
      },
      503,
    );
  }
  const writable = cachedWritableProbe();
  if (!writable.ok) {
    console.error(
      "[router] readiness writable check failed:",
      writable.error ?? "database is not writable",
    );
    return c.json(
      {
        status: "unavailable",
        checks: { database: "ok", writable: "error" },
      },
      503,
    );
  }
  const sharedState = sharedStateStatus();
  return c.json({
    status: "ready",
    version: config.version,
    checks: {
      database: "ok",
      writable: "ok",
      shared_state: sharedState.degraded ? "degraded" : "ok",
    },
  });
});

app.get("/metrics", (c) => {
  if (config.metricsToken) {
    const header = c.req.header("x-metrics-token");
    const match = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") || "");
    const bearer = match?.[1]?.trim();
    if (
      !timingSafeEqualString(header ?? "", config.metricsToken) &&
      !timingSafeEqualString(bearer ?? "", config.metricsToken)
    ) {
      return c.text("unauthorized", 401);
    }
  }
  return c.body(renderMetrics(), 200, {
    "content-type": "text/plain; version=0.0.4; charset=utf-8",
  });
});

app.route("/v1", v1);
app.route("/v1", openai);
app.route("/admin", admin);
app.route("/admin", adminAccess);
app.route("/admin", adminInsights);
app.route("/admin", adminOps);
app.route("/admin", adminOidc);
app.route("/", managed);
app.route("/", mcp);
app.route("/", oauth);
app.route("/", oidcProvider);
app.route("/", dashboard);

app.notFound((c) => {
  if (c.req.path.startsWith("/v1/")) {
    return c.json(
      {
        type: "error",
        error: { type: "not_found_error", message: `no route for ${c.req.path}` },
      },
      404,
    );
  }
  return c.json({ error: { message: "not found" } }, 404);
});

app.onError((err, c) => {
  console.error("[router] unhandled error:", err);
  return c.json(
    {
      type: "error",
      error: {
        type: "api_error",
        message: "internal server error",
        ...(c.get("requestId") ? { request_id: c.get("requestId") } : {}),
      },
    },
    500,
  );
});

const server = Bun.serve({
  port: config.port,
  hostname: config.host,
  // Expose the Bun server to handlers so `clientIp()` can read the socket peer.
  fetch: (request, srv) => app.fetch(request, { server: srv }),
  maxRequestBodySize: config.maxBodyBytes,
  idleTimeout: 255,
});

// Periodic maintenance: prune old logs, checkpoint WAL, drop stale limiter state.
// Pruning yields between delete chunks so it never stalls request handling;
// runtime checkpoints use PASSIVE (TRUNCATE is reserved for shutdown).
let maintenanceTask: Promise<void> | null = null;
function runMaintenance(label: string): void {
  if (maintenanceTask) return;
  const task = (async () => {
    try {
      await pruneLogsChunked();
      if (db.dialect === "sqlite") {
        db.exec("PRAGMA wal_checkpoint(PASSIVE);");
        db.exec("PRAGMA optimize;");
      }
      pruneRateLimits();
    } catch (err) {
      console.error(`[router] ${label} failed:`, err);
    }
  })().finally(() => {
    if (maintenanceTask === task) maintenanceTask = null;
  });
  maintenanceTask = task;
}

// Defer the first prune so it never blocks the listening socket on startup.
setTimeout(() => {
  runMaintenance("initial prune");
}, 5000).unref?.();

const maintenance = setInterval(() => {
  runMaintenance("maintenance");
}, 6 * 60 * 60 * 1000);
(maintenance as { unref?: () => void }).unref?.();

console.log(`
  ┌──────────────────────────────────────────────┐
   Relay · LLM gateway
   ▸ listening   http://${config.host}:${server.port}
   ▸ datastore   ${db.dialect === "postgres" ? `PostgreSQL (${config.databaseUrlRedacted})` : `SQLite (${config.dataDir})`}
   ▸ dashboard   http://localhost:${server.port}/
   ▸ API         http://localhost:${server.port}/v1/messages
   ▸ health      http://localhost:${server.port}/health
  └──────────────────────────────────────────────┘
`);

if (config.generatedMasterKey) {
  console.log(`  Master key (temporary): ${config.masterKey}\n`);
}

let shuttingDown = false;
let shutdownFinished = false;
async function finishShutdown(timedOut: boolean): Promise<void> {
  if (shutdownFinished) return;
  shutdownFinished = true;
  if (timedOut) {
    console.warn("[router] graceful shutdown timed out — forcing active connections closed");
    try {
      void server.stop(true);
    } catch {
      /* ignore */
    }
  }
  try {
    await shutdownOtel();
  } catch {
    /* ignore */
  }
  clearInterval(maintenance);
  try {
    await maintenanceTask;
  } catch {
    /* ignore */
  }
  if (db.dialect === "sqlite") {
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      /* ignore */
    }
  }
  try {
    db.close();
  } catch {
    /* ignore */
  }
  process.exit(0);
}

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[router] ${signal} received — draining connections…`);

  const force = setTimeout(() => {
    void finishShutdown(true);
  }, 10_000);
  (force as { unref?: () => void }).unref?.();

  // Active SSE streams never end on their own; send a terminal error frame and
  // close them so stop() can drain rather than waiting for the force timer.
  closeShutdownStreams();
  closeLogStreams();

  try {
    await server.stop(false);
  } catch (err) {
    console.error("[router] error stopping server:", err);
  }
  clearTimeout(force);
  await finishShutdown(false);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
if (process.platform === "win32") {
  process.on("SIGBREAK", () => void shutdown("SIGBREAK"));
}

// Log unexpected background errors, but exit on a truly uncaught exception so
// the process can be restarted cleanly instead of continuing with a possibly
// half-initialized database/transaction state.
process.on("unhandledRejection", (reason) => {
  console.error("[router] unhandled rejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[router] uncaught exception:", err);
  process.exit(1);
});
