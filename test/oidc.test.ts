import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";

const { v1 } = await import("../src/routes/v1");
const { admin } = await import("../src/routes/admin");
const { oauth } = await import("../src/routes/oauth");
const { verifyOidcToken, resetOidcCache } = await import("../src/oidc");
const store = await import("../src/store");
const { invalidateCatalog, getCatalog } = await import("../src/catalog");

const app = new Hono();
app.route("/v1", v1);
app.route("/admin", admin);
app.route("/", oauth);

const master = { "x-api-key": "test-key" };
const audience = "relay-api";

let idp: ReturnType<typeof Bun.serve>;
let issuer = "";
let privateKey: CryptoKey;
let otherPrivateKey: CryptoKey;
let providerId = "";
let pendingNonce = "";
let pendingChallenge = "";
let pendingGroups: string[] = ["relay-admins"];
let pendingEmail: string | null = "ada@acme.test";
let pendingOid: string | null = null;

function cookieValue(res: Response, name: string): string {
  const raw = res.headers.get("set-cookie") || "";
  const match = new RegExp(`(?:^|,\\s*)${name}=([^;]+)`).exec(raw);
  return match ? `${name}=${match[1]}` : "";
}

function b64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlJson(value: unknown): string {
  return b64url(new TextEncoder().encode(JSON.stringify(value)));
}

function generateRsa(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  ) as Promise<CryptoKeyPair>;
}

interface MintOptions {
  key?: CryptoKey;
  alg?: string;
  kid?: string;
}

async function mint(
  claims: Record<string, unknown> = {},
  options: MintOptions = {},
): Promise<string> {
  const header = {
    alg: options.alg ?? "RS256",
    typ: "JWT",
    kid: options.kid ?? "test-kid",
  };
  const payload = {
    iss: issuer,
    aud: audience,
    sub: "user-1",
    email: "ada@acme.test",
    exp: Math.floor(Date.now() / 1000) + 300,
    ...claims,
  };
  const signingInput = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  if (header.alg === "none") return `${signingInput}.`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    options.key ?? privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${b64url(new Uint8Array(signature))}`;
}

async function configureOidc(policies: unknown[] = []) {
  const res = await app.request("/admin/settings", {
    method: "POST",
    headers: { ...master, "content-type": "application/json" },
    body: JSON.stringify({
      oidc_config: {
        issuer,
        audience,
        clientId: "relay-dashboard",
        groupsClaim: "groups",
        emailClaim: "email",
      },
      oidc_policies: policies,
    }),
  });
  expect(res.status).toBe(200);
}

beforeAll(async () => {
  const pair = await generateRsa();
  privateKey = pair.privateKey;
  otherPrivateKey = (await generateRsa()).privateKey;
  const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as Record<
    string,
    unknown
  >;
  const jwk = { ...publicJwk, kid: "test-kid", alg: "RS256", use: "sig" };

  idp = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/.well-known/openid-configuration") {
        return Response.json({
          issuer,
          jwks_uri: `${issuer}/jwks`,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
        });
      }
      if (url.pathname === "/token" && req.method === "POST") {
        const form = new URLSearchParams(await req.text());
        const verifier = form.get("code_verifier") || "";
        const digest = new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(verifier),
          ),
        );
        if (
          form.get("code") !== "test-code" ||
          b64url(digest) !== pendingChallenge
        ) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        const idToken = await mint({
          aud: "relay-dashboard",
          nonce: pendingNonce,
          groups: pendingGroups,
          email: pendingEmail === null ? undefined : pendingEmail,
          ...(pendingOid ? { oid: pendingOid } : {}),
        });
        return Response.json({
          id_token: idToken,
          access_token: idToken,
          token_type: "Bearer",
          expires_in: 300,
        });
      }
      if (url.pathname === "/jwks") {
        return Response.json({ keys: [jwk] });
      }
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            {
              id: "acme/claude-sonnet-mock",
              name: "Claude Sonnet Mock",
              description: "A mock Claude",
            },
            { id: "z-ai/glm-4.6", name: "GLM 4.6" },
          ],
        });
      }
      if (url.pathname === "/v1/messages") {
        return Response.json({
          id: "msg_oidc",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-mock",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 2, output_tokens: 1 },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  issuer = `http://127.0.0.1:${idp.port}`;

  const provider = store.createProvider({
    name: "OIDC mock",
    type: "commandcode",
    base_url: `${issuer}/v1`,
    api_key: "mock-key",
    enabled: true,
  });
  providerId = provider.id;
  invalidateCatalog();
  await getCatalog(true);
});

