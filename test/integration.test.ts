import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

// Configure the app *before* importing modules that read config at load time.
const dataDir = mkdtempSync(join(tmpdir(), "relay-test-"));
process.env.DATA_DIR = dataDir;
process.env.ROUTER_MASTER_KEY = "test-key";
process.env.MODEL_CACHE_TTL_MS = "1";
process.env.ROUTER_ENCRYPTION_KEY = "integration-encryption-key";

const { db } = await import("../src/db");
const store = await import("../src/store");
const { getCatalog, invalidateCatalog } = await import("../src/catalog");
const { v1 } = await import("../src/routes/v1");
const { admin } = await import("../src/routes/admin");
const { aliasFor } = await import("../src/model-exposure");

let lastHeaders: Record<string, string> = {};
let lastBody = "";
let lastCatalogAuth = "";
let server: ReturnType<typeof Bun.serve>;

const app = new Hono();
app.route("/v1", v1);
app.route("/admin", admin);

const auth = { "x-api-key": "test-key" };

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/_last") return Response.json(lastHeaders);
      if (url.pathname === "/_last-body") return Response.json(lastBody ? JSON.parse(lastBody) : null);
      if (url.pathname === "/_last-auth") return Response.json(lastCatalogAuth);
      if (url.pathname === "/badauth/v1/models") {
        return Response.json({ data: [{ id: "acme/claude-bad-auth", name: "Bad" }] });
      }
      if (url.pathname === "/badauth/v1/messages") {
        return new Response(
          JSON.stringify({
            type: "error",
            error: {
              type: "authentication_error",
              message: "Invalid 'Authorization' header or token.",
            },
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/v1/messages") {
        lastHeaders = Object.fromEntries(req.headers.entries());
      }

      if (url.pathname === "/v1/models") {
        lastCatalogAuth = req.headers.get("authorization") || "";
        return Response.json({
          data: [
            {
              id: "acme/claude-sonnet-mock",
              name: "Claude Sonnet Mock",
              description: "A mock Claude",
              max_input_tokens: 1_000_000,
            },
            { id: "acme/claude-bad", name: "Bad Claude" },
            { id: "z-ai/glm-4.6", name: "GLM 4.6" },
          ],
        });
      }

      if (url.pathname === "/v1/messages/count_tokens") {
        return Response.json({ input_tokens: 42 });
      }

      if (url.pathname === "/v1/chat/completions") {
        const body = (await req.json()) as any;
        if (body.stream) {
          const encoder = new TextEncoder();
          const frames = [
            `data: ${JSON.stringify({ choices: [{ delta: { content: "Hello" } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: { content: " world" } }] })}\n\n`,
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 10, completion_tokens: 2 },
            })}\n\n`,
            "data: [DONE]\n\n",
          ];
          return new Response(
            new ReadableStream({
              start(controller) {
                for (const frame of frames) controller.enqueue(encoder.encode(frame));
                controller.close();
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return Response.json({
          choices: [{ message: { content: "Hello world" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        });
      }

      if (url.pathname === "/v1/messages") {
        const raw = await req.text();
        lastBody = raw;
        const body = JSON.parse(raw) as any;
        if (body.safeguards) {
          return Response.json({
            id: "msg_safeguards",
            type: "message",
            role: "assistant",
            model: body.model,
            content: [
              {
                type: "server_tool_use",
                id: "srvtoolu_server_keep_unchanged",
                name: "web_search",
                input: { query: "kept" },
              },
              {
                type: "web_search_tool_result",
                tool_use_id: "srvtoolu_server_keep_unchanged",
                content: [
                  {
                    type: "web_search_result",
                    title: "Example",
                    url: "https://example.com/kept",
                  },
                ],
              },
              {
                type: "tool_use",
                id: "toolu_client_keep_unchanged",
                name: "get",
                input: { a: 1 },
              },
              { type: "text", text: "done" },
            ],
            stop_reason: "tool_use",
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
            safeguard_results: [
              { id: "sg_1", verdict: "allow", details: { nested: { unknown: true } } },
            ],
          });
        }
        if (String(body.model).includes("claude-bad")) {
          return new Response(
            JSON.stringify({
              type: "error",
              error: { type: "invalid_request_error", message: "upstream says no" },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        if (String(body.model).includes("unauth")) {
          return new Response(
            JSON.stringify({
              type: "error",
              error: {
                type: "authentication_error",
                message: "Invalid 'Authorization' header or token.",
              },
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          );
        }
        if (body.stream) {
          const encoder = new TextEncoder();
          const frames = [
            `event: message_start\ndata: ${JSON.stringify({
              type: "message_start",
              message: {
                id: "msg_mock",
                type: "message",
                role: "assistant",
                model: body.model,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 5, output_tokens: 0 },
              },
            })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "claude-stream" },
            })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({
              type: "content_block_stop",
              index: 0,
            })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({
              type: "message_delta",
              delta: { stop_reason: "end_turn", stop_sequence: null },
              usage: { output_tokens: 2 },
            })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
          ];
          return new Response(
            new ReadableStream({
              start(controller) {
                for (const frame of frames) controller.enqueue(encoder.encode(frame));
                controller.close();
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return Response.json({
          id: "msg_mock",
          type: "message",
          role: "assistant",
          model: body.model,
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 3, output_tokens: 1 },
        });
      }

      return new Response("not found", { status: 404 });
    },
  });

  store.createProvider({
    name: "Mock",
    type: "commandcode",
    base_url: `http://127.0.0.1:${server.port}/v1`,
    api_key: "mock-key",
    enabled: true,
  });
  invalidateCatalog();
  await getCatalog(true);
});

