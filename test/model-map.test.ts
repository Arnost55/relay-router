import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { Hono } from "hono";
import { invalidateCatalog, getCatalog } from "../src/catalog";
import { config } from "../src/config";
import { db } from "../src/db";
import { createApiKey, revokeApiKey } from "../src/keys";
import {
  getClaudeExposure,
  setClaudeExposure,
} from "../src/model-exposure";
import {
  getModelRequestMap,
  MODEL_REQUEST_MAP_SETTING_KEY,
  resolveModelRequestMap,
  setModelRequestMap,
} from "../src/model-map";
import { getPriceOverrides, setPriceOverrides } from "../src/pricing";
import { adminAccess } from "../src/routes/admin-access";
import { v1 } from "../src/routes/v1";
import * as store from "../src/store";

const MODELS = [
  "acme/claude-sonnet-maptarget",
  "acme/claude-sonnet-other",
  "acme/claude-sonnet-hidden",
  "acme/claude-opus-maptarget",
];

const app = new Hono();
app.route("/v1", v1);
app.route("/admin", adminAccess);

const master = { "x-api-key": "test-key", "content-type": "application/json" };

let server: ReturnType<typeof Bun.serve>;
let provider: ReturnType<typeof store.createProvider>;
const receivedModels: string[] = [];
const createdKeyIds: string[] = [];

const originalHidden = [...store.getHiddenModels()];
const originalFallback = store.getFallbackChain();
const originalExposure = getClaudeExposure();
const originalPrices = { ...getPriceOverrides() };
const configDefaults = {
  retryAttempts: config.retryAttempts,
  retryBaseMs: config.retryBaseMs,
};

beforeAll(async () => {
  setClaudeExposure("off");
  setModelRequestMap({});
  store.setHiddenModels([]);
  store.setFallbackChain([]);
  setPriceOverrides({});
  (config as any).retryAttempts = 0;
  (config as any).retryBaseMs = 0;

  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({ data: MODELS.map((id) => ({ id, name: id })) });
      }
      if (
        url.pathname === "/v1/messages" ||
        url.pathname === "/v1/chat/completions"
      ) {
        const body = (await req.json().catch(() => ({}))) as any;
        const model = String(body?.model ?? "");
        receivedModels.push(model);
        if (url.pathname.endsWith("/messages")) {
          return Response.json({
            id: "msg_map",
            type: "message",
            role: "assistant",
            model,
            content: [{ type: "text", text: `upstream:${model}` }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 1000, output_tokens: 1000 },
          });
        }
        return Response.json({
          id: "chatcmpl_map",
          object: "chat.completion",
          created: 0,
          model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: `upstream:${model}` },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1000, completion_tokens: 1000 },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  provider = store.createProvider({
    name: "ModelMapMock",
    type: "commandcode",
    base_url: `http://127.0.0.1:${server.port}/v1`,
    api_key: "mock-key",
    enabled: true,
  });
  invalidateCatalog();
  await getCatalog(true);
});

function cleanupKeys() {
  for (const id of createdKeyIds.splice(0)) {
    try {
      revokeApiKey(id);
    } catch {
      /* ignore */
    }
  }
}

afterEach(() => {
  setModelRequestMap({});
  setClaudeExposure("off");
  store.setHiddenModels([...originalHidden]);
  store.setFallbackChain([...originalFallback]);
  setPriceOverrides(originalPrices);
  Object.assign(config as any, configDefaults);
  receivedModels.length = 0;
  cleanupKeys();
});

afterAll(() => {
  setModelRequestMap({});
  setClaudeExposure(originalExposure);
  store.setHiddenModels([...originalHidden]);
  store.setFallbackChain([...originalFallback]);
  setPriceOverrides(originalPrices);
  Object.assign(config as any, configDefaults);
  if (provider) store.deleteProvider(provider.id);
  invalidateCatalog();
  try {
    server.stop(true);
  } catch {
    /* ignore */
  }
});

function makeKey(input: {
  name: string;
  allowedModels?: string[];
  deniedModels?: string[];
}): { id: string; secret: string } {
  const created = createApiKey({
    name: input.name,
    allowedModels: input.allowedModels ?? [],
    deniedModels: input.deniedModels ?? [],
  });
  createdKeyIds.push(created.key.id);
  return { id: created.key.id, secret: created.secret };
}

