import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { Hono } from "hono";
import { getCatalog, invalidateCatalog } from "../src/catalog";
import { config } from "../src/config";
import { createApiKey, revokeApiKey } from "../src/keys";
import {
  getClaudeExposure,
  setClaudeExposure,
} from "../src/model-exposure";
import { setModelRequestMap } from "../src/model-map";
import {
  getOidcPolicies,
  resolveOidcAccess,
  setOidcPolicies,
} from "../src/policies";
import { adminAccess } from "../src/routes/admin-access";
import { v1 } from "../src/routes/v1";
import * as store from "../src/store";

const MODELS = [
  "acme/claude-sonnet-explain",
  "acme/claude-opus-explain",
  "acme/glm-explain",
];
const SLUGS = [
  "claude-sonnet-explain",
  "claude-opus-explain",
  "glm-explain",
];

const app = new Hono();
app.route("/v1", v1);
app.route("/admin", adminAccess);

const master = { "x-api-key": "test-key", "content-type": "application/json" };

let server: ReturnType<typeof Bun.serve>;
let provider: ReturnType<typeof store.createProvider>;
const createdKeyIds: string[] = [];

const originalHidden = [...store.getHiddenModels()];
const originalFallback = store.getFallbackChain();
const originalExposure = getClaudeExposure();
const originalPolicies = getOidcPolicies();
const configDefaults = {
  retryAttempts: config.retryAttempts,
  retryBaseMs: config.retryBaseMs,
};

