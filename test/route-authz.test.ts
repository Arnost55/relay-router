import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { Hono } from "hono";

import { db } from "../src/db";
import { admin } from "../src/routes/admin";
import { managed } from "../src/routes/managed";
import * as keys from "../src/keys";
import * as store from "../src/store";
import { clearEnterprisePolicy } from "../src/enterprise-policy";
import {
  DESKTOP_BOOTSTRAP_SETTING_KEY,
  saveDesktopBootstrapConfig,
} from "../src/desktop-bootstrap";
import { getCatalog, invalidateCatalog } from "../src/catalog";
import {
  getClaudeExposure,
  getAliasTier,
  setAliasTier,
  setClaudeExposure,
} from "../src/model-exposure";

const app = new Hono();
app.route("/admin", admin);
app.route("/", managed);

const master = { "x-api-key": "test-key" };
const origin = "https://relay.example.com";
const TOKEN_HEADER = "x-relay-bootstrap-token";

let server: ReturnType<typeof Bun.serve>;
let providerId = "";
let originalExposure: string;
let originalTier: string;
let originalPublicUrl: string | undefined;
const createdKeyIds: string[] = [];

function makeKey(input: {
  name: string;
  scope?: "inference" | "admin";
  configDelivery?: boolean;
}): { id: string; secret: string; key: keys.PublicApiKey } {
  const created = keys.createApiKey({
    name: input.name,
    scope: input.scope ?? "inference",
    allowedModels: [],
    ...(input.configDelivery !== undefined
      ? { configDelivery: input.configDelivery }
      : {}),
  });
  createdKeyIds.push(created.key.id);
  return { id: created.key.id, secret: created.secret, key: created.key };
}

function clearBootstrap(): void {
  store.setSetting(DESKTOP_BOOTSTRAP_SETTING_KEY, null);
}

beforeAll(async () => {
  originalExposure = getClaudeExposure();
  originalTier = getAliasTier();
  originalPublicUrl = process.env.PUBLIC_URL;
  delete process.env.PUBLIC_URL;

  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            {
              id: "anthropic/claude-sonnet-4-6",
              name: "Claude Sonnet 4.6",
              max_input_tokens: 1_000_000,
            },
            { id: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6" },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const provider = store.createProvider({
    name: "RouteAuthzMock",
    type: "openai",
    base_url: `http://127.0.0.1:${server.port}/v1`,
    api_key: "mock-key",
    enabled: true,
  });
  providerId = provider.id;
  setClaudeExposure("all");
  setAliasTier("none");
  invalidateCatalog();
  await getCatalog(true);
});

afterAll(() => {
  clearBootstrap();
  clearEnterprisePolicy();
  setClaudeExposure(originalExposure);
  setAliasTier(originalTier);
  if (originalPublicUrl === undefined) delete process.env.PUBLIC_URL;
  else process.env.PUBLIC_URL = originalPublicUrl;
  if (providerId) store.deleteProvider(providerId);
  invalidateCatalog();
  try {
    server.stop(true);
  } catch {
    /* ignore */
  }
});

beforeEach(() => {
  clearBootstrap();
  clearEnterprisePolicy();
});

afterEach(() => {
  setSystemTime();
  for (const id of createdKeyIds.splice(0)) {
    try {
      keys.revokeApiKey(id);
    } catch {
      /* ignore */
    }
  }
});

const managedPaths = ["/managed/settings", "/managed/desktop-profile"];

describe("managed configuration authorization matrix", () => {
  for (const path of managedPaths) {
    for (const scenario of [
      { label: "anonymous", expected: 401, kind: "anon" },
      { label: "inference key without config_delivery", expected: 403, kind: "inference" },
      { label: "inference key with config_delivery", expected: 200, kind: "config" },
      { label: "admin-scope client key", expected: 200, kind: "admin" },
      { label: "master key", expected: 200, kind: "master" },
    ] as const) {
      test(`${path} -> ${scenario.expected} (${scenario.label})`, async () => {
        let headers: Record<string, string> | undefined;
        if (scenario.kind === "inference") {
          headers = { "x-api-key": makeKey({ name: "plain" }).secret };
        } else if (scenario.kind === "config") {
          headers = {
            "x-api-key": makeKey({ name: "config", configDelivery: true }).secret,
          };
        } else if (scenario.kind === "admin") {
          headers = {
            "x-api-key": makeKey({ name: "admin", scope: "admin" }).secret,
          };
        } else if (scenario.kind === "master") {
          headers = master;
        }

        const res = await app.request(path, headers ? { headers } : undefined);
        expect(res.status).toBe(scenario.expected);

        if (scenario.expected === 403) {
          const body = (await res.json()) as any;
          expect(body).toEqual({
            type: "error",
            error: {
              type: "permission_error",
              message:
                "credential is not authorized to read managed configuration",
            },
          });
        } else if (scenario.expected === 401) {
          const body = (await res.json()) as any;
          expect(body.type).toBe("error");
          expect(body.error.type).toBe("authentication_error");
        } else {
          expect(res.headers.get("cache-control")).toBe("no-store");
          const etag = res.headers.get("etag");
          expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
          const again = await app.request(path, {
            headers: { ...headers, "if-none-match": etag! },
          });
          expect(again.status).toBe(304);
        }
      });
    }
  }
});