afterAll(async () => {
  if (providerId) {
    store.deleteProvider(providerId);
    invalidateCatalog();
  }
  await app.request("/admin/settings", {
    method: "POST",
    headers: { ...master, "content-type": "application/json" },
    body: JSON.stringify({
      oidc_config: { issuer: "", audience: "", enabled: false },
      oidc_policies: [],
    }),
  });
  resetOidcCache();
  idp.stop(true);
});

describe("OIDC authentication", () => {
  test("valid token with a group policy filters models", async () => {
    await configureOidc([
      { name: "eng", groups: ["eng"], allowed_models: ["claude-*"] },
    ]);
    const token = await mint({ groups: ["eng"] });
    const res = await app.request("/v1/models", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    const ids = body.data.map((m: any) => m.id);
    expect(ids).toContain("claude-sonnet-mock");
    expect(ids).not.toContain("glm-4.6");

    const settings = (await (
      await app.request("/admin/settings", { headers: master })
    ).json()) as any;
    expect(settings.oidc.enabled).toBe(true);
    expect(settings.oidc_policies).toHaveLength(1);
  });

  test("matching policy denies models outside its allow-list", async () => {
    await configureOidc([
      { name: "ops", groups: ["ops"], allowed_models: ["glm-*"] },
    ]);
    const token = await mint({ groups: ["ops"] });
    const models = (await (
      await app.request("/v1/models", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as any;
    expect(models.data.map((m: any) => m.id)).toEqual(["glm-4.6"]);

    const forbidden = await app.request("/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-mock",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(forbidden.status).toBe(403);
    const error = (await forbidden.json()) as any;
    expect(error.error.type).toBe("permission_error");

    const hidden = await app.request("/v1/models/claude-sonnet-mock", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(hidden.status).toBe(404);
  });

  test("no matching policy defaults to deny", async () => {
    await configureOidc([
      { name: "only-finance", groups: ["finance"], allowed_models: ["*"] },
    ]);
    const token = await mint({ groups: ["contractors"] });
    const models = (await (
      await app.request("/v1/models", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as any;
    expect(models.data).toEqual([]);

    const denied = await app.request("/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-mock",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(denied.status).toBe(403);
  });

  test("email domain policies match", async () => {
    await configureOidc([
      {
        name: "acme-domain",
        email_domains: ["acme.test"],
        allowed_models: ["glm-*"],
      },
    ]);
    const token = await mint({ email: "someone@acme.test", groups: [] });
    const models = (await (
      await app.request("/v1/models", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as any;
    expect(models.data.map((m: any) => m.id)).toEqual(["glm-4.6"]);
  });

  test("admin policy grants admin access", async () => {
    await configureOidc([
      {
        name: "admins",
        groups: ["relay-admins"],
        allowed_models: ["*"],
        admin: true,
      },
    ]);
    const token = await mint({ groups: ["relay-admins"] });
    const res = await app.request("/admin/me", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.authenticated).toBe(true);
  });

  test("rejects bad signature, audience, expiry, and alg none", async () => {
    await configureOidc([
      { name: "eng", groups: ["eng"], allowed_models: ["*"] },
    ]);

    const badSignature = await mint(
      { groups: ["eng"] },
      { key: otherPrivateKey },
    );
    const wrongAudience = await mint({ groups: ["eng"], aud: "other" });
    const expired = await mint({
      groups: ["eng"],
      exp: Math.floor(Date.now() / 1000) - 3600,
    });
    const noneAlg = await mint({ groups: ["eng"] }, { alg: "none" });

    for (const token of [badSignature, wrongAudience, expired, noneAlg]) {
      const res = await app.request("/v1/models", {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(401);
    }
  });

  test("nonce is validated when requested", async () => {
    await configureOidc([{ name: "eng", groups: ["eng"], allowed_models: ["*"] }]);
    const token = await mint({ groups: ["eng"], nonce: "abc" });
    await expect(verifyOidcToken(token, { nonce: "abc" })).resolves.toBeDefined();
    await expect(verifyOidcToken(token, { nonce: "wrong" })).rejects.toThrow(
      "nonce",
    );
  });

  test("allowed OIDC requests succeed and logs carry principal + policy attribution", async () => {
    await configureOidc([
      { name: "eng", groups: ["eng"], allowed_models: ["claude-*"] },
    ]);
    const token = await mint({
      groups: ["eng"],
      sub: "attr-user",
      email: "attr@acme.test",
    });
    const response = await app.request("/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-mock",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(response.status).toBe(200);

    const logs = (await (
      await app.request("/admin/logs?limit=20&model=claude-sonnet-mock", {
        headers: master,
      })
    ).json()) as any;
    const row = logs.logs.find((log: any) => log.key_id === "oidc:attr-user");
    expect(row).toBeDefined();
    expect(row.key_name).toBe("attr@acme.test");
    expect(row.principal_sub).toBe("attr-user");
    expect(row.principal_email).toBe("attr@acme.test");
    expect(JSON.parse(row.principal_groups)).toEqual(["eng"]);
    expect(row.policy_name).toBe("eng");
  });

  test("prefers immutable Entra oid claim and falls back to sub", async () => {
    await configureOidc([
      { name: "eng", groups: ["eng"], allowed_models: ["claude-*"] },
    ]);
    const withOid = await mint({
      oid: "entra-oid-123",
      sub: "pairwise-sub-1",
      groups: ["eng"],
      email: "oid@acme.test",
    });
    const response = await app.request("/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${withOid}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-mock",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(response.status).toBe(200);

    const logs = (await (
      await app.request("/admin/logs?limit=20&model=claude-sonnet-mock", {
        headers: master,
      })
    ).json()) as any;
    const row = logs.logs.find(
      (log: any) => log.key_id === "oidc:entra-oid-123",
    );
    expect(row).toBeDefined();
    expect(row.principal_sub).toBe("entra-oid-123");
    expect(row.principal_email).toBe("oid@acme.test");
    expect(row.policy_name).toBe("eng");
    expect(
      logs.logs.some((log: any) => log.key_id === "oidc:pairwise-sub-1"),
    ).toBe(false);

    const withoutOid = await mint({
      sub: "pairwise-sub-2",
      groups: ["eng"],
    });
    const verified = await verifyOidcToken(withoutOid);
    expect(verified.subject).toBe("pairwise-sub-2");
    const verifiedWithOid = await verifyOidcToken(withOid);
    expect(verifiedWithOid.subject).toBe("entra-oid-123");
  });

  test("deny_models globs override allowed_models", async () => {
    await configureOidc([
      {
        name: "restricted",
        groups: ["restricted"],
        allowed_models: ["*"],
        deny_models: ["claude-*"],
      },
    ]);
    const token = await mint({ groups: ["restricted"] });
    const models = (await (
      await app.request("/v1/models", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as any;
    expect(models.data.map((m: any) => m.id)).toEqual(["glm-4.6"]);

    const denied = await app.request("/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-mock",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as any).error.type).toBe("permission_error");

    const single = await app.request("/v1/models/claude-sonnet-mock", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(single.status).toBe(404);
  });

  test("policy budgets are enforced per OIDC principal", async () => {
    await configureOidc([
      {
        name: "budgeted",
        groups: ["budgeted"],
        allowed_models: ["claude-*"],
        budget_usd: 1,
        budget_period: "total",
      },
    ]);
    store.insertLog({
      method: "POST",
      path: "/v1/messages",
      model: "claude-sonnet-mock",
      upstreamModel: "claude-sonnet-mock",
      provider: "mock",
      status: 200,
      ok: true,
      latencyMs: 10,
      stream: false,
      inputTokens: 10,
      outputTokens: 10,
      error: null,
      attempt: 1,
      keyId: "oidc:budget-user",
      keyName: "budget@acme.test",
      costUsd: 5,
      requestId: null,
    });
    const token = await mint({ groups: ["budgeted"], sub: "budget-user" });
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-mock",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(402);
    const body = (await res.json()) as any;
    expect(body.error.type).toBe("billing_error");
  });

  test("dashboard OIDC login uses PKCE and sets an admin session", async () => {
    await configureOidc([
      {
        name: "admins",
        groups: ["relay-admins"],
        allowed_models: ["*"],
        admin: true,
      },
    ]);
    pendingGroups = ["relay-admins"];

    const methods = (await (
      await app.request("/admin/auth-methods")
    ).json()) as any;
    expect(methods.oidc).toBe(true);

    const login = await app.request("/admin/oidc/login", {
      redirect: "manual",
    });
    expect(login.status).toBe(302);
    const loginCookie = cookieValue(login, "rc_oidc_state");
    const location = new URL(login.headers.get("location")!);
    expect(location.pathname).toBe("/authorize");
    expect(location.searchParams.get("client_id")).toBe("relay-dashboard");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    pendingNonce = location.searchParams.get("nonce")!;
    pendingChallenge = location.searchParams.get("code_challenge")!;
    const state = location.searchParams.get("state")!;

    const callback = await app.request(
      `/admin/oidc/callback?code=test-code&state=${encodeURIComponent(state)}`,
      { redirect: "manual", headers: { cookie: loginCookie } },
    );
    expect(callback.status).toBe(302);
    const setCookie = callback.headers.get("set-cookie") || "";
    expect(setCookie).toContain("rc_session=");
    const cookie = cookieValue(callback, "rc_session");

    const me = await app.request("/admin/me", { headers: { cookie } });
    expect(me.status).toBe(200);
    const meBody = (await me.json()) as any;
    expect(meBody.authenticated).toBe(true);
    expect(meBody.principal.email).toBe("ada@acme.test");
    expect(meBody.principal.policy).toBe("admins");

    const sessions = (await (
      await app.request("/admin/sessions", { headers: master })
    ).json()) as any;
    const session = sessions.sessions.find(
      (item: any) => item.email === "ada@acme.test",
    );
    expect(session).toBeDefined();
    expect(session.admin).toBe(true);
    expect(session.policy).toBe("admins");

    const revoke = await app.request(`/admin/sessions/${session.id}`, {
      method: "DELETE",
      headers: master,
    });
    expect(revoke.status).toBe(200);
    const afterRevoke = await app.request("/admin/me", { headers: { cookie } });
    expect(afterRevoke.status).toBe(401);
  });

  test("OIDC next redirect rejects backslash/open-redirect forms", async () => {
    await configureOidc([
      {
        name: "admins",
        groups: ["relay-admins"],
        allowed_models: ["*"],
        admin: true,
      },
    ]);
    pendingGroups = ["relay-admins"];
    const login = await app.request(
      "/admin/oidc/login?next=%2F%5Cevil.example",
      { redirect: "manual" },
    );
    expect(login.status).toBe(302);
    const loginCookie = cookieValue(login, "rc_oidc_state");
    const location = new URL(login.headers.get("location")!);
    pendingNonce = location.searchParams.get("nonce")!;
    pendingChallenge = location.searchParams.get("code_challenge")!;
    const state = location.searchParams.get("state")!;
    const callback = await app.request(
      `/admin/oidc/callback?code=test-code&state=${encodeURIComponent(state)}`,
      { redirect: "manual", headers: { cookie: loginCookie } },
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/");
  });

  test("device approval by an OIDC session inherits the session's model policy", async () => {
    await configureOidc([
      {
        name: "admins-claude-only",
        groups: ["relay-admins"],
        allowed_models: ["claude-*"],
        admin: true,
      },
    ]);
    pendingGroups = ["relay-admins"];
    const login = await app.request("/admin/oidc/login", { redirect: "manual" });
    const loginCookie = cookieValue(login, "rc_oidc_state");
    const location = new URL(login.headers.get("location")!);
    pendingNonce = location.searchParams.get("nonce")!;
    pendingChallenge = location.searchParams.get("code_challenge")!;
    const state = location.searchParams.get("state")!;
    const callback = await app.request(
      `/admin/oidc/callback?code=test-code&state=${encodeURIComponent(state)}`,
      { redirect: "manual", headers: { cookie: loginCookie } },
    );
    const cookie = cookieValue(callback, "rc_session");

    const deviceRes = await app.request("/oauth/device_authorization", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "client_id=desktop",
    });
    const device = (await deviceRes.json()) as any;
    const approve = await app.request("/oauth/device/approve", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ user_code: device.user_code, decision: "approve" }),
    });
    expect(approve.status).toBe(200);
    const tokenRes = await app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `grant_type=urn:ietf:params:oauth:grant-type:device_code&device_code=${encodeURIComponent(device.device_code)}`,
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as any;
    const models = (await (
      await app.request("/v1/models", {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      })
    ).json()) as any;
    expect(models.data.map((m: any) => m.id)).toEqual(["claude-sonnet-mock"]);
  });

  test("logout revokes the per-user dashboard session", async () => {
    await configureOidc([
      {
        name: "admins",
        groups: ["relay-admins"],
        allowed_models: ["*"],
        admin: true,
      },
    ]);
    pendingGroups = ["relay-admins"];
    const login = await app.request("/admin/oidc/login", {
      redirect: "manual",
    });
    const loginCookie = cookieValue(login, "rc_oidc_state");
    const location = new URL(login.headers.get("location")!);
    pendingNonce = location.searchParams.get("nonce")!;
    pendingChallenge = location.searchParams.get("code_challenge")!;
    const state = location.searchParams.get("state")!;
    const callback = await app.request(
      `/admin/oidc/callback?code=test-code&state=${encodeURIComponent(state)}`,
      { redirect: "manual", headers: { cookie: loginCookie } },
    );
    const cookie = cookieValue(callback, "rc_session");
    expect(
      (await app.request("/admin/me", { headers: { cookie } })).status,
    ).toBe(200);
    const logout = await app.request("/admin/logout", {
      method: "POST",
      headers: { cookie },
    });
    expect(logout.status).toBe(200);
    expect(
      (await app.request("/admin/me", { headers: { cookie } })).status,
    ).toBe(401);
  });

  test("auth audit records OIDC sign-ins and admin login failures", async () => {
    await configureOidc([
      {
        name: "admins",
        groups: ["relay-admins"],
        allowed_models: ["*"],
        admin: true,
      },
    ]);
    pendingGroups = ["relay-admins"];
    const login = await app.request("/admin/oidc/login", {
      redirect: "manual",
    });
    const loginCookie = cookieValue(login, "rc_oidc_state");
    const location = new URL(login.headers.get("location")!);
    pendingNonce = location.searchParams.get("nonce")!;
    pendingChallenge = location.searchParams.get("code_challenge")!;
    const state = location.searchParams.get("state")!;
    const callback = await app.request(
      `/admin/oidc/callback?code=test-code&state=${encodeURIComponent(state)}`,
      { redirect: "manual", headers: { cookie: loginCookie } },
    );
    expect(callback.status).toBe(302);

    const audit = (await (
      await app.request("/admin/audit?event=oidc.login&limit=20", {
        headers: master,
      })
    ).json()) as any;
    expect(
      audit.events.some(
        (event: any) =>
          event.outcome === "success" && event.email === "ada@acme.test",
      ),
    ).toBe(true);

    await app.request("/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "wrong-key" }),
    });
    const adminAudit = (await (
      await app.request("/admin/audit?event=admin.login&limit=20", {
        headers: master,
      })
    ).json()) as any;
    expect(adminAudit.events.some((event: any) => event.outcome === "failure")).toBe(
      true,
    );
  });

  test("dashboard OIDC login requires an admin policy", async () => {
    await configureOidc([
      { name: "eng", groups: ["eng"], allowed_models: ["*"] },
    ]);
    pendingGroups = ["eng"];
    const login = await app.request("/admin/oidc/login", {
      redirect: "manual",
    });
    const loginCookie = cookieValue(login, "rc_oidc_state");
    const location = new URL(login.headers.get("location")!);
    pendingNonce = location.searchParams.get("nonce")!;
    pendingChallenge = location.searchParams.get("code_challenge")!;
    const state = location.searchParams.get("state")!;

    const callback = await app.request(
      `/admin/oidc/callback?code=test-code&state=${encodeURIComponent(state)}`,
      { redirect: "manual", headers: { cookie: loginCookie } },
    );
    expect(callback.status).toBe(403);
    expect(cookieValue(callback, "rc_session")).toBe("");
  });

  test("dashboard login falls back to the derived subject (oid) when email is absent", async () => {
    await configureOidc([
      {
        name: "admins",
        groups: ["relay-admins"],
        allowed_models: ["*"],
        admin: true,
      },
    ]);
    pendingGroups = ["relay-admins"];
    pendingEmail = null;
    pendingOid = "entra-oid-777";
    try {
      const login = await app.request("/admin/oidc/login", {
        redirect: "manual",
      });
      const loginCookie = cookieValue(login, "rc_oidc_state");
      const location = new URL(login.headers.get("location")!);
      pendingNonce = location.searchParams.get("nonce")!;
      pendingChallenge = location.searchParams.get("code_challenge")!;
      const state = location.searchParams.get("state")!;
      const callback = await app.request(
        `/admin/oidc/callback?code=test-code&state=${encodeURIComponent(state)}`,
        { redirect: "manual", headers: { cookie: loginCookie } },
      );
      expect(callback.status).toBe(302);
      const cookie = cookieValue(callback, "rc_session");
      const me = await app.request("/admin/me", { headers: { cookie } });
      expect(me.status).toBe(200);
      const meBody = (await me.json()) as any;
      expect(meBody.principal.email).toBe("entra-oid-777");
      expect(meBody.principal.email).not.toBe("user-1");
    } finally {
      pendingEmail = "ada@acme.test";
      pendingOid = null;
    }
  });

  test("dashboard OIDC callback rejects unknown state", async () => {
    await configureOidc([
      { name: "admins", groups: ["relay-admins"], allowed_models: ["*"], admin: true },
    ]);
    const callback = await app.request(
      "/admin/oidc/callback?code=test-code&state=unknown",
      { redirect: "manual" },
    );
    expect(callback.status).toBe(400);
  });
});
