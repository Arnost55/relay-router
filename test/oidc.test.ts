import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";

const { v1 } = await import("../src/routes/v1");
const { admin } = await import("../src/routes/admin");
const { verifyOidcToken, resetOidcCache } = await import("../src/oidc");
const store = await import("../src/store");
const { invalidateCatalog, getCatalog } = await import("../src/catalog");

const app = new Hono();
app.route("/v1", v1);
app.route("/admin", admin);

const master = { "x-api-key": "test-key" };
const audience = "relay-api";

let idp: ReturnType<typeof Bun.serve>;
let issuer = "";
let privateKey: CryptoKey;
let otherPrivateKey: CryptoKey;
let providerId = "";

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
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/.well-known/openid-configuration") {
        return Response.json({
          issuer,
          jwks_uri: `${issuer}/jwks`,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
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
});