describe("config_delivery key option and cache invalidation", () => {
  test("createApiKey stores config_delivery and defaults to false", () => {
    const plain = makeKey({ name: "default key" });
    expect(plain.key.config_delivery).toBe(false);

    const enabled = makeKey({ name: "delivery key", configDelivery: true });
    expect(enabled.key.config_delivery).toBe(true);

    const listed = keys.listApiKeys();
    expect(listed.find((k) => k.id === plain.id)?.config_delivery).toBe(false);
    expect(listed.find((k) => k.id === enabled.id)?.config_delivery).toBe(true);
  });

  test("setApiKeyConfigDelivery flips access immediately via cache invalidation", async () => {
    const created = makeKey({ name: "flip me" });
    expect(created.key.config_delivery).toBe(false);

    const before = await app.request("/managed/settings", {
      headers: { "x-api-key": created.secret },
    });
    expect(before.status).toBe(403);

    expect(keys.setApiKeyConfigDelivery(created.id, true)).toBe(true);
    expect(keys.setApiKeyConfigDelivery("missing-id", true)).toBe(false);

    const after = await app.request("/managed/settings", {
      headers: { "x-api-key": created.secret },
    });
    expect(after.status).toBe(200);

    // The cached resolution reflects the new flag too.
    expect(keys.resolveApiKey(created.secret)?.configDelivery).toBe(true);

    expect(keys.setApiKeyConfigDelivery(created.id, false)).toBe(true);
    const revoked = await app.request("/managed/settings", {
      headers: { "x-api-key": created.secret },
    });
    expect(revoked.status).toBe(403);
  });

  test("prefix cache expires after 30s so cross-instance revocations apply", () => {
    const created = makeKey({ name: "cross instance" });
    expect(keys.resolveApiKey(created.secret)).not.toBeNull();

    // Simulate another instance revoking the key directly in SQL without
    // touching this process's cache.
    db.run("UPDATE api_keys SET revoked_at = ? WHERE id = ?", [
      new Date().toISOString(),
      created.id,
    ]);

    // Still served from the cache before the TTL elapses.
    expect(keys.resolveApiKey(created.secret)).not.toBeNull();

    const base = Date.now();
    try {
      setSystemTime(new Date(base + 30_001));
      expect(keys.resolveApiKey(created.secret)).toBeNull();
    } finally {
      setSystemTime();
    }
  });
});

describe("GET /desktop/bootstrap authorization", () => {
  test("require_token=true accepts only token or admin credentials", async () => {
    const saved = saveDesktopBootstrapConfig({
      base_url: origin,
      models: ["claude-opus-4-6"],
      require_token: true,
      rotate_token: true,
    });
    const token = saved.token!;
    expect(typeof token).toBe("string");

    // Anonymous -> 401.
    const anon = await app.request("/desktop/bootstrap");
    expect(anon.status).toBe(401);
    expect(((await anon.json()) as any).error.type).toBe("authentication_error");

    // Wrong token -> 401.
    const wrong = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: "relay-boot-wrong" },
    });
    expect(wrong.status).toBe(401);

    // Correct token -> 200 with ETag/304.
    const withToken = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: token },
    });
    expect(withToken.status).toBe(200);
    expect(withToken.headers.get("cache-control")).toBe("no-store");
    const etag = withToken.headers.get("etag")!;
    const notModified = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: token, "if-none-match": etag },
    });
    expect(notModified.status).toBe(304);

    // Inference client key is never accepted, even with config_delivery.
    const inference = makeKey({ name: "inference", configDelivery: true });
    const withInference = await app.request("/desktop/bootstrap", {
      headers: { "x-api-key": inference.secret },
    });
    expect(withInference.status).toBe(401);

    // Admin-scoped client key is accepted.
    const adminKey = makeKey({ name: "admin", scope: "admin" });
    const withAdminKey = await app.request("/desktop/bootstrap", {
      headers: { "x-api-key": adminKey.secret },
    });
    expect(withAdminKey.status).toBe(200);

    // Master key is accepted.
    const withMaster = await app.request("/desktop/bootstrap", {
      headers: master,
    });
    expect(withMaster.status).toBe(200);
  });

  test("require_token=false keeps the endpoint open", async () => {
    saveDesktopBootstrapConfig({
      base_url: origin,
      models: ["claude-opus-4-6"],
      require_token: false,
      rotate_token: true,
    });
    const res = await app.request("/desktop/bootstrap");
    expect(res.status).toBe(200);
    const profile = (await res.json()) as any;
    expect(profile.inferenceProvider).toBe("gateway");
  });

  test("require_token=false never exposes a static credential anonymously", async () => {
    const key = makeKey({ name: "bootstrap static" });
    saveDesktopBootstrapConfig({
      base_url: origin,
      models: ["claude-opus-4-6"],
      credential_kind: "static",
      api_key: key.secret,
      require_token: false,
    });
    const anon = await app.request("/desktop/bootstrap");
    expect(anon.status).toBe(401);

    const withMaster = await app.request("/desktop/bootstrap", {
      headers: master,
    });
    expect(withMaster.status).toBe(200);
    const profile = (await withMaster.json()) as any;
    expect(profile.inferenceGatewayApiKey).toBe(key.secret);
  });
});