beforeAll(async () => {
  setClaudeExposure("off");
  setModelRequestMap({});
  store.setHiddenModels([]);
  store.setFallbackChain([]);
  setOidcPolicies([]);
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
        if (url.pathname.endsWith("/messages")) {
          return Response.json({
            id: "msg_explain",
            type: "message",
            role: "assistant",
            model,
            content: [{ type: "text", text: `ok:${model}` }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 2, output_tokens: 1 },
          });
        }
        return Response.json({
          id: "chatcmpl_explain",
          object: "chat.completion",
          created: 0,
          model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: `ok:${model}` },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  provider = store.createProvider({
    name: "ExplainMock",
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
  setOidcPolicies([]);
  Object.assign(config as any, configDefaults);
  cleanupKeys();
});

afterAll(() => {
  setModelRequestMap({});
  setClaudeExposure(originalExposure);
  store.setHiddenModels([...originalHidden]);
  store.setFallbackChain([...originalFallback]);
  setOidcPolicies(originalPolicies as any);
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
  expiresAt?: string | null;
}): { id: string; secret: string } {
  const created = createApiKey({
    name: input.name,
    allowedModels: input.allowedModels ?? [],
    deniedModels: input.deniedModels ?? [],
    expiresAt: input.expiresAt ?? null,
  });
  createdKeyIds.push(created.key.id);
  return { id: created.key.id, secret: created.secret };
}

async function explain(body: unknown): Promise<{ status: number; json: any }> {
  const res = await app.request("/admin/access/explain", {
    method: "POST",
    headers: master,
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

async function listModelIds(secret: string): Promise<string[]> {
  const res = await app.request("/v1/models", {
    headers: { "x-api-key": secret },
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as any;
  return json.data.map((m: any) => m.id);
}

async function messageStatus(secret: string, model: string): Promise<number> {
  const res = await app.request("/v1/messages", {
    method: "POST",
    headers: { "x-api-key": secret, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  return res.status;
}

describe("admin access explain endpoint validation", () => {
  test("requires auth", async () => {
    const res = await app.request("/admin/access/explain", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(401);
  });

  test("rejects invalid inputs with 400", async () => {
    const invalid: unknown[] = [
      { groups: "eng" },
      { groups: [1, 2] },
      { model: 42 },
      { model: "m".repeat(257) },
      { models: "not-array" },
      { models: ["ok", 5] },
      { models: ["m".repeat(257)] },
      { models: Array.from({ length: 501 }, (_, i) => `m-${i}`) },
      { key_id: 12 },
      { key_id: "" },
      { key_id: "k".repeat(257) },
      { email: 123 },
    ];
    for (const body of invalid) {
      const res = await app.request("/admin/access/explain", {
        method: "POST",
        headers: master,
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      const json = (await res.json()) as any;
      expect(json.ok).toBe(false);
    }

    const badJson = await app.request("/admin/access/explain", {
      method: "POST",
      headers: master,
      body: "not json",
    });
    expect(badJson.status).toBe(400);
  });

  test("empty body returns default-deny OIDC explanation", async () => {
    const { status, json } = await explain({});
    expect(status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.identity.kind).toBe("oidc");
    expect(json.key).toBeNull();
    expect(json.policy.matched).toBe(false);
    expect(json.policy.defaultDeny).toBe(true);
    expect(json.policy.reason).toBe("no_matching_policy");
    expect(json.verdicts).toEqual([]);
  });
});

describe("access explainer matches enforcement for key policies", () => {
  const scenarios = [
    {
      label: "allow claude, deny opus",
      allowed: ["claude-*"],
      denied: ["claude-opus-*"],
    },
    { label: "allow all", allowed: ["*"], denied: [] },
    { label: "allow glm only", allowed: ["glm-explain"], denied: [] },
    { label: "deny all claude", allowed: ["*"], denied: ["claude-*"] },
    { label: "empty allow means all", allowed: [], denied: [] },
  ];

  test("table-driven verdicts match /v1/models and /v1/messages", async () => {
    for (const scenario of scenarios) {
      const key = makeKey({
        name: `explain-${scenario.label}`,
        allowedModels: scenario.allowed,
        deniedModels: scenario.denied,
      });
      const listed = await listModelIds(key.secret);
      const { status, json } = await explain({
        key_id: key.id,
        models: SLUGS,
      });
      expect(status).toBe(200);
      expect(json.ok).toBe(true);
      expect(json.key.found).toBe(true);
      expect(json.key.status).toBe("active");
      expect(json.identity.kind).toBe("key");
      expect(json.verdicts.map((v: any) => v.model)).toEqual(SLUGS);

      for (const verdict of json.verdicts) {
        expect(verdict.visible).toBe(listed.includes(verdict.model));
        const actualStatus = await messageStatus(key.secret, verdict.model);
        expect(actualStatus).toBe(verdict.status);
      }
    }
  });

  test("reports structured policy/key/verdict details", async () => {
    const key = makeKey({
      name: "structured",
      allowedModels: ["claude-*"],
      deniedModels: ["claude-opus-*"],
    });
    const { json } = await explain({
      key_id: key.id,
      models: ["claude-sonnet-explain", "claude-opus-explain", "glm-explain"],
    });
    expect(json.key).toMatchObject({
      found: true,
      id: key.id,
      name: "structured",
      scope: "inference",
      status: "active",
      active: true,
      revoked: false,
      expired: false,
      allowedModels: ["claude-*"],
      deniedModels: ["claude-opus-*"],
    });
    const byModel = new Map(
      json.verdicts.map((v: any) => [v.model, v]),
    ) as Map<string, any>;
    expect(byModel.get("claude-sonnet-explain")).toMatchObject({
      allowed: true,
      status: 200,
      visible: true,
      hidden: false,
    });
    expect(byModel.get("claude-opus-explain")).toMatchObject({
      allowed: false,
      status: 403,
      visible: false,
      hidden: false,
    });
    expect(byModel.get("claude-opus-explain").reasons).toContain(
      "denied_by_deny_list",
    );
    expect(byModel.get("glm-explain")).toMatchObject({
      allowed: false,
      status: 403,
      visible: false,
    });
    expect(byModel.get("glm-explain").reasons).toContain(
      "not_in_allowed_models",
    );
  });
});

describe("access explainer for OIDC policies", () => {
  const policies = [
    {
      name: "eng-claude",
      groups: ["eng"],
      allowed_models: ["claude-*"],
      deny_models: ["claude-opus-*"],
      budget_usd: 10,
      budget_period: "monthly",
    },
    {
      name: "finance",
      email_domains: ["fin.example"],
      allowed_models: ["glm-*"],
      budget_usd: 5,
      budget_period: "total",
      admin: true,
    },
  ];

  test("matched group policy reports index/name/allow/deny/budget", async () => {
    setOidcPolicies(policies);
    const access = resolveOidcAccess(["eng"], "dev@acme.test");
    const { status, json } = await explain({
      email: "dev@acme.test",
      groups: ["eng"],
      models: ["claude-sonnet-explain", "claude-opus-explain", "glm-explain"],
    });
    expect(status).toBe(200);
    expect(json.identity).toMatchObject({
      kind: "oidc",
      email: "dev@acme.test",
      groups: ["eng"],
    });
    expect(json.key).toBeNull();
    expect(json.policy).toEqual({
      matched: true,
      index: 0,
      name: "eng-claude",
      admin: false,
      allowedModels: access.allowedModels,
      deniedModels: access.deniedModels,
      budgetUsd: 10,
      budgetPeriod: "monthly",
      defaultDeny: false,
      reason: null,
    });
    const byModel = new Map(
      json.verdicts.map((v: any) => [v.model, v]),
    ) as Map<string, any>;
    expect(byModel.get("claude-sonnet-explain")).toMatchObject({
      allowed: true,
      status: 200,
      visible: true,
    });
    expect(byModel.get("claude-opus-explain")).toMatchObject({
      allowed: false,
      status: 403,
      visible: false,
    });
    expect(byModel.get("claude-opus-explain").reasons).toContain(
      "denied_by_deny_list",
    );
    expect(byModel.get("glm-explain")).toMatchObject({
      allowed: false,
      status: 403,
      visible: false,
    });
  });

  test("email-domain policy matches and carries admin/budget fields", async () => {
    setOidcPolicies(policies);
    const { json } = await explain({
      email: "someone@fin.example",
      groups: [],
      model: "glm-explain",
    });
    expect(json.policy).toMatchObject({
      matched: true,
      index: 1,
      name: "finance",
      admin: true,
      allowedModels: ["glm-*"],
      deniedModels: [],
      budgetUsd: 5,
      budgetPeriod: "total",
      defaultDeny: false,
      reason: null,
    });
    expect(json.verdicts[0]).toMatchObject({
      model: "glm-explain",
      allowed: true,
      status: 200,
      visible: true,
    });
  });

  test("no matching policy defaults to deny all models", async () => {
    setOidcPolicies(policies);
    const { json } = await explain({
      email: "someone@other.test",
      groups: ["contractors"],
      models: SLUGS,
    });
    expect(json.policy).toMatchObject({
      matched: false,
      index: null,
      name: null,
      admin: false,
      defaultDeny: true,
      reason: "no_matching_policy",
    });
    for (const verdict of json.verdicts) {
      expect(verdict.allowed).toBe(false);
      expect(verdict.status).toBe(403);
      expect(verdict.visible).toBe(false);
      expect(verdict.reasons).toContain("not_in_allowed_models");
    }
  });
});

describe("access explainer for hidden models, mapping, and key status", () => {
  test("hidden models are 404 and hidden from listings", async () => {
    store.setHiddenModels(["claude-opus-explain"]);
    const key = makeKey({ name: "hidden-check", allowedModels: ["*"] });
    const listed = await listModelIds(key.secret);
    expect(listed).not.toContain("claude-opus-explain");

    const { json } = await explain({
      key_id: key.id,
      models: ["claude-sonnet-explain", "claude-opus-explain"],
    });
    const byModel = new Map(
      json.verdicts.map((v: any) => [v.model, v]),
    ) as Map<string, any>;
    expect(byModel.get("claude-sonnet-explain")).toMatchObject({
      allowed: true,
      hidden: false,
      visible: true,
      status: 200,
    });
    expect(byModel.get("claude-opus-explain")).toMatchObject({
      allowed: false,
      hidden: true,
      visible: false,
      status: 404,
    });
    expect(await messageStatus(key.secret, "claude-opus-explain")).toBe(404);
  });

  test("reports mappedTo and validates the mapped target", async () => {
    setModelRequestMap({ "alias-explain": "glm-explain" });
    const key = makeKey({ name: "map-check", allowedModels: ["*"] });
    const { json } = await explain({
      key_id: key.id,
      models: ["alias-explain", "glm-explain"],
    });
    const byModel = new Map(
      json.verdicts.map((v: any) => [v.model, v]),
    ) as Map<string, any>;
    expect(byModel.get("alias-explain")).toMatchObject({
      allowed: true,
      status: 200,
      mappedTo: "glm-explain",
      visible: false,
      resolvedModel: { slug: "glm-explain", upstreamId: "acme/glm-explain" },
    });
    expect(byModel.get("glm-explain")).toMatchObject({
      allowed: true,
      status: 200,
      visible: true,
    });
    expect(byModel.get("glm-explain").mappedTo).toBeUndefined();
    expect(await messageStatus(key.secret, "alias-explain")).toBe(200);
  });

  test("mapped hidden target is reported as hidden/404", async () => {
    setModelRequestMap({ "alias-hidden": "claude-opus-explain" });
    store.setHiddenModels(["claude-opus-explain"]);
    const key = makeKey({ name: "map-hidden", allowedModels: ["*"] });
    const { json } = await explain({
      key_id: key.id,
      model: "alias-hidden",
    });
    expect(json.verdicts[0]).toMatchObject({
      model: "alias-hidden",
      allowed: false,
      hidden: true,
      status: 404,
      mappedTo: "claude-opus-explain",
      visible: false,
    });
    expect(await messageStatus(key.secret, "alias-hidden")).toBe(404);
  });

  test("revoked, expired, and unknown keys", async () => {
    const revoked = makeKey({ name: "revoked-key", allowedModels: ["*"] });
    revokeApiKey(revoked.id);
    const revokedResult = await explain({
      key_id: revoked.id,
      model: "glm-explain",
    });
    expect(revokedResult.json.key).toMatchObject({
      found: true,
      status: "revoked",
      revoked: true,
      active: false,
    });
    expect(revokedResult.json.verdicts[0]).toMatchObject({
      allowed: false,
      status: 401,
    });
    expect(revokedResult.json.verdicts[0].reasons).toContain("key_revoked");

    const expired = makeKey({
      name: "expired-key",
      allowedModels: ["*"],
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const expiredResult = await explain({
      key_id: expired.id,
      model: "glm-explain",
    });
    expect(expiredResult.json.key).toMatchObject({
      found: true,
      status: "expired",
      expired: true,
      active: false,
    });
    expect(expiredResult.json.verdicts[0]).toMatchObject({
      allowed: false,
      status: 401,
    });
    expect(expiredResult.json.verdicts[0].reasons).toContain("key_expired");

    const missing = await explain({
      key_id: "does-not-exist",
      model: "glm-explain",
    });
    expect(missing.json.key).toEqual({
      found: false,
      id: "does-not-exist",
    });
    expect(missing.json.verdicts[0]).toMatchObject({
      allowed: false,
      status: 403,
    });
    expect(missing.json.verdicts[0].reasons).toContain("key_not_found");
  });
});