afterAll(() => {
  try {
    server.stop(true);
  } catch {
    /* ignore */
  }
  // Do not close db: test files share the process/module cache, and other
  // suites still use it. The preload setup removes the temp dir on exit.
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* ignore */
  }
});

describe("wire fidelity integration", () => {
  test("forwards anthropic-beta and anthropic-version to a native upstream", async () => {
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: {
        ...auth,
        "content-type": "application/json",
        "anthropic-beta": "context-1m-2025-08-07",
      },
      body: JSON.stringify({
        model: "claude-sonnet-mock",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);

    const seen = (await (
      await fetch(`http://127.0.0.1:${server.port}/_last`)
    ).json()) as Record<string, string>;
    expect(seen["anthropic-beta"]).toBe("context-1m-2025-08-07");
    expect(seen["anthropic-version"]).toBeDefined();
  });

  test("/v1/models exposes Claude-visible metadata", async () => {
    const res = await app.request("/v1/models", { headers: auth });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    const model = json.data.find((m: any) => m.id === "claude-sonnet-mock");
    expect(model.description).toBe("A mock Claude");
    expect(model.max_input_tokens).toBe(1_000_000);
    expect(model.supports_1m).toBe(true);
    expect(model.anthropic_family_tier).toBe("sonnet");
  });

  test("returns native upstream error bodies verbatim", async () => {
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-bad",
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain("upstream says no");
  });

  test("count_tokens proxies to the native upstream value", async () => {
    const res = await app.request("/v1/messages/count_tokens", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-mock",
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.input_tokens).toBe(42);
  });

  test("open-weight streaming flows through the app with a non-zero input estimate", async () => {
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        model: "glm-4.6",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("event: message_start");
    expect(text).toContain("text_delta");
    expect(text).toContain("Hello");
    expect(text).toContain("event: message_stop");
    expect(text).not.toContain('"input_tokens":0');
  });

  test("Claude streaming is passed through untouched", async () => {
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-mock",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("event: message_start");
    expect(text).toContain("claude-stream");
    expect(text).toContain("event: message_stop");
  });

  test("client keys enforce model allow-lists, attribute logs, and revoke", async () => {
    const keys = await import("../src/keys");
    const created = keys.createApiKey({
      name: "Allowlist key",
      scope: "inference",
      allowedModels: ["glm-*"],
    });
    const keyed = {
      "x-api-key": created.secret,
      "content-type": "application/json",
    };

    const allowed = await app.request("/v1/messages", {
      method: "POST",
      headers: keyed,
      body: JSON.stringify({
        model: "glm-4.6",
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(allowed.status).toBe(200);

    const forbidden = await app.request("/v1/messages", {
      method: "POST",
      headers: keyed,
      body: JSON.stringify({
        model: "claude-sonnet-mock",
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(forbidden.status).toBe(403);
    const forbiddenBody = (await forbidden.json()) as any;
    expect(forbiddenBody.error.type).toBe("permission_error");

    const logsRes = await app.request("/admin/logs?limit=10", { headers: auth });
    const logs = (await logsRes.json()) as any;
    expect(
      logs.logs.some((l: any) => l.key_name === "Allowlist key"),
    ).toBe(true);

    keys.revokeApiKey(created.key.id);
    const revoked = await app.request("/v1/messages", {
      method: "POST",
      headers: keyed,
      body: JSON.stringify({
        model: "glm-4.6",
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(revoked.status).toBe(401);
  });

  test("hidden models are not routable via /v1", async () => {
    store.setModelVisibility("glm-4.6", false);
    try {
      const res = await app.request("/v1/messages", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          model: "glm-4.6",
          max_tokens: 8,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(res.status).toBe(404);
      const body = (await res.json()) as any;
      expect(body.error.type).toBe("not_found_error");
    } finally {
      store.setModelVisibility("glm-4.6", true);
    }
  });

  test("rate limiter consumes tokens and reports retry-after", async () => {
    const limits = await import("../src/limits");
    limits.resetRateLimits();
    expect(limits.takeToken("limit-key", 2, 1000).ok).toBe(true);
    expect(limits.takeToken("limit-key", 2, 1000).ok).toBe(true);
    const third = limits.takeToken("limit-key", 2, 1000);
    expect(third.ok).toBe(false);
    expect(third.retryAfter).toBeGreaterThan(0);
  });

  test("admin log filters, detail with error body, CSV export, and test-traffic exclusion", async () => {
    const fail = await app.request("/v1/messages", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-bad",
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(fail.status).toBe(400);

    const errRes = await app.request("/admin/logs?status=error&limit=50", {
      headers: auth,
    });
    const errJson = (await errRes.json()) as any;
    expect(errJson.logs.length).toBeGreaterThan(0);
    expect(errJson.logs.every((l: any) => l.ok === 0)).toBe(true);

    const target = errJson.logs.find((l: any) => l.model === "claude-bad");
    expect(target).toBeTruthy();

    const detail = await app.request("/admin/logs/" + target.id, {
      headers: auth,
    });
    const detailJson = (await detail.json()) as any;
    expect(detailJson.log.error).toContain("upstream says no");
    expect(detailJson.log.error_body).toContain("upstream says no");

    const csv = await app.request("/admin/logs/export.csv?limit=10", {
      headers: auth,
    });
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type") || "").toContain("text/csv");
    expect(await csv.text()).toContain("id,ts,model");

    // Test pings are excluded from default stats but visible when asked.
    const before = (await (await app.request("/admin/stats", { headers: auth })).json() as any)
      .stats.total;
    const ping = await app.request("/admin/models/test", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ model: "glm-4.6" }),
    });
    expect(ping.status).toBe(200);
    const after = (await (await app.request("/admin/stats", { headers: auth })).json() as any)
      .stats.total;
    const withTest = (
      await (
        await app.request("/admin/stats?include_test=1", { headers: auth })
      ).json() as any
    ).stats.total;
    expect(after).toBe(before);
    expect(withTest).toBeGreaterThan(after);
  });

  test("provider probe, reorder, bulk visibility, and timeseries", async () => {
    const providers = (
      await (
        await app.request("/admin/providers", { headers: auth })
      ).json() as any
    ).providers;
    const mock = providers.find((p: any) => p.name === "Mock");
    expect(mock).toBeTruthy();

    const probeRes = await app.request("/admin/providers/test", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ id: mock.id }),
    });
    const probe = (await probeRes.json()) as any;
    expect(probe.ok).toBe(true);
    expect(probe.modelCount).toBeGreaterThanOrEqual(3);

    const reorder = await app.request("/admin/providers/reorder", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ ids: [mock.id] }),
    });
    expect(reorder.status).toBe(200);

    const bulkHide = await app.request("/admin/models/visibility/bulk", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ providerId: mock.id, visible: false }),
    });
    expect(bulkHide.status).toBe(200);
    const hidden = (await (
      await app.request("/v1/models", { headers: auth })
    ).json() as any).data;
    expect(hidden.length).toBe(0);

    await app.request("/admin/models/visibility/bulk", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ providerId: mock.id, visible: true }),
    });
    const visible = (await (
      await app.request("/v1/models", { headers: auth })
    ).json() as any).data;
    expect(visible.length).toBeGreaterThan(0);

    const tsRes = await app.request("/admin/stats/timeseries?hours=24", {
      headers: auth,
    });
    const ts = (await tsRes.json()) as any;
    expect(Array.isArray(ts.points)).toBe(true);
  });

  test("cost tracking, per-key budgets, and exact response cache", async () => {
    const { config } = await import("../src/config");
    const keys = await import("../src/keys");

    await app.request("/admin/settings", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        model_prices: { "glm-4.6": { input: 1000, output: 2000 } },
      }),
    });

    const call = (message: string) =>
      app.request("/v1/messages", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          model: "glm-4.6",
          max_tokens: 16,
          messages: [{ role: "user", content: message }],
        }),
      });

    const first = await call("cost check");
    expect(first.status).toBe(200);

    const logs = (await (
      await app.request("/admin/logs?model=glm-4.6&limit=50", { headers: auth })
    ).json() as any).logs;
    const priced = logs.find((l: any) => l.cached === 0 && l.cost_usd > 0);
    expect(priced).toBeTruthy();
    // 10 input @ $1000/1M + 2 output @ $2000/1M = 0.014
    expect(priced.cost_usd).toBeCloseTo(0.014, 5);

    const stats = (await (
      await app.request("/admin/stats", { headers: auth })
    ).json() as any).stats;
    expect(stats.costUsd).toBeGreaterThan(0);

    // Exact-match cache (tenant-scoped).
    (config as any).responseCacheTtlMs = 60_000;
    const miss = await call("cache me");
    expect(miss.status).toBe(200);
    expect(miss.headers.get("x-router-cache")).toBeNull();
    const hit = await call("cache me");
    expect(hit.status).toBe(200);
    expect(hit.headers.get("x-router-cache")).toBe("hit");

    const cacheLogs = (await (
      await app.request("/admin/logs?provider=cache&limit=5", { headers: auth })
    ).json() as any).logs;
    expect(cacheLogs.some((l: any) => l.cached === 1)).toBe(true);

    // Budget enforcement: first request accrues spend, second is blocked.
    const budgetKey = keys.createApiKey({
      name: "Budget key",
      allowedModels: ["glm-*"],
      budgetUsd: 0.000001,
      budgetPeriod: "total",
    });
    const keyed = { "x-api-key": budgetKey.secret };
    const okRes = await app.request("/v1/messages", {
      method: "POST",
      headers: { ...keyed, "content-type": "application/json" },
      body: JSON.stringify({
        model: "glm-4.6",
        max_tokens: 8,
        messages: [{ role: "user", content: "budget one" }],
      }),
    });
    expect(okRes.status).toBe(200);

    const over = await app.request("/v1/messages", {
      method: "POST",
      headers: { ...keyed, "content-type": "application/json" },
      body: JSON.stringify({
        model: "glm-4.6",
        max_tokens: 8,
        messages: [{ role: "user", content: "budget two" }],
      }),
    });
    expect(over.status).toBe(402);
    const overJson = (await over.json()) as any;
    expect(overJson.error.type).toBe("billing_error");

    (config as any).responseCacheTtlMs = 0;
  });

  test("request-class routing maps auxiliary traffic and respects allow-lists", async () => {
    const keys = await import("../src/keys");
    await app.request("/admin/settings", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        request_class_models: { auxiliary: "glm-4.6" },
      }),
    });

    const call = (extraHeaders = {}, keyHeader) =>
      app.request("/v1/messages", {
        method: "POST",
        headers: {
          ...(keyHeader ? { "x-api-key": keyHeader } : auth),
          "content-type": "application/json",
          ...extraHeaders,
        },
        body: JSON.stringify({
          model: "claude-sonnet-mock",
          max_tokens: 8,
          messages: [{ role: "user", content: "aux" }],
        }),
      });

    const plain = (await (await call()).json()) as any;
    expect(plain.content[0].text).toBe("ok");

    const routed = (await (
      await call({ "x-claude-code-request-class": "auxiliary" })
    ).json()) as any;
    expect(routed.content[0].text).toBe("Hello world");

    // A key limited to claude-* must not be routed onto glm via the header.
    const claudeOnly = keys.createApiKey({
      name: "Claude only",
      allowedModels: ["claude-*"],
    });
    const guarded = (await (
      await call({ "x-claude-code-request-class": "auxiliary" }, claudeOnly.secret)
    ).json()) as any;
    expect(guarded.content[0].text).toBe("ok");
  });

  test("Claude exposure renames models and routes aliases", async () => {
    const setExposure = (mode: string) =>
      app.request("/admin/settings", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ claude_exposure: mode }),
      });

    const glmAlias = aliasFor("glm-4.6");

    await setExposure("all");
    const all = (await (
      await app.request("/v1/models", { headers: auth })
    ).json()) as any;
    const ids = all.data.map((m: any) => m.id);
    expect(ids).toContain(glmAlias);
    expect(ids).toContain("claude-sonnet-mock");
    for (const id of ids) expect(id).toMatch(/^[a-z0-9-]+$/);

    const aliasRes = await app.request("/v1/messages", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        model: glmAlias,
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const aliasJson = (await aliasRes.json()) as any;
    expect(aliasJson.content[0].text).toBe("Hello world");
    expect(aliasJson.model).toBe(glmAlias);

    const nativeJson = (await (
      await app.request("/v1/messages", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          model: "glm-4.6",
          max_tokens: 8,
          messages: [{ role: "user", content: "hi" }],
        }),
      })
    ).json()) as any;
    expect(nativeJson.content[0].text).toBe("Hello world");

    const one = await app.request(`/v1/models/${glmAlias}`, { headers: auth });
    expect(one.status).toBe(200);
    expect(((await one.json()) as any).id).toBe(glmAlias);

    store.setModelVisibility("glm-4.6", false);
    try {
      await setExposure("selected");
      const selected = (await (
        await app.request("/v1/models", { headers: auth })
      ).json()) as any;
      expect(selected.data.some((m: any) => m.id === glmAlias)).toBe(false);

      await setExposure("all");
      const allAgain = (await (
        await app.request("/v1/models", { headers: auth })
      ).json()) as any;
      expect(allAgain.data.some((m: any) => m.id === glmAlias)).toBe(true);

      // "all" also routes the hidden model through its alias.
      const hiddenAlias = (await (
        await app.request("/v1/messages", {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({
            model: glmAlias,
            max_tokens: 8,
            messages: [{ role: "user", content: "hi" }],
          }),
        })
      ).json()) as any;
      expect(hiddenAlias.content[0].text).toBe("Hello world");
    } finally {
      store.setModelVisibility("glm-4.6", true);
      await setExposure("off");
    }
  });

  test("startup env seeding never overwrites a stored provider credential", async () => {
    const { decryptSecret } = await import("../src/secrets");
    const existing = store
      .listProviders()
      .find((p) => p.type === "commandcode" && p.name === "Command Code");
    const provider =
      existing ??
      store.createProvider({
        name: "Command Code",
        type: "commandcode",
        base_url: "https://example.invalid/v1",
        api_key: "sk-dashboard-key",
      });
    const original = store.getProvider(provider.id)?.api_key;

    store.seedDefaultProvider("sk-env-key");
    expect(store.getProvider(provider.id)?.api_key).toBe(original);
    expect(decryptSecret(original ?? "")).toBe("sk-dashboard-key");

    store.updateProvider(provider.id, { api_key: "" });
    store.seedDefaultProvider("sk-env-key");
    expect(decryptSecret(store.getProvider(provider.id)?.api_key ?? "")).toBe(
      "sk-env-key",
    );

    const seeded = store.getProvider(provider.id)?.api_key;
    store.seedDefaultProvider("user_session_token");
    expect(store.getProvider(provider.id)?.api_key).toBe(seeded);

    store.seedDefaultProvider("sk-newer-env-key");
    expect(store.getProvider(provider.id)?.api_key).toBe(seeded);

    if (!existing) store.deleteProvider(provider.id);
  });

  test("native pass-through preserves tool definitions, choices, and beta headers", async () => {
    const tools = [
      {
        name: "web_search",
        description: "search",
        input_schema: { type: "object", properties: {} },
        strict: true,
        defer_loading: true,
        tool_reference: "tool-search-tool-2025-10-19",
      },
    ];
    const toolChoice = { type: "auto", disable_parallel_tool_use: true };
    const response = await app.request("/v1/messages", {
      method: "POST",
      headers: {
        ...auth,
        "content-type": "application/json",
        "anthropic-beta": "tool-search-tool-2025-10-19,prompt-caching-2024-07-31",
      },
      body: JSON.stringify({
        model: "claude-sonnet-mock",
        max_tokens: 32,
        messages: [{ role: "user", content: "search something" }],
        tools,
        tool_choice: toolChoice,
      }),
    });
    expect(response.status).toBe(200);

    const forwarded = (await (
      await fetch(`http://127.0.0.1:${server.port}/_last-body`)
    ).json()) as any;
    expect(forwarded.tools).toEqual(tools);
    expect(forwarded.tool_choice).toEqual(toolChoice);

    const headers = (await (
      await fetch(`http://127.0.0.1:${server.port}/_last`)
    ).json()) as Record<string, string>;
    expect(headers["anthropic-beta"]).toBe(
      "tool-search-tool-2025-10-19,prompt-caching-2024-07-31",
    );
  });

  test("native pass-through preserves safeguards, server tools, beta headers, and IDs", async () => {
    const safeguards = {
      type: "auto",
      enabled: true,
      unknown_top_level: { nested: ["keep", { deep: 1 }] },
    };
    const tools = [
      {
        type: "web_search_20250305",
        name: "web_search",
        max_uses: 3,
        allowed_domains: ["example.com"],
      },
      { name: "get", description: "get", input_schema: { type: "object" } },
    ];
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: {
        ...auth,
        "content-type": "application/json",
        "anthropic-beta": "dangerous-tool-use-2026-09-03",
      },
      body: JSON.stringify({
        model: "claude-sonnet-mock",
        max_tokens: 32,
        messages: [{ role: "user", content: "search safely" }],
        tools,
        safeguards,
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.safeguard_results).toEqual([
      { id: "sg_1", verdict: "allow", details: { nested: { unknown: true } } },
    ]);
    expect(json.content[0].id).toBe("srvtoolu_server_keep_unchanged");
    expect(json.content[1].tool_use_id).toBe("srvtoolu_server_keep_unchanged");
    expect(json.content[2].id).toBe("toolu_client_keep_unchanged");

    const forwarded = (await (
      await fetch(`http://127.0.0.1:${server.port}/_last-body`)
    ).json()) as any;
    expect(forwarded.safeguards).toEqual(safeguards);
    expect(forwarded.tools).toEqual(tools);

    const headers = (await (
      await fetch(`http://127.0.0.1:${server.port}/_last`)
    ).json()) as Record<string, string>;
    expect(headers["anthropic-beta"]).toBe("dangerous-tool-use-2026-09-03");
  });

  test("/v1/models supports optional limit/after_id/before_id pagination", async () => {
    const full = (await (
      await app.request("/v1/models", { headers: auth })
    ).json()) as any;
    expect(full.data.length).toBeGreaterThanOrEqual(2);
    expect(full.has_more).toBe(false);

    const first = (await (
      await app.request("/v1/models?limit=1", { headers: auth })
    ).json()) as any;
    expect(first.data).toHaveLength(1);
    expect(first.first_id).toBe(full.data[0].id);
    expect(first.has_more).toBe(true);

    const second = (await (
      await app.request(
        `/v1/models?limit=1&after_id=${encodeURIComponent(first.last_id)}`,
        { headers: auth },
      )
    ).json()) as any;
    expect(second.data[0].id).toBe(full.data[1].id);

    const before = (await (
      await app.request(
        `/v1/models?before_id=${encodeURIComponent(full.data[1].id)}`,
        { headers: auth },
      )
    ).json()) as any;
    expect(before.data.map((model: any) => model.id)).toEqual([
      full.data[0].id,
    ]);
    expect(before.has_more).toBe(false);
  });

  test("model discovery exposes family tiers and a family default", async () => {
    const set = (body: Record<string, unknown>) =>
      app.request("/admin/settings", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    await set({ claude_exposure: "all", claude_alias_tier: "sonnet" });
    try {
      const models = (await (
        await app.request("/v1/models", { headers: auth })
      ).json()) as any;
      const glmAlias = aliasFor("glm-4.6");
      const alias = models.data.find((m: any) => m.id === glmAlias);
      const real = models.data.find((m: any) => m.id === "claude-sonnet-mock");
      expect(alias?.anthropic_family_tier).toBe("sonnet");
      expect(real?.anthropic_family_tier).toBe("sonnet");
      expect(real?.is_family_default).toBe(true);
      expect(alias?.is_family_default).toBeUndefined();

      const one = (await (
        await app.request(`/v1/models/${glmAlias}`, { headers: auth })
      ).json()) as any;
      expect(one.anthropic_family_tier).toBe("sonnet");
    } finally {
      await set({ claude_exposure: "off", claude_alias_tier: "none" });
    }
  });

  test("credential helper output authenticates as a Relay key", async () => {
    const keys = await import("../src/keys");
    const created = keys.createApiKey({ name: "Credential helper key" });
    try {
      const proc = Bun.spawnSync({
        cmd: [process.execPath, "scripts/credential-helper.ts"],
        env: { ...process.env, RELAY_CLIENT_KEY: created.secret } as Record<
          string,
          string
        >,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).toBe(0);
      const token = proc.stdout.toString().trim();
      expect(token).toBe(created.secret);

      const viaKey = await app.request("/v1/models", {
        headers: { "x-api-key": token },
      });
      expect(viaKey.status).toBe(200);
      const viaBearer = await app.request("/v1/models", {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(viaBearer.status).toBe(200);
    } finally {
      keys.revokeApiKey(created.key.id);
    }
  });

  test("provider keys are encrypted at rest and decrypted for upstream auth", async () => {
    const row = db
      .query<{ api_key: string }, [string]>(
        "SELECT api_key FROM providers WHERE name = ?",
      )
      .get("Mock")!;
    expect(row.api_key.startsWith("enc:v1:")).toBe(true);
    expect(row.api_key).not.toContain("mock-key");

    const res = await fetch(`http://127.0.0.1:${server.port}/_last-auth`);
    expect(await res.json()).toBe("Bearer mock-key");
  });

  test("a provider 401 is surfaced as a provider credential error, not a caller auth error", async () => {
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-unauth",
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as any;
    expect(body.error.type).toBe("authentication_error");
    expect(body.error.message).toContain("rejected its API key");
    expect(body.error.message).toContain("Mock");
    expect(body.error.message).not.toBe("Invalid 'Authorization' header or token.");
  });

  test("provider test validates the key even when /models is public", async () => {
    const bad = store.createProvider({
      name: "BadAuth",
      type: "commandcode",
      base_url: `http://127.0.0.1:${server.port}/badauth/v1`,
      api_key: "not-a-real-key",
      enabled: true,
    });
    try {
      const res = await app.request("/admin/providers/test", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ id: bad.id }),
      });
      const body = (await res.json()) as any;
      expect(body.ok).toBe(false);
      expect(String(body.error)).toMatch(/API key rejected|401/);
    } finally {
      store.deleteProvider(bad.id);
    }
  });

  test("the default Command Code key is only seeded when no key is stored", async () => {
    const { config } = await import("../src/config");
    const { decryptSecret } = await import("../src/secrets");
    const provider = store.createProvider({
      name: "Command Code",
      type: "commandcode",
      base_url: "http://127.0.0.1:1/v1",
      api_key: "old-key",
      enabled: true,
    });
    (config as any).commandCodeKey = "new-env-key";
    try {
      store.seedDefaultProvider();
      expect(decryptSecret(store.getProvider(provider.id)!.api_key)).toBe(
        "old-key",
      );

      store.updateProvider(provider.id, { api_key: "" });
      store.seedDefaultProvider();
      expect(decryptSecret(store.getProvider(provider.id)!.api_key)).toBe(
        "new-env-key",
      );

      store.updateProvider(provider.id, { api_key: "" });
      store.seedDefaultProvider("user_dashboard_key");
      expect(decryptSecret(store.getProvider(provider.id)!.api_key)).toBe(
        "user_dashboard_key",
      );
    } finally {
      (config as any).commandCodeKey = "";
      store.deleteProvider(provider.id);
    }
  });

  test("prometheus metrics render counters and labels", async () => {
    const metrics = await import("../src/metrics");
    metrics.resetMetrics();
    metrics.recordRequest({
      model: "glm-4.6",
      provider: "Mock",
      status: 200,
      ok: true,
      input: 10,
      output: 2,
      cost: 0.01,
      fallback: true,
    });
    const text = metrics.renderMetrics();
    expect(text).toContain("router_requests_total 1");
    expect(text).toContain('router_model_requests_total{model="glm-4.6"} 1');
    expect(text).toContain("router_fallbacks_total 1");
    expect(text).toContain("router_input_tokens_total 10");
  });
});