async function sendMessage(
  model: string,
  headers: Record<string, string> = master,
  requestId = `map-${crypto.randomUUID()}`,
): Promise<Response> {
  return app.request("/v1/messages", {
    method: "POST",
    headers: { ...headers, "x-request-id": requestId },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
}

describe("model request map module validation", () => {
  test("round-trips normalized aliases and resolves case-insensitively", () => {
    const saved = setModelRequestMap({
      "  My-Alias  ": "  claude-sonnet-maptarget  ",
    });
    expect(saved).toEqual({ "my-alias": "claude-sonnet-maptarget" });
    expect(getModelRequestMap()).toEqual({
      "my-alias": "claude-sonnet-maptarget",
    });
    expect(resolveModelRequestMap("my-alias")).toBe("claude-sonnet-maptarget");
    expect(resolveModelRequestMap("MY-ALIAS")).toBe("claude-sonnet-maptarget");
    expect(resolveModelRequestMap("not-mapped")).toBeUndefined();
  });

  test("rejects invalid aliases/targets and prototype keys", () => {
    expect(() => setModelRequestMap({ "bad alias": "target" })).toThrow();
    expect(() => setModelRequestMap({ ok: "bad target" })).toThrow();
    expect(() => setModelRequestMap({ "": "target" })).toThrow();
    expect(() => setModelRequestMap({ ok: "" })).toThrow();
    expect(() => setModelRequestMap({ ok: 123 })).toThrow();
    expect(() => setModelRequestMap({ ["__proto__"]: "target" })).toThrow();
    expect(() => setModelRequestMap({ constructor: "target" })).toThrow();
    expect(() => setModelRequestMap({ ok: "prototype" })).toThrow();
    expect(() => setModelRequestMap({ ["a".repeat(257)]: "target" })).toThrow();
    expect(() => setModelRequestMap({ ok: "a".repeat(257) })).toThrow();
    expect(() => setModelRequestMap(["not", "an", "object"])).toThrow();
  });

  test("rejects more than 2000 entries", () => {
    const huge: Record<string, string> = {};
    for (let i = 0; i < 2001; i++) huge[`alias-${i}`] = "claude-sonnet-other";
    expect(() => setModelRequestMap(huge)).toThrow();
  });

  test("stored invalid entries are ignored when read back", () => {
    store.setSetting(MODEL_REQUEST_MAP_SETTING_KEY, {
      "good-alias": "claude-sonnet-other",
      "bad alias": "claude-sonnet-other",
      ["__proto__"]: "claude-sonnet-other",
    } as any);
    expect(getModelRequestMap()).toEqual({
      "good-alias": "claude-sonnet-other",
    });
  });
});

describe("admin model-map endpoints", () => {
  test("requires auth", async () => {
    const res = await app.request("/admin/model-map");
    expect(res.status).toBe(401);
  });

  test("GET/POST /model-map", async () => {
    const empty = await app.request("/admin/model-map", { headers: master });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ ok: true, map: {} });

    const saved = await app.request("/admin/model-map", {
      method: "POST",
      headers: master,
      body: JSON.stringify({
        map: { "Req-Alias": "claude-sonnet-maptarget" },
      }),
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      ok: true,
      map: { "req-alias": "claude-sonnet-maptarget" },
    });

    const raw = await app.request("/admin/model-map", {
      method: "POST",
      headers: master,
      body: JSON.stringify({ "raw-alias": "claude-sonnet-other" }),
    });
    expect(raw.status).toBe(200);
    expect(await raw.json()).toEqual({
      ok: true,
      map: { "raw-alias": "claude-sonnet-other" },
    });

    const fetched = await app.request("/admin/model-map", { headers: master });
    expect(await fetched.json()).toEqual({
      ok: true,
      map: { "raw-alias": "claude-sonnet-other" },
    });
  });

  test("POST /model-map rejects invalid payloads with 400", async () => {
    const invalid: string[] = [
      JSON.stringify({ map: { "bad alias": "claude-sonnet-other" } }),
      JSON.stringify({ map: { ok: "bad target" } }),
      JSON.stringify({ map: { ok: 5 } }),
      JSON.stringify({ map: { ok: "a".repeat(257) } }),
      '{"map":{"__proto__":"claude-sonnet-other"}}',
      JSON.stringify({ map: ["nope"] }),
      "not json",
    ];
    for (const body of invalid) {
      const res = await app.request("/admin/model-map", {
        method: "POST",
        headers: master,
        body,
      });
      expect(res.status).toBe(400);
      const json = (await res.json()) as any;
      expect(json.ok).toBe(false);
    }
  });
});

