import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";

import {
  clearEnterprisePolicy,
  setEnterprisePolicy,
} from "../src/enterprise-policy";
import { admin } from "../src/routes/admin";
import { managed } from "../src/routes/managed";
import * as keys from "../src/keys";
import * as store from "../src/store";
import { getCatalog, invalidateCatalog } from "../src/catalog";
import {
  getAliasTier,
  getClaudeExposure,
  setAliasTier,
  setClaudeExposure,
} from "../src/model-exposure";
import {
  DESKTOP_BOOTSTRAP_SETTING_KEY,
  verifyBootstrapToken,
} from "../src/desktop-bootstrap";

const app = new Hono();
app.route("/admin", admin);
app.route("/", managed);

const auth = { "x-api-key": "test-key" };
const origin = "https://relay.example.com";
const TOKEN_HEADER = "x-relay-bootstrap-token";

let server: ReturnType<typeof Bun.serve>;
let providerId = "";
let originalExposure: string;
let originalTier: string;
let originalPublicUrl: string | undefined;
const createdKeyIds: string[] = [];

function postJson(
  path: string,
  body: unknown,
  headers: Record<string, string> = auth,
): Promise<Response> {
  return app.request(path, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function makeKey(name: string): { id: string; secret: string } {
  const created = keys.createApiKey({
    name,
    scope: "inference",
    allowedModels: [],
  });
  createdKeyIds.push(created.key.id);
  return { id: created.key.id, secret: created.secret };
}

function clearBootstrap(): void {
  store.setSetting(DESKTOP_BOOTSTRAP_SETTING_KEY, null);
}

async function configure(
  body: Record<string, unknown>,
): Promise<{ token?: string; view: any; endpoint: string; minimalConfig: any }> {
  const res = await postJson("/admin/bootstrap-config", body);
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  return data;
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
              description: "A mock Claude",
              max_input_tokens: 1_000_000,
            },
            { id: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6" },
            { id: "anthropic/claude-haiku-4-5", name: "Claude Haiku 4.5" },
            { id: "z-ai/glm-5.2", name: "GLM 5.2" },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const provider = store.createProvider({
    name: "DesktopBootstrapMock",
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
  for (const id of createdKeyIds.splice(0)) {
    try {
      keys.revokeApiKey(id);
    } catch {
      /* ignore */
    }
  }
});

describe("admin bootstrap-config API", () => {
  test("requires admin authentication", async () => {
    const get = await app.request("/admin/bootstrap-config");
    expect(get.status).toBe(401);

    const post = await app.request("/admin/bootstrap-config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(post.status).toBe(401);
  });

  test("GET returns safe defaults with minimal local bootstrap config", async () => {
    const res = await app.request("/admin/bootstrap-config", { headers: auth });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(true);
    expect(data.endpoint).toBe("http://localhost/desktop/bootstrap");
    expect(data.has_token).toBe(false);
    expect(data.token).toBeUndefined();
    expect(data.config).toMatchObject({
      version: 1,
      updatedAt: null,
      base_url: null,
      credential_kind: "interactive",
      auth_scheme: "bearer",
      models: "visible",
      require_token: true,
      has_api_key: false,
      has_token: false,
      helper_script_args: [],
    });
    expect(data.config.updatedAt).toBeNull();
    expect(data.config.api_key).toBeUndefined();
    expect(data.config.api_key_encrypted).toBeUndefined();
    expect(data.config.token).toBeUndefined();
    expect(data.config.token_encrypted).toBeUndefined();

    expect(data.minimalConfig).toEqual({
      deploymentMode: "3p",
      disableDeploymentModeChooser: true,
      bootstrapEnabled: true,
      bootstrapUrl: "http://localhost/desktop/bootstrap",
      trustBootstrapDelivery: true,
      bootstrapHeaders: { "X-Relay-Bootstrap-Token": "<bootstrap-token>" },
    });
  });

  test("POST interactive saves config and returns a bootstrap token exactly once", async () => {
    const first = await app.request("/admin/bootstrap-config", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        base_url: `${origin}/`,
        models: "visible",
        session_lifetime_sec: 28800,
        stream_idle_timeout_sec: 120,
      }),
    });
    expect(first.status).toBe(200);
    const data = (await first.json()) as any;
    expect(data.ok).toBe(true);
    expect(data.config.credential_kind).toBe("interactive");
    expect(data.config.base_url).toBe(origin);
    expect(data.config.models).toBe("visible");
    expect(data.config.require_token).toBe(true);
    expect(data.config.has_token).toBe(true);
    expect(data.config.session_lifetime_sec).toBe(28800);
    expect(data.config.stream_idle_timeout_sec).toBe(120);
    expect(typeof data.token).toBe("string");
    expect(data.token.startsWith("relay-boot-")).toBe(true);
    expect(data.minimalConfig.bootstrapHeaders).toEqual({
      "X-Relay-Bootstrap-Token": data.token,
    });
    expect(data.config.token).toBeUndefined();
    expect(data.config.token_encrypted).toBeUndefined();

    // GET never exposes the token.
    const get = await app.request("/admin/bootstrap-config", { headers: auth });
    const getBody = await get.text();
    expect(getBody).not.toContain(data.token);
    const parsed = JSON.parse(getBody);
    expect(parsed.config.has_token).toBe(true);
    expect(parsed.token).toBeUndefined();
    expect(parsed.minimalConfig.bootstrapHeaders["X-Relay-Bootstrap-Token"]).toBe(
      "<bootstrap-token>",
    );
    expect(verifyBootstrapToken(data.token)).toBe(true);
    expect(verifyBootstrapToken("relay-boot-wrong")).toBe(false);

    // A normal update keeps the existing token and does not return it.
    const second = await postJson("/admin/bootstrap-config", {
      base_url: origin,
      models: "visible",
      require_token: true,
    });
    expect(second.status).toBe(200);
    const secondData = (await second.json()) as any;
    expect(secondData.token).toBeUndefined();
    expect(secondData.config.has_token).toBe(true);
    expect(verifyBootstrapToken(data.token)).toBe(true);
  });

  test("rotate_token generates a new token and invalidates the old one", async () => {
    const initial = await configure({ base_url: origin });
    const oldToken = initial.token as string;
    expect(typeof oldToken).toBe("string");

    const rotated = await configure({ base_url: origin, rotate_token: true });
    expect(typeof rotated.token).toBe("string");
    expect(rotated.token).not.toBe(oldToken);
    expect(rotated.token.startsWith("relay-boot-")).toBe(true);

    const oldRes = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: oldToken },
    });
    expect(oldRes.status).toBe(401);

    const newRes = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: rotated.token },
    });
    expect(newRes.status).toBe(200);
  });

  test("bootstrap_oidc configures per-user OIDC sign-in and omits static headers", async () => {
    const data = await configure({
      base_url: origin,
      bootstrap_oidc: {
        clientId: "relay-desktop",
        scopes: "openid profile email offline_access",
      },
    });
    expect(data.config.bootstrap_oidc).toEqual({
      clientId: "relay-desktop",
      scopes: "openid profile email offline_access",
    });
    expect(data.minimalConfig.bootstrapHeaders).toBeUndefined();
    expect(data.minimalConfig.bootstrapOidc).toEqual({
      clientId: "relay-desktop",
      issuer: "http://localhost",
      scopes: "openid profile email offline_access",
    });

    const get = await app.request("/admin/bootstrap-config", { headers: auth });
    const parsed = (await get.json()) as any;
    expect(parsed.config.bootstrap_oidc).toEqual(data.config.bootstrap_oidc);
    expect(parsed.minimalConfig.bootstrapOidc).toEqual(
      data.minimalConfig.bootstrapOidc,
    );

    const invalid = await postJson("/admin/bootstrap-config", {
      bootstrap_oidc: { clientId: "", scopes: "openid" },
    });
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as any).error.message).toContain(
      "bootstrap_oidc.clientId",
    );

    // Explicit null clears the OIDC bootstrap mode.
    const cleared = await postJson("/admin/bootstrap-config", {
      base_url: origin,
      bootstrap_oidc: null,
    });
    const clearedBody = (await cleared.json()) as any;
    expect(clearedBody.config.bootstrap_oidc).toBeNull();
    expect(clearedBody.minimalConfig.bootstrapHeaders).toBeDefined();
  });

  test("bootstrap_oidc without explicit scopes defaults to openid profile email offline_access account_sync", async () => {
    const data = await configure({
      base_url: origin,
      bootstrap_oidc: {
        clientId: "relay-desktop-default-scopes",
      },
    });
    expect(data.config.bootstrap_oidc).toEqual({
      clientId: "relay-desktop-default-scopes",
      scopes: "openid profile email offline_access account_sync",
    });
    expect(data.minimalConfig.bootstrapHeaders).toBeUndefined();
    expect(data.minimalConfig.bootstrapOidc).toEqual({
      clientId: "relay-desktop-default-scopes",
      issuer: "http://localhost",
      scopes: "openid profile email offline_access account_sync",
    });
  });

  test("require_token false omits bootstrapHeaders and allows unauthenticated fetch", async () => {
    const data = await configure({
      base_url: origin,
      require_token: false,
      models: "all",
    });
    expect(data.config.require_token).toBe(false);
    expect(data.minimalConfig.bootstrapHeaders).toBeUndefined();
    expect(data.minimalConfig.bootstrapUrl).toBe(
      "http://localhost/desktop/bootstrap",
    );
    expect(data.config.has_token).toBe(false);

    const get = await app.request("/admin/bootstrap-config", { headers: auth });
    const parsed = (await get.json()) as any;
    expect(parsed.config.require_token).toBe(false);
    expect(parsed.minimalConfig.bootstrapHeaders).toBeUndefined();

    const res = await app.request("/desktop/bootstrap");
    expect(res.status).toBe(200);
  });

  test("static credentials validate active inference client keys and never leak them", async () => {
    const missing = await postJson("/admin/bootstrap-config", {
      credential_kind: "static",
    });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as any).error.message).toContain("api_key");

    const master = await postJson("/admin/bootstrap-config", {
      credential_kind: "static",
      api_key: "test-key",
    });
    expect(master.status).toBe(400);
    expect(((await master.json()) as any).error.message).toContain("master key");

    const invalid = await postJson("/admin/bootstrap-config", {
      credential_kind: "static",
      api_key: "sk-relay-00000000000000000000000000000000",
    });
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as any).error.message).toContain(
      "not a valid active",
    );

    // Admin-scoped keys are rejected.
    const adminKey = keys.createApiKey({
      name: "admin scope key",
      scope: "admin",
      allowedModels: [],
    });
    createdKeyIds.push(adminKey.key.id);
    const wrongScope = await postJson("/admin/bootstrap-config", {
      credential_kind: "static",
      api_key: adminKey.secret,
    });
    expect(wrongScope.status).toBe(400);
    expect(((await wrongScope.json()) as any).error.message).toContain(
      "inference-scoped",
    );

    const { secret } = makeKey("bootstrap static key");
    const saved = await postJson("/admin/bootstrap-config", {
      credential_kind: "static",
      api_key: secret,
      auth_scheme: "x-api-key",
      base_url: origin,
      models: ["claude-opus-4-6"],
    });
    expect(saved.status).toBe(200);
    const savedData = (await saved.json()) as any;
    expect(savedData.config.credential_kind).toBe("static");
    expect(savedData.config.auth_scheme).toBe("x-api-key");
    expect(savedData.config.has_api_key).toBe(true);
    expect(JSON.stringify(savedData)).not.toContain(secret);
    expect(savedData.config.api_key).toBeUndefined();
    expect(savedData.config.api_key_encrypted).toBeUndefined();

    // Stored encrypted at rest (ROUTER_ENCRYPTION_KEY is set in test setup).
    const stored = store.getSetting<any>(DESKTOP_BOOTSTRAP_SETTING_KEY, null);
    expect(typeof stored.api_key_encrypted).toBe("string");
    expect(stored.api_key_encrypted.startsWith("enc:v1:")).toBe(true);
    expect(stored.api_key_encrypted).not.toContain(secret);

    // GET does not leak the secret.
    const get = await app.request("/admin/bootstrap-config", { headers: auth });
    const getText = await get.text();
    expect(getText).not.toContain(secret);
    expect(JSON.parse(getText).config.has_api_key).toBe(true);

    // Updating static without api_key keeps the existing stored key.
    const keep = await postJson("/admin/bootstrap-config", {
      credential_kind: "static",
      auth_scheme: "x-api-key",
      base_url: origin,
      models: ["claude-opus-4-6"],
    });
    expect(keep.status).toBe(200);
    expect(((await keep.json()) as any).config.has_api_key).toBe(true);

    // The bootstrap endpoint serves the decrypted key in the flat profile.
    const data = (await (await app.request("/admin/bootstrap-config", { headers: auth })).json()) as any;
    const extra = await postJson("/admin/bootstrap-config", {
      credential_kind: "static",
      auth_scheme: "x-api-key",
      base_url: origin,
      models: ["claude-opus-4-6"],
      rotate_token: true,
    });
    const token = ((await extra.json()) as any).token as string;
    expect(typeof token).toBe("string");
    const res = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: token },
    });
    expect(res.status).toBe(200);
    const profile = (await res.json()) as any;
    expect(profile.inferenceGatewayApiKey).toBe(secret);
    expect(profile.inferenceCredentialKind).toBe("static");
    expect(profile.inferenceGatewayAuthScheme).toBe("x-api-key");
    expect(profile.inferenceGatewayBaseUrl).toBe(origin);
    expect(profile.inferenceModels.map((m: any) => m.name)).toEqual([
      "claude-opus-4-6",
    ]);
    expect(data.config.has_api_key).toBe(true);
  });

  test("helper-script validates and saves helper fields", async () => {
    const missing = await postJson("/admin/bootstrap-config", {
      credential_kind: "helper-script",
    });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as any).error.message).toContain(
      "helper_script_path",
    );

    const badCases: Record<string, unknown>[] = [
      { credential_kind: "helper-script", helper_script_path: "   " },
      {
        credential_kind: "helper-script",
        helper_script_path: "/bin/h",
        helper_script_args: "not-array",
      },
      {
        credential_kind: "helper-script",
        helper_script_path: "/bin/h",
        helper_script_args: [1],
      },
      {
        credential_kind: "helper-script",
        helper_script_path: "/bin/h",
        helper_script_args: ["x".repeat(4097)],
      },
      {
        credential_kind: "helper-script",
        helper_script_path: "/bin/h",
        helper_ttl_sec: 0,
      },
      {
        credential_kind: "helper-script",
        helper_script_path: "/bin/h",
        helper_timeout_sec: 601,
      },
      {
        credential_kind: "helper-script",
        helper_script_path: "/bin/h",
        helper_timeout_sec: 1.5,
      },
      {
        credential_kind: "helper-script",
        helper_script_path: "/bin/\u0000h",
      },
      {
        credential_kind: "helper-script",
        helper_script_path: `/${"x".repeat(4096)}`,
      },
    ];
    for (const body of badCases) {
      const res = await postJson("/admin/bootstrap-config", body);
      expect(res.status).toBe(400);
      expect(typeof ((await res.json()) as any).error.message).toBe("string");
    }

    const saved = await postJson("/admin/bootstrap-config", {
      credential_kind: "helper-script",
      auth_scheme: "x-api-key",
      helper_script_path: "C:\\Program Files\\Relay\\credential-helper.cmd",
      helper_script_args: ["--json"],
      helper_ttl_sec: 3600,
      helper_timeout_sec: 60,
      base_url: origin,
    });
    expect(saved.status).toBe(200);
    const data = (await saved.json()) as any;
    expect(data.config.credential_kind).toBe("helper-script");
    expect(data.config.helper_script_path).toBe(
      "C:\\Program Files\\Relay\\credential-helper.cmd",
    );
    expect(data.config.helper_script_args).toEqual(["--json"]);
    expect(data.config.helper_ttl_sec).toBe(3600);
    expect(data.config.helper_timeout_sec).toBe(60);
    expect(data.config.has_api_key).toBe(false);

    const res = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: data.token },
    });
    expect(res.status).toBe(200);
    const profile = (await res.json()) as any;
    expect(profile.inferenceCredentialKind).toBe("helper-script");
    expect(profile.inferenceCredentialHelper).toBe(
      "C:\\Program Files\\Relay\\credential-helper.cmd",
    );
    expect(profile.inferenceCredentialHelperArgs).toEqual(["--json"]);
    expect(profile.inferenceCredentialHelperTtlSec).toBe(3600);
    expect(profile.inferenceCredentialHelperTimeoutSec).toBe(60);
    expect(profile.inferenceGatewayAuthScheme).toBe("x-api-key");
  });

  test("external-idp validates the oidc object and serves IdP profile fields", async () => {
    const missing = await postJson("/admin/bootstrap-config", {
      credential_kind: "external-idp",
    });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as any).error.message).toContain("oidc");

    const badIssuer = await postJson("/admin/bootstrap-config", {
      credential_kind: "external-idp",
      oidc: { clientId: "desktop", issuer: "ftp://idp.example.com" },
    });
    expect(badIssuer.status).toBe(400);
    expect(((await badIssuer.json()) as any).error.message).toContain("issuer");

    const emptyClient = await postJson("/admin/bootstrap-config", {
      credential_kind: "external-idp",
      oidc: { clientId: "", issuer: "https://idp.example.com" },
    });
    expect(emptyClient.status).toBe(400);
    expect(((await emptyClient.json()) as any).error.message).toContain(
      "clientId",
    );

    const unknownKey = await postJson("/admin/bootstrap-config", {
      credential_kind: "external-idp",
      oidc: {
        clientId: "desktop",
        issuer: "https://idp.example.com",
        surprise: true,
      },
    });
    expect(unknownKey.status).toBe(400);
    expect(((await unknownKey.json()) as any).error.message).toContain(
      "unknown key",
    );

    const saved = await postJson("/admin/bootstrap-config", {
      credential_kind: "external-idp",
      base_url: origin,
      oidc: {
        clientId: "desktop-client",
        issuer: "https://idp.example.com",
        scopes: "openid profile email",
        bearerTokenType: "access_token",
        authFlow: "browser",
        additionalRedirectReferrerHosts: "relay.example.com",
      },
    });
    expect(saved.status).toBe(200);
    const data = (await saved.json()) as any;
    expect(data.config.credential_kind).toBe("external-idp");
    expect(data.config.oidc).toEqual({
      clientId: "desktop-client",
      issuer: "https://idp.example.com",
      scopes: "openid profile email",
      bearerTokenType: "access_token",
      authFlow: "browser",
      additionalRedirectReferrerHosts: "relay.example.com",
    });

    const res = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: data.token },
    });
    expect(res.status).toBe(200);
    const profile = (await res.json()) as any;
    expect(profile.inferenceCredentialKind).toBe("external-idp");
    expect(profile.inferenceIdpOidc).toEqual({
      clientId: "desktop-client",
      issuer: "https://idp.example.com",
      scopes: "openid profile email",
      bearerTokenType: "access_token",
      additionalRedirectReferrerHosts: "relay.example.com",
    });
    expect(profile.inferenceIdpAuthFlow).toBe("browser");
    expect(profile.inferenceGatewayApiKey).toBeUndefined();
    expect(profile.inferenceGatewayAuthScheme).toBeUndefined();
  });

  test("rejects conflicting credential material across credential kinds", async () => {
    const cases: Record<string, unknown>[] = [
      {
        credential_kind: "interactive",
        oidc: { clientId: "desktop", issuer: "https://idp.example.com" },
      },
      {
        credential_kind: "interactive",
        api_key: "sk-relay-00000000000000000000000000000000",
      },
      {
        credential_kind: "interactive",
        helper_script_path: "/bin/h",
      },
      {
        credential_kind: "static",
        helper_script_path: "/bin/h",
      },
      {
        credential_kind: "helper-script",
        helper_script_path: "/bin/h",
        api_key: "sk-relay-00000000000000000000000000000000",
      },
      {
        credential_kind: "external-idp",
        oidc: { clientId: "desktop", issuer: "https://idp.example.com" },
        helper_script_path: "/bin/h",
      },
      {
        // Ambiguous implicit inference (multiple sources).
        helper_script_path: "/bin/h",
        oidc: { clientId: "desktop", issuer: "https://idp.example.com" },
      },
    ];
    for (const body of cases) {
      const res = await postJson("/admin/bootstrap-config", body);
      expect(res.status).toBe(400);
      expect(typeof ((await res.json()) as any).error.message).toBe("string");
    }
  });

  test("validates base_url, models, timeouts, require_token, unknown keys, and body shape", async () => {
    const badBodies: Record<string, unknown>[] = [
      { base_url: "ftp://relay.example.com" },
      { base_url: "not a url" },
      { base_url: `${origin}/?x=1` },
      { base_url: `${origin}/#frag` },
      { base_url: "https://user:pass@relay.example.com" },
      { models: "bogus" },
      { models: 42 },
      { models: [""] },
      { models: ["Bad Model!"] },
      { models: ["x".repeat(257)] },
      { models: Array.from({ length: 5001 }, (_, i) => `m${i}`) },
      { session_lifetime_sec: 0 },
      { session_lifetime_sec: -5 },
      { session_lifetime_sec: 1.5 },
      { stream_idle_timeout_sec: 0 },
      { stream_idle_timeout_sec: 3601 },
      { require_token: "yes" },
      { rotate_token: "yes" },
      { auth_scheme: "basic" },
      { credential_kind: "bogus" },
      { surprise: true },
    ];
    for (const body of badBodies) {
      const res = await postJson("/admin/bootstrap-config", body);
      expect(res.status).toBe(400);
      const data = (await res.json()) as any;
      expect(typeof data.error.message).toBe("string");
      expect(data.error.message.length).toBeGreaterThan(0);
    }

    const arrayBody = await postJson("/admin/bootstrap-config", []);
    expect(arrayBody.status).toBe(400);

    const invalidJson = await app.request("/admin/bootstrap-config", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: "not json",
    });
    expect(invalidJson.status).toBe(400);

    const saved = await postJson("/admin/bootstrap-config", {
      credential_kind: "interactive",
      models: ["claude-opus-4-6", "claude-opus-4-6", "claude-sonnet-4-6"],
      base_url: origin,
      session_lifetime_sec: 3600,
      stream_idle_timeout_sec: 60,
    });
    expect(saved.status).toBe(200);
    const data = (await saved.json()) as any;
    expect(data.config.models).toEqual([
      "claude-opus-4-6",
      "claude-sonnet-4-6",
    ]);
    expect(data.config.session_lifetime_sec).toBe(3600);
    expect(data.config.stream_idle_timeout_sec).toBe(60);
  });
});

