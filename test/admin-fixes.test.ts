import { afterEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { setSystemTime } from "bun:test";

const { db } = await import("../src/db");
const store = await import("../src/store");
const { admin, activeLogStreamCount, closeLogStreams } = await import(
  "../src/routes/admin"
);
const secrets = await import("../src/secrets");
const providerKeys = await import("../src/provider-keys");
const breaker = await import("../src/breaker");
const { config } = await import("../src/config");
const { RedisState } = await import("../src/state");

const app = new Hono();
app.route("/admin", admin);

const auth = { "x-api-key": "test-key" };

function jsonHeaders(): Record<string, string> {
  return { ...auth, "content-type": "application/json" };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("test timed out")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

const originalEncryptionKey = process.env.ROUTER_ENCRYPTION_KEY;

afterEach(() => {
  if (originalEncryptionKey === undefined) {
    delete process.env.ROUTER_ENCRYPTION_KEY;
  } else {
    process.env.ROUTER_ENCRYPTION_KEY = originalEncryptionKey;
  }
  closeLogStreams();
});

describe("admin fixes", () => {
  test("CSV export neutralizes formula cells while keeping RFC4180 quoting", async () => {
    store.insertLog({
      method: "POST",
      path: "/v1/messages",
      model: "=cmd|' /C calc'!A0",
      upstreamModel: "formula-model",
      provider: "formula-provider",
      status: 400,
      ok: false,
      latencyMs: 1,
      stream: false,
      inputTokens: 0,
      outputTokens: 0,
      error: "+SUM(1,2)",
      keyName: "@evil",
    });

    const res = await app.request(
      `/admin/logs/export.csv?q=${encodeURIComponent("formula-model")}&include_test=1`,
      { headers: auth },
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("'=cmd|' /C calc'!A0");
    expect(text).toContain("\"'+SUM(1,2)\"");
    expect(text).not.toMatch(/(^|,)=cmd/m);
    expect(text).not.toMatch(/(^|,)\+SUM/m);
  });

  test("provider test refuses a base_url change for a saved provider", async () => {
    const provider = store.createProvider({
      name: "ProbeSaved",
      type: "openai",
      base_url: "http://127.0.0.1:1/v1",
      api_key: "sk-saved-do-not-exfiltrate",
      enabled: true,
    });
    try {
      const res = await app.request("/admin/providers/test", {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({
          id: provider.id,
          base_url: "http://127.0.0.1:2/attacker",
        }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(String(body.error?.message)).toContain(
        "base_url cannot be changed when testing a saved provider",
      );
    } finally {
      store.deleteProvider(provider.id);
    }
  });

  test("provider test still probes an unsaved form provider", async () => {
    const mock = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/models") {
          return Response.json({ data: [{ id: "acme/unsaved-model" }] });
        }
        if (url.pathname === "/v1/chat/completions") {
          return Response.json(
            { error: { message: "unknown model" } },
            { status: 404 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const res = await app.request("/admin/providers/test", {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({
          type: "openai",
          base_url: `http://127.0.0.1:${mock.port}/v1`,
          api_key: "sk-unsaved-form-key",
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.ok).toBe(true);
      expect(body.modelCount).toBe(1);
    } finally {
      mock.stop(true);
    }
  });

  test("closeLogStreams terminates an open log SSE stream", async () => {
    expect(activeLogStreamCount()).toBe(0);
    const res = await app.request("/admin/logs/stream", { headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control") || "").toContain("no-store");
    const reader = res.body!.getReader();

    const first = await withDeadline(reader.read(), 2000);
    expect(first.done).toBe(false);

    // Wait until the stream registers its closer.
    for (let i = 0; i < 50 && activeLogStreamCount() === 0; i++) {
      await sleep(5);
    }
    expect(activeLogStreamCount()).toBe(1);

    closeLogStreams();
    const drained = (async () => {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) return true;
      }
    })();
    expect(await withDeadline(drained, 2000)).toBe(true);
    expect(activeLogStreamCount()).toBe(0);
  });

  test("pruneLogs keeps the newest N rows even when ids have gaps", () => {
    const original = {
      logRetentionDays: config.logRetentionDays,
      logMaxRows: config.logMaxRows,
      auditMaxRows: config.auditMaxRows,
    };
    const saved = db
      .query<Record<string, any>, []>("SELECT * FROM logs ORDER BY id")
      .all();
    try {
      store.clearLogs();
      const ids: number[] = [];
      for (let i = 0; i < 5; i++) {
        ids.push(
          store.insertLog({
            method: "POST",
            path: "/v1/messages",
            model: `gap-${i}`,
            upstreamModel: `gap-${i}`,
            provider: "gap-provider",
            status: 200,
            ok: true,
            latencyMs: 1,
            stream: false,
            inputTokens: 0,
            outputTokens: 0,
          }),
        );
      }
      // Age pruning creates id gaps before the row cap runs.
      db.run("DELETE FROM logs WHERE id IN (?, ?)", [ids[1]!, ids[3]!]);

      Object.assign(config, {
        logRetentionDays: 0,
        logMaxRows: 2,
        auditMaxRows: original.auditMaxRows,
      });
      const deleted = store.pruneLogs();
      expect(deleted).toBe(1);
      const remaining = db
        .query<{ id: number }, []>("SELECT id FROM logs ORDER BY id")
        .all()
        .map((row) => row.id);
      expect(remaining).toEqual([ids[2], ids[4]]);
    } finally {
      Object.assign(config, original);
      store.clearLogs();
      for (const row of saved) {
        const cols = Object.keys(row);
        db.run(
          `INSERT INTO logs (${cols.join(", ")}) VALUES (${cols
            .map(() => "?")
            .join(", ")})`,
          cols.map((col) => row[col]),
        );
      }
    }
  });

  test("deleteProvider removes its pooled provider_keys", () => {
    const provider = store.createProvider({
      name: "CascadeDelete",
      type: "openai",
      base_url: "http://127.0.0.1:1/v1",
      api_key: "sk-cascade",
      enabled: true,
    });
    providerKeys.addProviderKey(provider.id, "pool", "sk-pool-cascade");
    expect(providerKeys.listProviderKeys(provider.id).length).toBe(1);

    expect(store.deleteProvider(provider.id)).toBe(true);
    expect(providerKeys.listProviderKeys(provider.id).length).toBe(0);
    const row = db
      .query<{ c: number }, [string]>(
        "SELECT COUNT(*) AS c FROM provider_keys WHERE provider_id = ?",
      )
      .get(provider.id);
    expect(row?.c).toBe(0);
    expect(store.deleteProvider(provider.id)).toBe(false);
  });

  test("decryptSecret returns empty string for unreadable ciphertext", () => {
    const originalError = console.error;
    console.error = () => {};
    try {
      process.env.ROUTER_ENCRYPTION_KEY = "key-one";
      const encrypted = secrets.encryptSecret("sk-super-secret-value");
      expect(encrypted.startsWith("enc:v1:")).toBe(true);

      process.env.ROUTER_ENCRYPTION_KEY = "key-two";
      expect(secrets.decryptSecret(encrypted)).toBe("");
      expect(secrets.secretHint(encrypted)).toBe("••••(unreadable)");

      delete process.env.ROUTER_ENCRYPTION_KEY;
      expect(secrets.decryptSecret(encrypted)).toBe("");
      expect(secrets.secretHint(encrypted)).toBe("••••(unreadable)");
    } finally {
      console.error = originalError;
    }
  });

  test("Redis state fails fast during the outage cooldown", async () => {
    let evalCalls = 0;
    const fakeClient = {
      connected: true,
      connect: async () => {},
      eval: async () => {
        evalCalls += 1;
        throw new Error("redis is down");
      },
    } as unknown as Bun.RedisClient;

    const state = new RedisState("redis://127.0.0.1:6379", {
      client: fakeClient,
      failureCooldownMs: 50,
    });

    const first = await state.incrWindow("cooldown-window", 1_000);
    expect(first.count).toBe(1);
    expect(evalCalls).toBe(1);

    // Within the cooldown window the in-memory fallback answers immediately
    // without attempting another Redis call.
    const second = await state.incrWindow("cooldown-window", 1_000);
    expect(second.count).toBe(2);
    expect(evalCalls).toBe(1);

    await sleep(70);
    const third = await state.incrWindow("cooldown-window", 1_000);
    expect(third.count).toBe(3);
    expect(evalCalls).toBe(2);
  });

  test("web search settings round-trip through /admin/settings with masked secrets", async () => {
    store.setSetting("web_search_config", {});
    try {
      const save = await app.request("/admin/settings", {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({
          web_search_config: {
            provider: "searxng",
            endpoint: "https://search.example.com/search",
            searxngUrl: "https://searxng.example.com",
            apiKey: "search-secret",
            braveApiKey: "brave-secret",
            maxUses: 7,
            cacheTtlMs: 0,
          },
        }),
      });
      expect(save.status).toBe(200);
      const saved = (await save.json()) as any;
      expect(saved.web_search.provider).toBe("searxng");
      expect(saved.web_search.endpoint).toBe("https://search.example.com/search");
      expect(saved.web_search.searxngUrl).toBe("https://searxng.example.com");
      expect(saved.web_search.maxUses).toBe(7);
      expect(saved.web_search.cacheTtlMs).toBe(0);
      expect(saved.web_search.hasApiKey).toBe(true);
      expect(saved.web_search.hasBraveApiKey).toBe(true);
      expect(JSON.stringify(saved)).not.toContain("search-secret");
      expect(JSON.stringify(saved)).not.toContain("brave-secret");

      const get = await app.request("/admin/settings", { headers: auth });
      expect(get.status).toBe(200);
      const loaded = (await get.json()) as any;
      expect(loaded.web_search.provider).toBe("searxng");
      expect(loaded.web_search.hasTavilyApiKey).toBe(false);

      const bad = await app.request("/admin/settings", {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ web_search_config: { provider: "bogus" } }),
      });
      expect(bad.status).toBe(400);
    } finally {
      store.setSetting("web_search_config", {});
    }
  });

  test("breaker failure counts decay after the decay window", () => {
    const originalThreshold = config.breakerFailureThreshold;
    const originalCooldown = config.breakerCooldownMs;
    const t0 = new Date("2030-01-01T00:00:00.000Z").getTime();
    try {
      Object.assign(config, {
        breakerFailureThreshold: 3,
        breakerCooldownMs: 1_000,
      });
      breaker.resetBreakers();
      setSystemTime(t0);
      breaker.onFailure("decay");
      breaker.onFailure("decay");
      let snapshot = breaker
        .breakerSnapshot()
        .find((b) => b.id === "decay");
      expect(snapshot?.failures).toBe(2);
      expect(snapshot?.state).toBe("closed");

      setSystemTime(t0 + breaker.FAILURE_DECAY_MS + 1_000);
      breaker.onFailure("decay");
      snapshot = breaker.breakerSnapshot().find((b) => b.id === "decay");
      expect(snapshot?.failures).toBe(1);
      expect(snapshot?.state).toBe("closed");
    } finally {
      setSystemTime();
      breaker.resetBreakers();
      Object.assign(config, {
        breakerFailureThreshold: originalThreshold,
        breakerCooldownMs: originalCooldown,
      });
    }
  });
});