describe("model request map routing", () => {
  test("routes an alias to the mapped catalog target, echoes the requested model, and prices the target", async () => {
    setModelRequestMap({ "req-alias": "claude-sonnet-maptarget" });
    const requestId = `map-route-${crypto.randomUUID()}`;
    const res = await sendMessage("req-alias", master, requestId);
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.model).toBe("req-alias");
    expect(json.content[0].text).toBe(
      "upstream:acme/claude-sonnet-maptarget",
    );
    expect(receivedModels).toEqual(["acme/claude-sonnet-maptarget"]);

    const row = db
      .query<
        { model: string; upstream_model: string; cost_usd: number },
        [string]
      >("SELECT model, upstream_model, cost_usd FROM logs WHERE request_id = ?")
      .get(requestId)!;
    expect(row.model).toBe("req-alias");
    expect(row.upstream_model).toBe("acme/claude-sonnet-maptarget");
    expect(row.cost_usd).toBeCloseTo(0.018, 6);
  });

  test("alias lookup is case-insensitive", async () => {
    setModelRequestMap({ "req-alias": "claude-sonnet-maptarget" });
    const res = await sendMessage("REQ-ALIAS");
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.model).toBe("REQ-ALIAS");
    expect(receivedModels).toEqual(["acme/claude-sonnet-maptarget"]);
  });

  test("exact catalog slug wins over a map entry for the same name", async () => {
    setModelRequestMap({
      "claude-sonnet-maptarget": "claude-sonnet-other",
    });
    const res = await sendMessage("claude-sonnet-maptarget");
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.model).toBe("claude-sonnet-maptarget");
    expect(receivedModels).toEqual(["acme/claude-sonnet-maptarget"]);
  });

  test("a mapped hidden target is rejected with 404 and never dispatched", async () => {
    setModelRequestMap({ "hidden-alias": "claude-sonnet-hidden" });
    store.setHiddenModels(["claude-sonnet-hidden"]);
    const res = await sendMessage("hidden-alias");
    expect(res.status).toBe(404);
    const json = (await res.json()) as any;
    expect(json.error.type).toBe("not_found_error");
    expect(receivedModels).toEqual([]);

    const models = (await (
      await app.request("/v1/models", { headers: master })
    ).json()) as any;
    expect(models.data.map((m: any) => m.id)).not.toContain(
      "claude-sonnet-hidden",
    );
  });

  test("a mapped target blocked by the key allow/deny lists is rejected with 403", async () => {
    setModelRequestMap({ "key-alias": "claude-sonnet-maptarget" });

    const aliasOnly = makeKey({
      name: "alias only",
      allowedModels: ["key-*"],
    });
    const resAlias = await sendMessage("key-alias", {
      "x-api-key": aliasOnly.secret,
      "content-type": "application/json",
    });
    expect(resAlias.status).toBe(403);
    expect(((await resAlias.json()) as any).error.type).toBe("permission_error");
    expect(receivedModels).toEqual([]);

    const deniedTarget = makeKey({
      name: "deny target",
      allowedModels: ["*"],
      deniedModels: ["claude-sonnet-maptarget"],
    });
    const resDenied = await sendMessage("key-alias", {
      "x-api-key": deniedTarget.secret,
      "content-type": "application/json",
    });
    expect(resDenied.status).toBe(403);
    expect(receivedModels).toEqual([]);

    const allowedTarget = makeKey({
      name: "allow target",
      allowedModels: ["claude-sonnet-maptarget"],
    });
    const resAllowed = await sendMessage("key-alias", {
      "x-api-key": allowedTarget.secret,
      "content-type": "application/json",
    });
    expect(resAllowed.status).toBe(200);
    expect(receivedModels).toEqual(["acme/claude-sonnet-maptarget"]);
  });

  test("unmapped unknown models still pass through unchanged", async () => {
    const res = await sendMessage("fresh-unknown-model");
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.model).toBe("fresh-unknown-model");
    expect(receivedModels).toEqual(["fresh-unknown-model"]);
  });

  test("mapped unknown targets pass through as the mapped target", async () => {
    setModelRequestMap({ "future-alias": "future-model-x" });
    const res = await sendMessage("future-alias");
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.model).toBe("future-alias");
    expect(receivedModels).toEqual(["future-model-x"]);
  });
});