describe("GET /desktop/bootstrap", () => {
  test("enforces bootstrap token or gateway credentials", async () => {
    const configured = await configure({
      base_url: origin,
      models: "all",
    });
    const token = configured.token as string;

    const anon = await app.request("/desktop/bootstrap");
    expect(anon.status).toBe(401);
    const anonBody = (await anon.json()) as any;
    expect(anonBody.type).toBe("error");
    expect(anonBody.error.type).toBe("authentication_error");

    const wrong = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: "relay-boot-nope" },
    });
    expect(wrong.status).toBe(401);

    const wrongKey = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: "relay-boot-nope", "x-api-key": "not-a-key" },
    });
    expect(wrongKey.status).toBe(401);

    const withToken = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: token },
    });
    expect(withToken.status).toBe(200);

    // Master key also authenticates.
    const withMaster = await app.request("/desktop/bootstrap", {
      headers: auth,
    });
    expect(withMaster.status).toBe(200);

    // Inference client keys are not a fallback for delivering managed config.
    const { secret } = makeKey("bootstrap endpoint client");
    const withClient = await app.request("/desktop/bootstrap", {
      headers: { "x-api-key": secret },
    });
    expect(withClient.status).toBe(401);
  });

  test("returns a flat managed profile (not wrapped) with base URL and models", async () => {
    const configured = await configure({
      base_url: `${origin}/`,
      models: ["claude-opus-4-6"],
    });
    const res = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: configured.token },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const profile = (await res.json()) as any;

    // Flat object — no wrapper keys, no bootstrap fields.
    expect(profile.config).toBeUndefined();
    expect(profile.profile).toBeUndefined();
    expect(profile.format).toBeUndefined();
    expect(profile.bootstrapUrl).toBeUndefined();
    expect(profile.bootstrapEnabled).toBeUndefined();
    expect(profile.bootstrapHeaders).toBeUndefined();

    expect(profile.inferenceProvider).toBe("gateway");
    expect(profile.inferenceGatewayBaseUrl).toBe(origin);
    expect(profile.inferenceCredentialKind).toBe("interactive");
    expect(profile.deploymentMode).toBe("3p");
    expect(profile.disableDeploymentModeChooser).toBe(true);
    expect(profile.modelDiscoveryEnabled).toBe(true);
    expect(profile.modelCatalogEnabled).toBe(false);
    expect(profile.inferenceModels).toEqual([
      {
        name: "claude-opus-4-6",
        labelOverride: "Claude Opus 4.6",
        behavesAs: "claude-opus-4-6",
        maxEffort: "medium",
      },
    ]);

    const master = await app.request("/desktop/bootstrap", { headers: auth });
    expect(master.status).toBe(200);
    expect(await master.json()).toEqual(profile);
  });

  test("uses request origin as gateway base URL when base_url is unset", async () => {
    const configured = await configure({
      models: ["claude-opus-4-6"],
      session_lifetime_sec: 7200,
      stream_idle_timeout_sec: 30,
    });
    const res = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: configured.token },
    });
    expect(res.status).toBe(200);
    const profile = (await res.json()) as any;
    expect(profile.inferenceGatewayBaseUrl).toBe("http://localhost");
    expect(profile.inferenceSessionLifetimeSec).toBe(7200);
    expect(profile.inferenceStreamIdleTimeoutSec).toBe(30);
  });

  test("merges enterprise policy MCP servers, skills, plugins, and Claude Code settings", async () => {
    setEnterprisePolicy({
      mcp: {
        servers: [
          {
            name: "docs",
            transport: "http",
            url: "https://mcp.example.com/mcp",
            headers: { Authorization: "Bearer token" },
            toolPolicy: { search: "allow" },
            defaultState: "on",
            toolTimeoutSec: 30,
          },
          {
            name: "local",
            transport: "stdio",
            command: "node",
            args: ["server.js"],
            env: { NODE_ENV: "production" },
          },
        ],
        disableLocalMcpServers: true,
      },
      skills: { disableBundledSkills: true },
      plugins: { userPluginMarketplacesEnabled: false },
      desktopProfile: { organizationInstructions: "Use approved tools." },
    });
    const configured = await configure({
      base_url: origin,
      models: ["claude-opus-4-6"],
    });
    const res = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: configured.token },
    });
    expect(res.status).toBe(200);
    const profile = (await res.json()) as any;

    expect(profile.managedMcpServers).toEqual([
      {
        name: "docs",
        transport: "http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer token" },
        toolTimeoutSec: 30,
        toolPolicy: { search: "allow" },
        defaultState: "on",
      },
      {
        name: "local",
        transport: "stdio",
        command: "node",
        args: ["server.js"],
        env: { NODE_ENV: "production" },
      },
    ]);
    expect(profile.disableBundledSkills).toBe(true);
    expect(profile.isLocalDevMcpEnabled).toBe(false);
    expect(profile.userPluginMarketplacesEnabled).toBe(false);
    expect(profile.organizationInstructions).toBe("Use approved tools.");
    expect(profile.claudeCodeSettings).toEqual({
      managedMcpServers: {
        docs: {
          type: "http",
          url: "https://mcp.example.com/mcp",
          headers: { Authorization: "Bearer token" },
        },
        local: {
          type: "stdio",
          command: "node",
          args: ["server.js"],
          env: { NODE_ENV: "production" },
        },
      },
      disableLocalMcpServers: true,
      disableBundledSkills: true,
    });
    // Relay connection fields stay owned by Relay.
    expect(profile.inferenceProvider).toBe("gateway");
    expect(profile.inferenceGatewayBaseUrl).toBe(origin);
  });

  test("supports ETag / If-None-Match 304 and changes ETag when config changes", async () => {
    const configured = await configure({
      base_url: origin,
      models: ["claude-opus-4-6"],
    });
    const token = configured.token as string;

    const first = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: token },
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);

    const notModified = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: token, "if-none-match": etag! },
    });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("etag")).toBe(etag);
    expect(notModified.headers.get("cache-control")).toBe("no-store");
    expect(await notModified.text()).toBe("");

    const weak = await app.request("/desktop/bootstrap", {
      headers: {
        [TOKEN_HEADER]: token,
        "if-none-match": `"other", W/${etag}`,
      },
    });
    expect(weak.status).toBe(304);

    const stale = await app.request("/desktop/bootstrap", {
      headers: { [TOKEN_HEADER]: token, "if-none-match": '"stale"' },
    });
    expect(stale.status).toBe(200);

    // Updating the bootstrap config changes the response body and ETag.
    await configure({
      base_url: origin,
      models: ["claude-sonnet-4-6"],
      rotate_token: true,
    });
    // Token rotated above; fetch fresh token via admin GET isn't possible, so
    // reconfigure once more with known token would also rotate. Instead log in
    // with master key to observe the new body with the stale ETag.
    const updated = await app.request("/desktop/bootstrap", {
      headers: { ...auth, "if-none-match": etag! },
    });
    expect(updated.status).toBe(200);
    expect(updated.headers.get("etag")).not.toBe(etag);
    const body = (await updated.json()) as any;
    expect(body.inferenceModels.map((m: any) => m.name)).toEqual([
      "claude-sonnet-4-6",
    ]);
  });
});
