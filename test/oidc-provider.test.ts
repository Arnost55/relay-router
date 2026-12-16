import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { Hono } from "hono";

const { adminOidc } = await import("../src/routes/admin-oidc");
const { oidcProvider } = await import("../src/routes/oidc-provider");
const { oauth } = await import("../src/routes/oauth");
const dbm = await import("../src/oidc-provider-db");
const prov = await import("../src/oidc-provider");
const store = await import("../src/store");
const limits = await import("../src/limits");
const deviceFlow = await import("../src/device-flow");
const db = (await import("../src/db")).db as any;

const app = new Hono();
app.route("/admin", adminOidc);
app.route("/", oidcProvider);
app.route("/", oauth);

const master = { "x-api-key": "test-key" };
const originalTrustProxy = process.env.TRUST_PROXY;

/* -------------------------------------------------------------------------- */
/* Cleanup helpers                                                            */
/* -------------------------------------------------------------------------- */

const TABLES = [
  "user_sync_profiles",
  "user_sessions",
  "password_reset_tokens",
  "user_recovery_codes",
  "two_factor_challenges",
  "oidc_refresh_tokens",
  "oidc_authorization_codes",
  "oidc_authorization_requests",
  "oidc_provider_keys",
  "oidc_clients",
  "waitlist_entries",
  "invites",
  "user_groups",
  "users",
  "groups",
  "roles",
];

function resetAll(): void {
  for (const table of TABLES) {
    db.run(`DELETE FROM ${table}`);
  }
  dbm.seedSystemRoles();
  store.setSetting(dbm.OIDC_PROVIDER_CONFIG_KEY, {});
  store.setSetting(dbm.REGISTRATION_POLICY_KEY, {});
  prov.resetProviderCaches();
  limits.resetRateLimits();
  deviceFlow.resetDeviceFlow();
  process.env.TRUST_PROXY = originalTrustProxy;
}

beforeEach(() => {
  resetAll();
});

afterEach(() => {
  process.env.TRUST_PROXY = originalTrustProxy;
  limits.resetRateLimits();
});

afterAll(() => {
  resetAll();
  process.env.TRUST_PROXY = originalTrustProxy;
});

/* -------------------------------------------------------------------------- */
/* Request helpers                                                            */
/* -------------------------------------------------------------------------- */

async function jsonReq(
  path: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const h: Record<string, string> = { ...headers };
  if (body !== undefined) h["content-type"] = "application/json";
  return app.request(path, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function adminPost(path: string, body?: unknown) {
  return jsonReq(path, "POST", body, master);
}
function adminPatch(path: string, body?: unknown) {
  return jsonReq(path, "PATCH", body, master);
}
function adminGet(path: string) {
  return app.request(path, { headers: master });
}
function adminDelete(path: string) {
  return app.request(path, { method: "DELETE", headers: master });
}

function formReq(
  path: string,
  params: Record<string, string>,
  headers: Record<string, string> = {},
) {
  return app.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: new URLSearchParams(params).toString(),
  });
}

function sessionTokenFrom(res: Response, name = "relay_user_session"): string {
  const raw = res.headers.get("set-cookie") || "";
  const match = new RegExp(`(?:^|,\\s*)${name}=([^;]+)`).exec(raw);
  return match ? match[1]! : "";
}

function cookieHeader(token: string, name = "relay_user_session") {
  return { cookie: `${name}=${token}` };
}

function b64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function makePkce(): Promise<{ verifier: string; challenge: string }> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const verifier = b64url(bytes);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  return { verifier, challenge: b64url(digest) };
}

async function getRoles(): Promise<any[]> {
  const res = await adminGet("/admin/roles");
  return ((await res.json()) as any).roles;
}

async function createAdminUser(
  email: string,
  password = "password123",
): Promise<{ user: any; cookie: Record<string, string> }> {
  const roles = await getRoles();
  const adminRole = roles.find((r) => r.slug === "admin");
  const res = await adminPost("/admin/users", {
    email,
    password,
    role_id: adminRole.id,
    display_name: "Admin User",
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as any;
  const login = await jsonReq("/login", "POST", { email, password });
  expect(login.status).toBe(200);
  const token = sessionTokenFrom(login);
  expect(token).toBeTruthy();
  return { user: body.user, cookie: cookieHeader(token) };
}

async function setPolicy(policy: Record<string, unknown>) {
  const res = await adminPost("/admin/registration-policy", policy);
  expect(res.status).toBe(200);
  return ((await res.json()) as any).policy;
}

async function createClient(
  input: Record<string, unknown>,
): Promise<{ client: any; client_secret?: string }> {
  const res = await adminPost("/admin/oidc-clients", input);
  expect(res.status).toBe(201);
  return (await res.json()) as any;
}

/* -------------------------------------------------------------------------- */
/* Discovery / JWKS                                                           */
/* -------------------------------------------------------------------------- */

describe("OIDC discovery and JWKS", () => {
  test("discovery document advertises the expected endpoints", async () => {
    const res = await app.request("/.well-known/openid-configuration");
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.issuer).toBe("http://localhost");
    expect(body.authorization_endpoint).toBe("http://localhost/oauth/authorize");
    expect(body.token_endpoint).toBe("http://localhost/oauth/token");
    expect(body.userinfo_endpoint).toBe("http://localhost/oauth/userinfo");
    expect(body.jwks_uri).toBe("http://localhost/oauth/jwks");
    expect(body.revocation_endpoint).toBe("http://localhost/oauth/revoke");
    expect(body.response_types_supported).toEqual(["code"]);
    expect(body.subject_types_supported).toEqual(["public"]);
    expect(body.id_token_signing_alg_values_supported).toEqual(["ES256"]);
    expect(body.scopes_supported).toContain("openid");
    expect(body.scopes_supported).toContain("offline_access");
    expect(body.token_endpoint_auth_methods_supported).toEqual([
      "client_secret_basic",
      "client_secret_post",
      "none",
    ]);
    expect(body.grant_types_supported).toEqual([
      "authorization_code",
      "refresh_token",
    ]);
    expect(body.code_challenge_methods_supported).toEqual(["S256"]);
    expect(body.request_parameter_supported).toBe(false);
    expect(body.claims_supported).toContain("groups");
  });

  test("jwks exposes public ES256 keys only", async () => {
    const res = await app.request("/oauth/jwks");
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(Array.isArray(body.keys)).toBe(true);
    expect(body.keys.length).toBeGreaterThan(0);
    const key = body.keys[0];
    expect(key.kty).toBe("EC");
    expect(key.crv).toBe("P-256");
    expect(key.alg).toBe("ES256");
    expect(key.use).toBe("sig");
    expect(typeof key.kid).toBe("string");
    expect(key.kid.length).toBe(16);
    expect(key.d).toBeUndefined();
    expect(typeof key.x).toBe("string");
    expect(typeof key.y).toBe("string");

    const alias = await app.request("/.well-known/jwks.json");
    expect(alias.status).toBe(200);
    const aliasBody = (await alias.json()) as any;
    expect(aliasBody.keys[0].kid).toBe(key.kid);
  });

  test("provider disabled hides discovery/jwks and rejects authorize/token", async () => {
    const disable = await adminPost("/admin/oidc-provider/config", {
      enabled: false,
    });
    expect(disable.status).toBe(200);
    expect(((await disable.json()) as any).config.enabled).toBe(false);

    expect((await app.request("/.well-known/openid-configuration")).status).toBe(
      404,
    );
    expect((await app.request("/oauth/jwks")).status).toBe(404);
    expect(
      (
        await app.request(
          "/oauth/authorize?response_type=code&client_id=x&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcb",
        )
      ).status,
    ).toBe(404);

    const token = await formReq("/oauth/token", {
      grant_type: "authorization_code",
      code: "anything",
      redirect_uri: "https://app.example.com/cb",
      client_id: "anything",
      code_verifier: "anything",
    });
    expect(token.status).toBe(400);
    expect(((await token.json()) as any).error).toBe("invalid_request");
  });
});

/* -------------------------------------------------------------------------- */
/* Admin CRUD                                                                 */
/* -------------------------------------------------------------------------- */

describe("Admin roles, groups and users", () => {
  test("roles: seeded, create/update, slug immutability, delete protections", async () => {
    const roles = await getRoles();
    const adminRole = roles.find((r) => r.slug === "admin");
    const memberRole = roles.find((r) => r.slug === "member");
    expect(adminRole).toBeDefined();
    expect(adminRole.admin).toBe(true);
    expect(adminRole.permissions).toEqual(["*"]);
    expect(memberRole).toBeDefined();
    expect(memberRole.admin).toBe(false);

    const created = await adminPost("/admin/roles", {
      slug: "ops",
      name: "Ops",
      description: "Operators",
      permissions: ["read", "deploy"],
    });
    expect(created.status).toBe(201);
    const role = ((await created.json()) as any).role;
    expect(role.slug).toBe("ops");
    expect(role.permissions).toEqual(["read", "deploy"]);

    const dup = await adminPost("/admin/roles", { slug: "ops", name: "Ops 2" });
    expect(dup.status).toBe(409);

    const badSlug = await adminPost("/admin/roles", {
      slug: "Bad Slug!",
      name: "Bad",
    });
    expect(badSlug.status).toBe(400);

    const slugPatch = await adminPatch(`/admin/roles/${role.id}`, {
      slug: "ops2",
    });
    expect(slugPatch.status).toBe(400);

    const renamed = await adminPatch(`/admin/roles/${role.id}`, {
      name: "Operations",
      description: "Updated",
    });
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as any).role.name).toBe("Operations");

    // System roles cannot be deleted or demoted.
    expect((await adminDelete(`/admin/roles/${adminRole.id}`)).status).toBe(409);
    expect((await adminDelete(`/admin/roles/${memberRole.id}`)).status).toBe(409);
    const demoteAdmin = await adminPatch(`/admin/roles/${adminRole.id}`, {
      admin: false,
    });
    expect(demoteAdmin.status).toBe(409);

    // Member role can be edited except slug.
    const memberEdit = await adminPatch(`/admin/roles/${memberRole.id}`, {
      description: "Regular member",
    });
    expect(memberEdit.status).toBe(200);

    // Role in use cannot be deleted.
    const userRes = await adminPost("/admin/users", {
      email: "roleuser@example.com",
      password: "password123",
      role_id: role.id,
    });
    expect(userRes.status).toBe(201);
    expect((await adminDelete(`/admin/roles/${role.id}`)).status).toBe(409);

    const emptyRole = await adminPost("/admin/roles", {
      slug: "temp",
      name: "Temp",
    });
    const emptyId = ((await emptyRole.json()) as any).role.id;
    expect((await adminDelete(`/admin/roles/${emptyId}`)).status).toBe(200);
  });

  test("groups: create, duplicate, membership, delete", async () => {
    const created = await adminPost("/admin/groups", {
      name: "engineering",
      description: "Engineers",
    });
    expect(created.status).toBe(201);
    const group = ((await created.json()) as any).group;
    expect(group.name).toBe("engineering");

    expect(
      (await adminPost("/admin/groups", { name: "engineering" })).status,
    ).toBe(409);
    expect((await adminPost("/admin/groups", { name: "" })).status).toBe(400);

    const user = await adminPost("/admin/users", {
      email: "member@example.com",
      password: "password123",
    });
    const userId = ((await user.json()) as any).user.id;

    const patched = await adminPatch(`/admin/groups/${group.id}`, {
      member_ids: [userId],
      description: "Core engineers",
    });
    expect(patched.status).toBe(200);
    const updated = ((await patched.json()) as any).group;
    expect(updated.member_count).toBe(1);
    expect(updated.member_ids).toEqual([userId]);

    const list = await adminGet("/admin/groups");
    const groups = ((await list.json()) as any).groups;
    expect(groups[0].member_count).toBe(1);

    const badMembers = await adminPatch(`/admin/groups/${group.id}`, {
      member_ids: ["does-not-exist"],
    });
    expect(badMembers.status).toBe(400);

    expect((await adminDelete(`/admin/groups/${group.id}`)).status).toBe(200);
    const users = await adminGet("/admin/users");
    const userView = ((await users.json()) as any).users.find(
      (u: any) => u.id === userId,
    );
    expect(userView.groups).toEqual([]);
  });

  test("users: create/patch/delete, duplicate email, last-admin protection", async () => {
    const roles = await getRoles();
    const adminRole = roles.find((r) => r.slug === "admin");
    const memberRole = roles.find((r) => r.slug === "member");
    const groupRes = await adminPost("/admin/groups", { name: "team" });
    const groupId = ((await groupRes.json()) as any).group.id;

    const created = await adminPost("/admin/users", {
      email: "Alice@Example.COM",
      password: "password123",
      username: "alice",
      display_name: "Alice",
      role_id: adminRole.id,
      group_ids: [groupId],
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as any;
    expect(body.user.email).toBe("alice@example.com");
    expect(body.user.role_slug).toBe("admin");
    expect(body.user.admin).toBe(true);
    expect(body.user.groups).toEqual(["team"]);
    expect(body.user.password_hash).toBeUndefined();
    const aliceId = body.user.id;

    const dupEmail = await adminPost("/admin/users", {
      email: "alice@example.com",
      password: "password123",
    });
    expect(dupEmail.status).toBe(409);

    expect(
      (
        await adminPost("/admin/users", {
          email: "not-an-email",
          password: "password123",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await adminPost("/admin/users", {
          email: "short@example.com",
          password: "short",
        })
      ).status,
    ).toBe(400);

    const list = await adminGet("/admin/users");
    expect(((await list.json()) as any).users.length).toBe(1);

    const fetched = await adminGet(`/admin/users/${aliceId}`);
    expect(fetched.status).toBe(200);

    // Alice is the only active admin: cannot demote, disable, or delete her.
    expect(
      (await adminPatch(`/admin/users/${aliceId}`, { role_id: memberRole.id }))
        .status,
    ).toBe(409);
    expect(
      (await adminPatch(`/admin/users/${aliceId}`, { status: "disabled" }))
        .status,
    ).toBe(409);
    expect((await adminDelete(`/admin/users/${aliceId}`)).status).toBe(409);

    // Add a second admin, then Alice can be demoted.
    const second = await adminPost("/admin/users", {
      email: "bob@example.com",
      password: "password123",
      role_id: adminRole.id,
    });
    const bobId = ((await second.json()) as any).user.id;

    const demoted = await adminPatch(`/admin/users/${aliceId}`, {
      role_id: memberRole.id,
      display_name: "Alice Updated",
      status: "active",
    });
    expect(demoted.status).toBe(200);
    const demotedUser = ((await demoted.json()) as any).user;
    expect(demotedUser.role_slug).toBe("member");
    expect(demotedUser.display_name).toBe("Alice Updated");

    // Bob is now the last active admin.
    expect(
      (await adminPatch(`/admin/users/${bobId}`, { status: "disabled" })).status,
    ).toBe(409);

    // Patch groups + password.
    const patched = await adminPatch(`/admin/users/${aliceId}`, {
      group_ids: [groupId],
      password: "newpassword456",
      username: "alice2",
    });
    expect(patched.status).toBe(200);
    const patchedUser = ((await patched.json()) as any).user;
    expect(patchedUser.group_ids).toEqual([groupId]);
    expect(patchedUser.username).toBe("alice2");

    const login = await jsonReq("/login", "POST", {
      email: "alice@example.com",
      password: "newpassword456",
    });
    expect(login.status).toBe(200);

    const del = await adminDelete(`/admin/users/${aliceId}`);
    expect(del.status).toBe(200);
    expect((await adminGet(`/admin/users/${aliceId}`)).status).toBe(404);

    // Duplicate email patch.
    await adminPost("/admin/users", {
      email: "carol@example.com",
      password: "password123",
    });
    const conflict = await adminPatch(`/admin/users/${bobId}`, {
      email: "carol@example.com",
    });
    expect(conflict.status).toBe(409);
  });

  test("provider config and registration policy validation", async () => {
    const cfgRes = await adminGet("/admin/oidc-provider/config");
    expect(cfgRes.status).toBe(200);
    const cfg = ((await cfgRes.json()) as any).config;
    expect(cfg.enabled).toBe(true);
    expect(cfg.issuer).toBeNull();
    expect(cfg.id_token_ttl_sec).toBe(3600);
    expect(cfg.access_token_ttl_sec).toBe(3600);
    expect(cfg.refresh_token_ttl_sec).toBe(2592000);
    expect(cfg.refresh_family_lifetime_sec).toBe(2592000);
    expect(cfg.auth_code_ttl_sec).toBe(600);
    expect(cfg.session_ttl_sec).toBe(28800);

    expect(
      (await adminPost("/admin/oidc-provider/config", { id_token_ttl_sec: 0 }))
        .status,
    ).toBe(400);
    expect(
      (await adminPost("/admin/oidc-provider/config", { issuer: "ftp://x" }))
        .status,
    ).toBe(400);
    const saved = await adminPost("/admin/oidc-provider/config", {
      issuer: "https://id.example.com/",
      access_token_ttl_sec: 120,
    });
    expect(saved.status).toBe(200);
    const nextCfg = ((await saved.json()) as any).config;
    expect(nextCfg.issuer).toBe("https://id.example.com");
    expect(nextCfg.access_token_ttl_sec).toBe(120);
    expect(nextCfg.id_token_ttl_sec).toBe(3600);

    const policyRes = await adminGet("/admin/registration-policy");
    const policy = ((await policyRes.json()) as any).policy;
    expect(policy.mode).toBe("invite_only");
    expect(policy.allowed_email_domains).toEqual([]);
    expect(policy.default_role_id).toBeNull();
    expect(policy.allow_public_waitlist).toBe(true);
    expect(policy.auto_approve_waitlist).toBe(false);

    expect(
      (await adminPost("/admin/registration-policy", { mode: "bogus" })).status,
    ).toBe(400);
    expect(
      (
        await adminPost("/admin/registration-policy", {
          allowed_email_domains: ["bad@domain.com"],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await adminPost("/admin/registration-policy", {
          default_role_id: "nope",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await adminPost("/admin/registration-policy", {
          default_group_ids: ["nope"],
        })
      ).status,
    ).toBe(400);

    const group = await adminPost("/admin/groups", { name: "defaulters" });
    const groupId = ((await group.json()) as any).group.id;
    const roles = await getRoles();
    const memberRole = roles.find((r) => r.slug === "member");
    const updatedPolicy = await adminPost("/admin/registration-policy", {
      mode: "open",
      allowed_email_domains: ["Example.COM"],
      blocked_email_domains: ["blocked.org"],
      default_role_id: memberRole.id,
      default_group_ids: [groupId],
    });
    expect(updatedPolicy.status).toBe(200);
    const p = ((await updatedPolicy.json()) as any).policy;
    expect(p.mode).toBe("open");
    expect(p.allowed_email_domains).toEqual(["example.com"]);
    expect(p.blocked_email_domains).toEqual(["blocked.org"]);
    expect(p.default_role_id).toBe(memberRole.id);
    expect(p.default_group_ids).toEqual([groupId]);
  });

  test("issuer normalization rejects insecure, path-bearing, query and fragment issuers", async () => {
    // HTTPS origins are accepted; a trailing slash is stripped.
    const okHttps = await adminPost("/admin/oidc-provider/config", {
      issuer: "https://id.example.com/",
    });
    expect(okHttps.status).toBe(200);
    expect(((await okHttps.json()) as any).config.issuer).toBe(
      "https://id.example.com",
    );

    // HTTP is allowed only for loopback hosts.
    for (const loopback of [
      "http://localhost:3000",
      "http://127.0.0.1:8080",
      "http://[::1]:8080",
    ]) {
      const res = await adminPost("/admin/oidc-provider/config", {
        issuer: loopback,
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).config.issuer).toBe(
        new URL(loopback).origin,
      );
    }

    for (const bad of [
      "http://id.example.com",
      "https://id.example.com/oauth",
      "https://id.example.com?x=1",
      "https://id.example.com#frag",
      "https://user:pass@id.example.com",
      "ftp://id.example.com",
    ]) {
      const res = await adminPost("/admin/oidc-provider/config", {
        issuer: bad,
      });
      expect(res.status).toBe(400);
    }
  });

  test("invites: create returns token once, list hides hash, revoke works", async () => {
    const roles = await getRoles();
    const memberRole = roles.find((r) => r.slug === "member");
    const created = await adminPost("/admin/invites", {
      email: "Invitee@Example.com",
      role_id: memberRole.id,
      expires_in_days: 3,
      max_uses: 2,
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as any;
    expect(body.token.startsWith("relay-invite-")).toBe(true);
    expect(body.accept_url).toContain("/register?invite=");
    expect(body.invite.email).toBe("invitee@example.com");
    expect(body.invite.max_uses).toBe(2);
    expect(body.invite.used_count).toBe(0);
    expect(body.invite.status).toBe("active");
    expect(body.invite.token_hash).toBeUndefined();

    const list = await adminGet("/admin/invites");
    const invites = ((await list.json()) as any).invites;
    expect(invites.length).toBe(1);
    expect(invites[0].token).toBeUndefined();
    expect(invites[0].token_hash).toBeUndefined();

    expect(
      (
        await adminPost("/admin/invites", {
          expires_in_days: 0,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await adminPost("/admin/invites", {
          expires_in_days: 366,
        })
      ).status,
    ).toBe(400);
    expect((await adminPost("/admin/invites", { max_uses: 101 })).status).toBe(
      400,
    );
    expect(
      (await adminPost("/admin/invites", { group_ids: ["missing"] })).status,
    ).toBe(400);

    const revoked = await adminDelete(`/admin/invites/${body.invite.id}`);
    expect(revoked.status).toBe(200);
    expect(((await revoked.json()) as any).invite.status).toBe("revoked");
  });

  test("waitlist admin decisions: approve issues invite, reject is final", async () => {
    const wl1 = await jsonReq("/waitlist", "POST", { email: "one@example.com" });
    expect(wl1.status).toBe(202);
    const wl2 = await jsonReq("/waitlist", "POST", {
      email: "two@example.com",
      name: "Two",
    });
    expect(wl2.status).toBe(202);

    const list = await adminGet("/admin/waitlist?status=pending");
    const entries = ((await list.json()) as any).entries;
    expect(entries.length).toBe(2);
    const entryOne = entries.find((e: any) => e.email === "one@example.com");
    const entryTwo = entries.find((e: any) => e.email === "two@example.com");

    const rejected = await adminPatch(`/admin/waitlist/${entryOne.id}`, {
      decision: "reject",
    });
    expect(rejected.status).toBe(200);
    expect(((await rejected.json()) as any).entry.status).toBe("rejected");
    expect(
      (
        await adminPatch(`/admin/waitlist/${entryOne.id}`, {
          decision: "approve",
        })
      ).status,
    ).toBe(409);

    const approved = await adminPatch(`/admin/waitlist/${entryTwo.id}`, {
      decision: "approve",
    });
    expect(approved.status).toBe(200);
    const body = (await approved.json()) as any;
    expect(body.entry.status).toBe("approved");
    expect(body.token.startsWith("relay-invite-")).toBe(true);
    expect(body.accept_url).toContain("/register?invite=");
    expect(body.entry.invite_id).toBeTruthy();
    expect(
      (
        await adminPatch(`/admin/waitlist/${entryTwo.id}`, {
          decision: "reject",
        })
      ).status,
    ).toBe(409);

    const badStatus = await adminGet("/admin/waitlist?status=bogus");
    expect(badStatus.status).toBe(400);
  });

  test("OIDC clients: public/confidential, secret once, patch, rotate, delete", async () => {
    const confidential = await createClient({
      name: "Confidential App",
      client_id: "conf-app",
      redirect_uris: ["https://app.example.com/callback"],
      post_logout_redirect_uris: ["https://app.example.com/"],
    });
    expect(confidential.client_secret).toBeTruthy();
    expect(confidential.client.client_id).toBe("conf-app");
    expect(confidential.client.confidential).toBe(true);
    expect(confidential.client.has_secret).toBe(true);
    expect(confidential.client.redirect_uris).toEqual([
      "https://app.example.com/callback",
    ]);
    expect(confidential.client.scopes).toContain("openid");

    const pub = await createClient({
      name: "Public SPA",
      client_id: "spa-app",
      confidential: false,
      redirect_uris: ["http://localhost:3000/callback"],
      scopes: ["openid", "profile", "offline_access"],
    });
    expect(pub.client_secret).toBeUndefined();
    expect(pub.client.confidential).toBe(false);
    expect(pub.client.has_secret).toBe(false);
    expect(pub.client.scopes).toEqual(["openid", "profile", "offline_access"]);

    expect(
      (
        await adminPost("/admin/oidc-clients", {
          name: "Bad",
          redirect_uris: ["ftp://example.com/cb"],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await adminPost("/admin/oidc-clients", {
          name: "Bad",
          redirect_uris: ["https://example.com/cb#frag"],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await adminPost("/admin/oidc-clients", {
          name: "Dup",
          client_id: "conf-app",
          redirect_uris: ["https://example.com/cb"],
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await adminPost("/admin/oidc-clients", {
          name: "BadScope",
          redirect_uris: ["https://example.com/cb"],
          scopes: ["openid", "admin"],
        })
      ).status,
    ).toBe(400);

    const list = await adminGet("/admin/oidc-clients");
    const clients = ((await list.json()) as any).clients;
    expect(clients.length).toBe(2);
    for (const client of clients) {
      expect(client.client_secret_hash).toBeUndefined();
    }

    const patched = await adminPatch(
      `/admin/oidc-clients/${confidential.client.id}`,
      {
        name: "Renamed App",
        redirect_uris: [
          "https://app.example.com/callback",
          "https://app.example.com/alt",
        ],
        enabled: false,
      },
    );
    expect(patched.status).toBe(200);
    const patchedClient = ((await patched.json()) as any).client;
    expect(patchedClient.name).toBe("Renamed App");
    expect(patchedClient.enabled).toBe(false);
    expect(patchedClient.redirect_uris.length).toBe(2);

    const confImmutable = await adminPatch(
      `/admin/oidc-clients/${pub.client.id}`,
      { confidential: true },
    );
    expect(confImmutable.status).toBe(400);

    const rotated = await adminPost(
      `/admin/oidc-clients/${pub.client.id}/rotate-secret`,
      {},
    );
    expect(rotated.status).toBe(200);
    const rotatedBody = (await rotated.json()) as any;
    expect(rotatedBody.client_secret).toBeTruthy();
    expect(rotatedBody.client.confidential).toBe(true);
    expect(rotatedBody.client.has_secret).toBe(true);

    expect(
      (await adminDelete(`/admin/oidc-clients/${confidential.client.id}`))
        .status,
    ).toBe(200);
  });
});

/* -------------------------------------------------------------------------- */
/* Registration policies                                                      */
/* -------------------------------------------------------------------------- */

describe("First-run setup", () => {
  test("first registration becomes the administrator without invite, waitlist, or email verification", async () => {
    await setPolicy({
      mode: "closed",
      allowed_email_domains: ["only.example"],
      blocked_email_domains: ["example.com"],
      allow_public_waitlist: true,
    });

    const loginPage = await app.request("/login?return_to=%2F");
    expect(loginPage.status).toBe(200);
    expect(await loginPage.text()).toContain("Create the first administrator");

    const registerPage = await app.request("/register");
    expect(registerPage.status).toBe(200);
    const registerHtml = await registerPage.text();
    expect(registerHtml).toContain("Set up Relay");
    expect(registerHtml).toContain("The first account becomes the administrator");
    expect(registerHtml).not.toContain('id="waitlist"');

    const res = await jsonReq("/register", "POST", {
      email: "admin@example.com",
      password: "password123",
      display_name: "First Admin",
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as any;
    expect(body.user.role_slug).toBe("admin");
    expect(body.user.admin).toBe(true);
    expect(body.user.email).toBe("admin@example.com");
    expect(sessionTokenFrom(res)).toBeTruthy();

    // The local administrator can administer the instance immediately.
    const users = await app.request("/admin/users", {
      headers: cookieHeader(sessionTokenFrom(res)),
    });
    expect(users.status).toBe(200);

    // First-run bypass only applies while no account exists. The configured
    // closed/domain-restricted policy applies to the next registration.
    const second = await jsonReq("/register", "POST", {
      email: "second@example.com",
      password: "password123",
    });
    expect(second.status).toBe(403);
    expect(((await second.json()) as any).error.code).toBe("registration_closed");
  });
});

describe("Registration policy behavior", () => {
  async function seedExistingUser(): Promise<void> {
    const roles = await getRoles();
    const memberRole = roles.find((role) => role.slug === "member");
    const res = await adminPost("/admin/users", {
      email: "existing@example.com",
      password: "password123",
      role_id: memberRole.id,
    });
    expect(res.status).toBe(201);
  }

  beforeEach(async () => {
    await seedExistingUser();
  });

  test("open mode creates an active user, auto-logs in, rejects duplicates", async () => {
    await setPolicy({ mode: "open" });
    const res = await jsonReq("/register", "POST", {
      email: "Open@Example.com",
      password: "password123",
      display_name: "Open User",
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.status).toBe("active");
    expect(body.user.email).toBe("open@example.com");
    expect(body.user.role_slug).toBe("member");
    expect(body.user.password_hash).toBeUndefined();
    expect(sessionTokenFrom(res)).toBeTruthy();

    const dup = await jsonReq("/register", "POST", {
      email: "open@example.com",
      password: "password123",
    });
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as any).error.code).toBe("email_taken");

    expect(
      (
        await jsonReq("/register", "POST", {
          email: "bad",
          password: "password123",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await jsonReq("/register", "POST", {
          email: "x@example.com",
          password: "short",
        })
      ).status,
    ).toBe(400);
  });

  test("invite_only blocks without invite; invite works once and consumes", async () => {
    const blocked = await jsonReq("/register", "POST", {
      email: "nobody@example.com",
      password: "password123",
    });
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as any).error.code).toBe("invite_required");

    const roles = await getRoles();
    const memberRole = roles.find((r) => r.slug === "member");
    const inviteRes = await adminPost("/admin/invites", {
      email: "invited@example.com",
      role_id: memberRole.id,
    });
    const invite = (await inviteRes.json()) as any;

    const mismatch = await jsonReq("/register", "POST", {
      email: "other@example.com",
      password: "password123",
      invite_token: invite.token,
    });
    expect(mismatch.status).toBe(403);
    expect(((await mismatch.json()) as any).error.code).toBe("invite_invalid");

    const ok = await jsonReq("/register", "POST", {
      email: "invited@example.com",
      password: "password123",
      invite_token: invite.token,
    });
    expect(ok.status).toBe(201);
    const okBody = (await ok.json()) as any;
    expect(okBody.status).toBe("active");

    const invites = (
      (await (await adminGet("/admin/invites")).json()) as any
    ).invites;
    expect(invites[0].used_count).toBe(1);
    expect(invites[0].status).toBe("exhausted");

    const reuse = await jsonReq("/register", "POST", {
      email: "invited@example.com",
      password: "password123",
      invite_token: invite.token,
    });
    expect(reuse.status).toBe(403);
  });

  test("closed mode blocks registration", async () => {
    await setPolicy({ mode: "closed" });
    const res = await jsonReq("/register", "POST", {
      email: "closed@example.com",
      password: "password123",
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).error.code).toBe("registration_closed");
  });

  test("domain allow/block rules; invites bypass them", async () => {
    await setPolicy({
      mode: "open",
      allowed_email_domains: ["example.com"],
      blocked_email_domains: ["blocked.example.com"],
    });

    const notAllowed = await jsonReq("/register", "POST", {
      email: "a@other.org",
      password: "password123",
    });
    expect(notAllowed.status).toBe(403);
    const notAllowedBody = (await notAllowed.json()) as any;
    expect(notAllowedBody.error.code).toBe("domain_not_allowed");
    expect(notAllowedBody.waitlist_available).toBe(true);

    const blocked = await jsonReq("/register", "POST", {
      email: "b@blocked.example.com",
      password: "password123",
    });
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as any).error.code).toBe("domain_blocked");

    const allowed = await jsonReq("/register", "POST", {
      email: "c@example.com",
      password: "password123",
    });
    expect(allowed.status).toBe(201);

    // Invite bypasses both allowlist and blocklist.
    const inviteRes = await adminPost("/admin/invites", {
      email: "d@blocked.example.com",
    });
    const invite = (await inviteRes.json()) as any;
    const viaInvite = await jsonReq("/register", "POST", {
      email: "d@blocked.example.com",
      password: "password123",
      invite_token: invite.token,
    });
    expect(viaInvite.status).toBe(201);
  });

  test("waitlist mode queues pending entries and approve flow completes signup", async () => {
    await setPolicy({
      mode: "waitlist",
      allow_public_waitlist: true,
      auto_approve_waitlist: false,
    });

    const first = await jsonReq("/register", "POST", {
      email: "wait@example.com",
      password: "password123",
      display_name: "Waiting",
    });
    expect(first.status).toBe(202);
    expect(((await first.json()) as any).status).toBe("pending");

    const second = await jsonReq("/register", "POST", {
      email: "wait@example.com",
      password: "password123",
    });
    expect(second.status).toBe(202);

    // No user created yet.
    const usersBefore = ((await (await adminGet("/admin/users")).json()) as any)
      .users;
    expect(usersBefore.length).toBe(1);
    expect(usersBefore.some((u: any) => u.email === "wait@example.com")).toBe(false);

    const entries = (
      (await (await adminGet("/admin/waitlist?status=pending")).json()) as any
    ).entries;
    expect(entries.length).toBe(1);
    const entry = entries[0];

    // Configure a default group so approved users inherit it.
    const groupRes = await adminPost("/admin/groups", { name: "approved" });
    const groupId = ((await groupRes.json()) as any).group.id;
    await setPolicy({
      mode: "waitlist",
      default_group_ids: [groupId],
    });

    const approved = await adminPatch(`/admin/waitlist/${entry.id}`, {
      decision: "approve",
    });
    expect(approved.status).toBe(200);
    const approvedBody = (await approved.json()) as any;

    const finish = await jsonReq("/register", "POST", {
      email: "wait@example.com",
      password: "password123",
      invite_token: approvedBody.token,
      display_name: "Waiting",
    });
    expect(finish.status).toBe(201);
    const finishBody = (await finish.json()) as any;
    expect(finishBody.user.groups).toEqual(["approved"]);
    expect(finishBody.user.role_slug).toBe("member");
  });

  test("auto_approve_waitlist issues an invite inline", async () => {
    await setPolicy({
      mode: "waitlist",
      auto_approve_waitlist: true,
    });
    const res = await jsonReq("/register", "POST", {
      email: "auto@example.com",
      password: "password123",
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as any;
    expect(body.status).toBe("approved");
    expect(body.invite_token.startsWith("relay-invite-")).toBe(true);
    expect(body.accept_url).toContain("/register?invite=");

    const entry = (
      (await (await adminGet("/admin/waitlist")).json()) as any
    ).entries[0];
    expect(entry.status).toBe("approved");
    expect(entry.invite_id).toBeTruthy();

    // Idempotent second submit does not issue a second invite/token.
    const again = await jsonReq("/register", "POST", {
      email: "auto@example.com",
      password: "password123",
    });
    expect(again.status).toBe(202);
  });

  test("public waitlist endpoint is idempotent and rate limited", async () => {
    const first = await jsonReq("/waitlist", "POST", {
      email: "wl@example.com",
      name: "WL",
      reason: "Testing",
    });
    expect(first.status).toBe(202);
    const second = await jsonReq("/waitlist", "POST", {
      email: "wl@example.com",
    });
    expect(second.status).toBe(202);

    const entries = (
      (await (await adminGet("/admin/waitlist")).json()) as any
    ).entries;
    expect(entries.length).toBe(1);

    // Rate limit per IP.
    process.env.TRUST_PROXY = "1";
    limits.resetRateLimits();
    const ip = "203.0.113.201";
    for (let i = 0; i < 30; i++) {
      const res = await app.request("/waitlist", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": ip,
        },
        body: JSON.stringify({ email: `wl${i}@example.com` }),
      });
      expect(res.status).toBe(202);
    }
    const limited = await app.request("/waitlist", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": ip,
      },
      body: JSON.stringify({ email: "over@example.com" }),
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);

    const disabled = await adminPost("/admin/registration-policy", {
      allow_public_waitlist: false,
    });
    expect(disabled.status).toBe(200);
    const blocked = await jsonReq("/waitlist", "POST", {
      email: "nope@example.com",
    });
    expect(blocked.status).toBe(403);
  });

  test("waitlist enforces blocked domains and gates auto-approve on allowed domains", async () => {
    await setPolicy({
      mode: "waitlist",
      allow_public_waitlist: true,
      auto_approve_waitlist: true,
      allowed_email_domains: ["allowed.example"],
      blocked_email_domains: ["blocked.example"],
    });

    const blocked = await jsonReq("/waitlist", "POST", {
      email: "someone@blocked.example",
    });
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as any).error.code).toBe("domain_blocked");

    // HTML form requests get the same rejection.
    const blockedHtml = await formReq("/waitlist", {
      email: "other@blocked.example",
    });
    expect(blockedHtml.status).toBe(403);

    const allowed = await jsonReq("/waitlist", "POST", {
      email: "user@allowed.example",
    });
    expect(allowed.status).toBe(201);
    const allowedBody = (await allowed.json()) as any;
    expect(allowedBody.status).toBe("approved");
    expect(allowedBody.invite_token.startsWith("relay-invite-")).toBe(true);

    // Domain not in the allowlist stays pending even with auto-approve on.
    const pending = await jsonReq("/waitlist", "POST", {
      email: "user@other.example",
    });
    expect(pending.status).toBe(202);
    expect(((await pending.json()) as any).status).toBe("pending");
    const entry = dbm.getWaitlistRowByEmail("user@other.example");
    expect(entry?.status).toBe("pending");
    expect(entry?.invite_id).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Login / sessions / admin access                                            */
/* -------------------------------------------------------------------------- */

describe("Local login, sessions and admin authorization", () => {
  test("login failure/success, account page, logout clears session", async () => {
    await adminPost("/admin/users", {
      email: "login@example.com",
      password: "password123",
      display_name: "Login User",
    });

    const wrong = await jsonReq("/login", "POST", {
      email: "login@example.com",
      password: "wrong-password",
    });
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as any).error.code).toBe("invalid_credentials");

    const unknown = await jsonReq("/login", "POST", {
      email: "ghost@example.com",
      password: "password123",
    });
    expect(unknown.status).toBe(401);

    const ok = await jsonReq("/login", "POST", {
      email: "login@example.com",
      password: "password123",
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.user.email).toBe("login@example.com");
    expect(body.user.password_hash).toBeUndefined();
    const rawCookie = ok.headers.get("set-cookie") || "";
    expect(rawCookie).toContain("relay_user_session=");
    expect(rawCookie.toLowerCase()).toContain("httponly");
    expect(rawCookie.toLowerCase()).toContain("samesite=lax");
    const token = sessionTokenFrom(ok);
    expect(token).toBeTruthy();

    const accountJson = await app.request("/account", {
      headers: { ...cookieHeader(token), accept: "application/json" },
    });
    expect(accountJson.status).toBe(200);
    expect(((await accountJson.json()) as any).user.email).toBe(
      "login@example.com",
    );

    const accountHtml = await app.request("/account", {
      headers: cookieHeader(token),
    });
    expect(accountHtml.status).toBe(200);
    const html = await accountHtml.text();
    expect(html).toContain("login@example.com");
    expect(html).toContain("Sign out");

    // Account without cookie redirects to login.
    const noSession = await app.request("/account", { redirect: "manual" });
    expect(noSession.status).toBe(302);
    expect(noSession.headers.get("location")).toContain("/login");

    const logout = await app.request("/logout", {
      method: "POST",
      headers: { ...cookieHeader(token), accept: "application/json" },
    });
    expect(logout.status).toBe(200);
    const afterLogout = await app.request("/account", {
      headers: { ...cookieHeader(token), accept: "application/json" },
    });
    expect(afterLogout.status).toBe(401);
  });

  test("inactive users cannot sign in", async () => {
    const created = await adminPost("/admin/users", {
      email: "disabled@example.com",
      password: "password123",
      status: "disabled",
    });
    expect(created.status).toBe(201);
    const login = await jsonReq("/login", "POST", {
      email: "disabled@example.com",
      password: "password123",
    });
    expect(login.status).toBe(403);
    expect(((await login.json()) as any).error.code).toBe("account_disabled");
  });

  test("local admin role grants admin API access; member is forbidden", async () => {
    const { cookie: adminCookie } = await createAdminUser("localadmin@example.com");

    const adminAccess = await app.request("/admin/roles", {
      headers: adminCookie,
    });
    expect(adminAccess.status).toBe(200);

    const usersAccess = await app.request("/admin/users", {
      headers: adminCookie,
    });
    expect(usersAccess.status).toBe(200);

    // Member user.
    await adminPost("/admin/users", {
      email: "member1@example.com",
      password: "password123",
    });
    const memberLogin = await jsonReq("/login", "POST", {
      email: "member1@example.com",
      password: "password123",
    });
    expect(memberLogin.status).toBe(200);
    const memberCookie = cookieHeader(sessionTokenFrom(memberLogin));

    const forbidden = await app.request("/admin/roles", {
      headers: memberCookie,
    });
    expect(forbidden.status).toBe(401);

    const forbiddenUsers = await app.request("/admin/users", {
      headers: memberCookie,
    });
    expect(forbiddenUsers.status).toBe(401);

    // Master key still works.
    expect((await adminGet("/admin/roles")).status).toBe(200);
  });

  test("login honor local return_to and reject open redirects", async () => {
    await adminPost("/admin/users", {
      email: "redir@example.com",
      password: "password123",
    });
    const ok = await formReq("/login", {
      email: "redir@example.com",
      password: "password123",
      return_to: "/account?x=1",
    });
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toBe("/account?x=1");

    const evil = await formReq("/login", {
      email: "redir@example.com",
      password: "password123",
      return_to: "//evil.example.com",
    });
    expect(evil.status).toBe(302);
    expect(evil.headers.get("location")).toBe("/account");

    const backslash = await formReq("/login", {
      email: "redir@example.com",
      password: "password123",
      return_to: "/\\evil.example.com",
    });
    expect(backslash.status).toBe(302);
    expect(backslash.headers.get("location")).toBe("/account");

    const loginPage = await app.request("/login?return_to=%2Faccount");
    expect(loginPage.status).toBe(200);
    const html = await loginPage.text();
    expect(html).toContain('name="return_to"');
    expect(html).toContain("/account");
  });

  // 30 sequential Argon2id verifies can exceed Bun's default 5s on slower
  // machines, so allow extra time without changing the behavior under test.
  test("login rate limits per IP with 429", async () => {
    process.env.TRUST_PROXY = "1";
    limits.resetRateLimits();
    await adminPost("/admin/users", {
      email: "ratelimit@example.com",
      password: "password123",
    });
    const ip = "203.0.113.55";
    const attempt = (password: string) =>
      app.request("/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": ip,
        },
        body: JSON.stringify({ email: "ratelimit@example.com", password }),
      });
    for (let i = 0; i < 30; i++) {
      const res = await attempt("wrong");
      expect(res.status).toBe(401);
    }
    const limited = await attempt("password123");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  }, 30000);

  test("oversized passwords rejected early; unknown users return 401 after dummy verify", async () => {
    await adminPost("/admin/users", {
      email: "known@example.com",
      password: "password123",
    });

    const huge = "x".repeat(100_000);
    const started = Date.now();
    const oversizedUnknown = await jsonReq("/login", "POST", {
      email: "ghost@example.com",
      password: huge,
    });
    expect(oversizedUnknown.status).toBe(401);
    expect(((await oversizedUnknown.json()) as any).error.code).toBe(
      "invalid_credentials",
    );
    const oversizedKnown = await jsonReq("/login", "POST", {
      email: "known@example.com",
      password: huge,
    });
    expect(oversizedKnown.status).toBe(401);
    expect(Date.now() - started).toBeLessThan(2000);

    const unknown = await jsonReq("/login", "POST", {
      email: "nobody@example.com",
      password: "password123",
    });
    expect(unknown.status).toBe(401);
    expect(((await unknown.json()) as any).error.code).toBe("invalid_credentials");
  });
});

/* -------------------------------------------------------------------------- */
/* End-to-end OIDC flow                                                       */
/* -------------------------------------------------------------------------- */

describe("OIDC authorization code + PKCE + refresh flow", () => {
  const REDIRECT_URI = "https://app.example.com/callback?keep=1";

  async function authorizeAndConsent(
    cookie: Record<string, string>,
    params: {
      clientId: string;
      redirectUri?: string;
      scope?: string;
      state?: string;
      nonce?: string;
      challenge: string;
      decision?: "allow" | "deny";
    },
  ): Promise<{ requestId: string; decisionResponse: Response }> {
    const redirectUri = params.redirectUri ?? REDIRECT_URI;
    const authorizeUrl = new URL("http://localhost/oauth/authorize");
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", params.clientId);
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set(
      "scope",
      params.scope ?? "openid profile email groups offline_access",
    );
    if (params.state) authorizeUrl.searchParams.set("state", params.state);
    if (params.nonce) authorizeUrl.searchParams.set("nonce", params.nonce);
    authorizeUrl.searchParams.set("code_challenge", params.challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    const authRes = await app.request(authorizeUrl.pathname + authorizeUrl.search, {
      headers: cookie,
    });
    expect(authRes.status).toBe(200);
    const html = await authRes.text();
    const match = /name="request_id" value="([^"]+)"/.exec(html);
    expect(match).toBeTruthy();
    const requestId = match![1]!;
    expect(html).toContain("Authorize");
    expect(html).toContain(params.clientId);
    expect(html).toContain("openid");
    const decisionResponse = await formReq(
      "/oauth/authorize/decision",
      {
        request_id: requestId,
        decision: params.decision ?? "allow",
      },
      cookie,
    );
    return { requestId, decisionResponse };
  }

  async function setupUserAndClient() {
    const roles = await getRoles();
    const memberRole = roles.find((r) => r.slug === "member");
    const groupRes = await adminPost("/admin/groups", { name: "eng" });
    const groupId = ((await groupRes.json()) as any).group.id;
    const userRes = await adminPost("/admin/users", {
      email: "oidc-user@example.com",
      password: "password123",
      display_name: "OIDC User",
      username: "oidcuser",
      role_id: memberRole.id,
      group_ids: [groupId],
    });
    expect(userRes.status).toBe(201);
    const user = ((await userRes.json()) as any).user;
    const login = await jsonReq("/login", "POST", {
      email: "oidc-user@example.com",
      password: "password123",
    });
    expect(login.status).toBe(200);
    const cookie = cookieHeader(sessionTokenFrom(login));

    const client = await createClient({
      name: "Test App",
      client_id: "conf-app",
      redirect_uris: [REDIRECT_URI, "https://app.example.com/alt"],
      post_logout_redirect_uris: ["https://app.example.com/"],
    });
    return { user, cookie, client };
  }

  test("full flow: authorize, consent, token exchange, id_token, userinfo, refresh", async () => {
    const { user, cookie, client } = await setupUserAndClient();
    const { verifier, challenge } = await makePkce();

    const { decisionResponse } = await authorizeAndConsent(cookie, {
      clientId: "conf-app",
      challenge,
      state: "state-123",
      nonce: "nonce-abc",
    });
    expect(decisionResponse.status).toBe(302);
    const location = new URL(decisionResponse.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(
      "https://app.example.com/callback",
    );
    expect(location.searchParams.get("keep")).toBe("1");
    expect(location.searchParams.get("state")).toBe("state-123");
    const code = location.searchParams.get("code")!;
    expect(code.startsWith("code_")).toBe(true);

    // Exchange code (confidential client, form body).
    const tokenRes = await formReq("/oauth/token", {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: "conf-app",
      client_secret: client.client_secret!,
      code_verifier: verifier,
    });
    expect(tokenRes.status).toBe(200);
    expect(tokenRes.headers.get("cache-control")).toBe("no-store");
    const tokens = (await tokenRes.json()) as any;
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.id_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();
    expect(tokens.expires_in).toBe(3600);
    expect(tokens.scope).toContain("openid");

    // Verify ID token claims.
    const idPayload = await prov.verifyProviderJwt(
      tokens.id_token,
      "http://localhost",
    );
    expect(idPayload.iss).toBe("http://localhost");
    expect(idPayload.sub).toBe(user.id);
    expect(idPayload.aud).toBe("conf-app");
    expect(idPayload.nonce).toBe("nonce-abc");
    expect(idPayload.email).toBe("oidc-user@example.com");
    expect(idPayload.name).toBe("OIDC User");
    expect(idPayload.preferred_username).toBe("oidcuser");
    expect(idPayload.groups).toEqual(["eng"]);
    expect(idPayload.roles).toEqual(["member"]);
    expect(idPayload.token_use).toBe("id");
    expect(typeof idPayload.auth_time).toBe("number");

    const accessPayload = await prov.verifyProviderJwt(
      tokens.access_token,
      "http://localhost",
    );
    expect(accessPayload.token_use).toBe("access");
    expect(accessPayload.sub).toBe(user.id);

    // Reusing the authorization code fails.
    const replay = await formReq("/oauth/token", {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: "conf-app",
      client_secret: client.client_secret!,
      code_verifier: verifier,
    });
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as any).error).toBe("invalid_grant");

    // UserInfo via GET and POST.
    const userinfo = await app.request("/oauth/userinfo", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(userinfo.status).toBe(200);
    const info = (await userinfo.json()) as any;
    expect(info.sub).toBe(user.id);
    expect(info.email).toBe("oidc-user@example.com");
    expect(info.email_verified).toBe(false);
    expect(info.name).toBe("OIDC User");
    expect(info.preferred_username).toBe("oidcuser");
    expect(info.groups).toEqual(["eng"]);
    expect(info.roles).toEqual(["member"]);

    const userinfoPost = await formReq("/oauth/userinfo", {
      access_token: tokens.access_token,
    });
    expect(userinfoPost.status).toBe(200);

    // ID token is not accepted as an access token at userinfo.
    const idAsAccess = await app.request("/oauth/userinfo", {
      headers: { authorization: `Bearer ${tokens.id_token}` },
    });
    expect(idAsAccess.status).toBe(401);
    expect(idAsAccess.headers.get("www-authenticate")).toContain("Bearer");

    // Invalid bearer token is 401.
    const badUserinfo = await app.request("/oauth/userinfo", {
      headers: { authorization: "Bearer not-a-jwt" },
    });
    expect(badUserinfo.status).toBe(401);

    // Refresh token rotation.
    const refreshRes = await formReq("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: "conf-app",
      client_secret: client.client_secret!,
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as any;
    expect(refreshed.access_token).toBeTruthy();
    expect(refreshed.refresh_token).toBeTruthy();
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);
    expect(refreshed.id_token).toBeUndefined();
    const refreshedPayload = await prov.verifyProviderJwt(
      refreshed.access_token,
      "http://localhost",
    );
    expect(refreshedPayload.sub).toBe(user.id);

    // Reusing the old refresh token revokes the whole family.
    const reuse = await formReq("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: "conf-app",
      client_secret: client.client_secret!,
    });
    expect(reuse.status).toBe(400);
    expect(((await reuse.json()) as any).error).toBe("invalid_grant");
    const familyAfterReuse = await formReq("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: refreshed.refresh_token,
      client_id: "conf-app",
      client_secret: client.client_secret!,
    });
    expect(familyAfterReuse.status).toBe(400);
    expect(((await familyAfterReuse.json()) as any).error).toBe("invalid_grant");

    // UserInfo rejects an access token whose audience/client is disabled.
    const disabledClient = await adminPatch(
      `/admin/oidc-clients/${client.client.id}`,
      { enabled: false },
    );
    expect(disabledClient.status).toBe(200);
    const userinfoDisabledClient = await app.request("/oauth/userinfo", {
      headers: { authorization: `Bearer ${refreshed.access_token}` },
    });
    expect(userinfoDisabledClient.status).toBe(401);
  });

  test("confidential client basic auth and public client (no secret) both work", async () => {
    const { cookie, client } = await setupUserAndClient();
    const pkce = await makePkce();
    const { decisionResponse } = await authorizeAndConsent(cookie, {
      clientId: "conf-app",
      challenge: pkce.challenge,
      state: "s1",
    });
    const code = new URL(decisionResponse.headers.get("location")!).searchParams.get(
      "code",
    )!;

    // HTTP Basic auth (client_secret_basic).
    const basic = btoa(`conf-app:${client.client_secret}`);
    const tokenRes = await app.request("/oauth/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${basic}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: pkce.verifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as any;
    expect(tokens.access_token).toBeTruthy();

    // Public client without secret.
    await createClient({
      name: "Public App",
      client_id: "public-app",
      confidential: false,
      redirect_uris: ["http://localhost:3000/cb"],
    });
    const pkce2 = await makePkce();
    const pubAuth = await authorizeAndConsent(cookie, {
      clientId: "public-app",
      redirectUri: "http://localhost:3000/cb",
      challenge: pkce2.challenge,
      state: "s2",
    });
    const pubCode = new URL(
      pubAuth.decisionResponse.headers.get("location")!,
    ).searchParams.get("code")!;
    const pubToken = await formReq("/oauth/token", {
      grant_type: "authorization_code",
      code: pubCode,
      redirect_uri: "http://localhost:3000/cb",
      client_id: "public-app",
      code_verifier: pkce2.verifier,
    });
    expect(pubToken.status).toBe(200);
    const pubTokens = (await pubToken.json()) as any;
    expect(pubTokens.access_token).toBeTruthy();

    // Public client presenting a secret is rejected.
    const pkce3 = await makePkce();
    const pubAuth2 = await authorizeAndConsent(cookie, {
      clientId: "public-app",
      redirectUri: "http://localhost:3000/cb",
      challenge: pkce3.challenge,
    });
    const pubCode2 = new URL(
      pubAuth2.decisionResponse.headers.get("location")!,
    ).searchParams.get("code")!;
    const withSecret = await formReq("/oauth/token", {
      grant_type: "authorization_code",
      code: pubCode2,
      redirect_uri: "http://localhost:3000/cb",
      client_id: "public-app",
      client_secret: "unexpected",
      code_verifier: pkce3.verifier,
    });
    expect(withSecret.status).toBe(401);
    expect(((await withSecret.json()) as any).error).toBe("invalid_client");
  });

  test("token endpoint rejects bad client auth, PKCE, redirect_uri and code reuse", async () => {
    const { cookie, client } = await setupUserAndClient();

    // Wrong client secret -> 401 invalid_client with WWW-Authenticate.
    const pkce = await makePkce();
    const a1 = await authorizeAndConsent(cookie, {
      clientId: "conf-app",
      challenge: pkce.challenge,
    });
    const code1 = new URL(a1.decisionResponse.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const wrongSecret = await formReq("/oauth/token", {
      grant_type: "authorization_code",
      code: code1,
      redirect_uri: REDIRECT_URI,
      client_id: "conf-app",
      client_secret: "wrong-secret",
      code_verifier: pkce.verifier,
    });
    expect(wrongSecret.status).toBe(401);
    expect(((await wrongSecret.json()) as any).error).toBe("invalid_client");
    expect(wrongSecret.headers.get("www-authenticate")).toContain("Basic");

    // Wrong PKCE verifier -> 400 invalid_grant, code not consumed.
    const wrongVerifier = await formReq("/oauth/token", {
      grant_type: "authorization_code",
      code: code1,
      redirect_uri: REDIRECT_URI,
      client_id: "conf-app",
      client_secret: client.client_secret!,
      code_verifier: "wrong-verifier-wrong-verifier-wrong-verifier",
    });
    expect(wrongVerifier.status).toBe(400);
    expect(((await wrongVerifier.json()) as any).error).toBe("invalid_grant");

    // Wrong redirect_uri -> 400 invalid_grant.
    const wrongRedirect = await formReq("/oauth/token", {
      grant_type: "authorization_code",
      code: code1,
      redirect_uri: "https://app.example.com/alt",
      client_id: "conf-app",
      client_secret: client.client_secret!,
      code_verifier: pkce.verifier,
    });
    expect(wrongRedirect.status).toBe(400);
    expect(((await wrongRedirect.json()) as any).error).toBe("invalid_grant");

    // Correct exchange succeeds, proving the failed attempts didn't consume it.
    const ok = await formReq("/oauth/token", {
      grant_type: "authorization_code",
      code: code1,
      redirect_uri: REDIRECT_URI,
      client_id: "conf-app",
      client_secret: client.client_secret!,
      code_verifier: pkce.verifier,
    });
    expect(ok.status).toBe(200);

    // Unknown/missing client -> 401 invalid_client.
    const unknownClient = await formReq("/oauth/token", {
      grant_type: "authorization_code",
      code: "code_whatever",
      redirect_uri: REDIRECT_URI,
      client_id: "nope",
      code_verifier: pkce.verifier,
    });
    expect(unknownClient.status).toBe(401);
    expect(((await unknownClient.json()) as any).error).toBe("invalid_client");

    // Missing code -> 400 invalid_request.
    const missingCode = await formReq("/oauth/token", {
      grant_type: "authorization_code",
      redirect_uri: REDIRECT_URI,
      client_id: "conf-app",
      client_secret: client.client_secret!,
      code_verifier: pkce.verifier,
    });
    expect(missingCode.status).toBe(400);
    expect(((await missingCode.json()) as any).error).toBe("invalid_request");
  });

  test("consent denial redirects with access_denied and state", async () => {
    const { cookie } = await setupUserAndClient();
    const pkce = await makePkce();
    const { decisionResponse } = await authorizeAndConsent(cookie, {
      clientId: "conf-app",
      challenge: pkce.challenge,
      state: "deny-state",
      decision: "deny",
    });
    expect(decisionResponse.status).toBe(302);
    const location = new URL(decisionResponse.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(
      "https://app.example.com/callback",
    );
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("deny-state");
    expect(location.searchParams.get("code")).toBeNull();
  });

  test("authorize validation: unknown client/redirect never redirect; bad params redirect", async () => {
    const { cookie } = await setupUserAndClient();
    const pkce = await makePkce();

    const badClient = await app.request(
      "/oauth/authorize?response_type=code&client_id=unknown&redirect_uri=" +
        encodeURIComponent(REDIRECT_URI) +
        `&code_challenge=${pkce.challenge}&code_challenge_method=S256`,
      { redirect: "manual", headers: cookie },
    );
    expect(badClient.status).toBe(400);
    expect(badClient.headers.get("location")).toBeNull();

    const badRedirect = await app.request(
      "/oauth/authorize?response_type=code&client_id=conf-app&redirect_uri=" +
        encodeURIComponent("https://evil.example.com/cb") +
        `&code_challenge=${pkce.challenge}&code_challenge_method=S256`,
      { redirect: "manual", headers: cookie },
    );
    expect(badRedirect.status).toBe(400);
    expect(badRedirect.headers.get("location")).toBeNull();

    const badResponseType = await app.request(
      "/oauth/authorize?response_type=token&client_id=conf-app&redirect_uri=" +
        encodeURIComponent(REDIRECT_URI) +
        `&state=s&code_challenge=${pkce.challenge}&code_challenge_method=S256`,
      { redirect: "manual", headers: cookie },
    );
    expect(badResponseType.status).toBe(302);
    const rtLoc = new URL(badResponseType.headers.get("location")!);
    expect(rtLoc.searchParams.get("error")).toBe("unsupported_response_type");
    expect(rtLoc.searchParams.get("state")).toBe("s");

    const noPkce = await app.request(
      "/oauth/authorize?response_type=code&client_id=conf-app&redirect_uri=" +
        encodeURIComponent(REDIRECT_URI) +
        "&state=s2",
      { redirect: "manual", headers: cookie },
    );
    expect(noPkce.status).toBe(302);
    const noPkceLoc = new URL(noPkce.headers.get("location")!);
    expect(noPkceLoc.searchParams.get("error")).toBe("invalid_request");

    const plainMethod = await app.request(
      "/oauth/authorize?response_type=code&client_id=conf-app&redirect_uri=" +
        encodeURIComponent(REDIRECT_URI) +
        `&code_challenge=${pkce.challenge}&code_challenge_method=plain`,
      { redirect: "manual", headers: cookie },
    );
    expect(plainMethod.status).toBe(302);
    expect(
      new URL(plainMethod.headers.get("location")!).searchParams.get("error"),
    ).toBe("invalid_request");

    const badScope = await app.request(
      "/oauth/authorize?response_type=code&client_id=conf-app&redirect_uri=" +
        encodeURIComponent(REDIRECT_URI) +
        `&scope=openid%20admin&code_challenge=${pkce.challenge}&code_challenge_method=S256`,
      { redirect: "manual", headers: cookie },
    );
    expect(badScope.status).toBe(302);
    expect(
      new URL(badScope.headers.get("location")!).searchParams.get("error"),
    ).toBe("invalid_scope");
  });

  test("unauthenticated authorize redirects to login with return_to and completes", async () => {
    await setupUserAndClient();
    const pkce = await makePkce();
    const authorizePath =
      "/oauth/authorize?response_type=code&client_id=conf-app&redirect_uri=" +
      encodeURIComponent(REDIRECT_URI) +
      `&scope=openid%20profile%20email%20offline_access&state=login-state&code_challenge=${pkce.challenge}&code_challenge_method=S256`;

    const unauth = await app.request(authorizePath, { redirect: "manual" });
    expect(unauth.status).toBe(302);
    const loginLocation = unauth.headers.get("location")!;
    expect(loginLocation.startsWith("/login?return_to=")).toBe(true);
    const returnTo = new URL(loginLocation, "http://localhost").searchParams.get(
      "return_to",
    )!;
    expect(returnTo).toBe(authorizePath);

    const login = await formReq("/login", {
      email: "oidc-user@example.com",
      password: "password123",
      return_to: returnTo,
    });
    expect(login.status).toBe(302);
    expect(login.headers.get("location")).toBe(returnTo);
    const cookie = cookieHeader(sessionTokenFrom(login));

    // Following return_to renders the consent page.
    const consent = await app.request(returnTo, { headers: cookie });
    expect(consent.status).toBe(200);
    expect(await consent.text()).toContain("Test App");
  });

  test("decision requires the matching session and unexpired request", async () => {
    const { cookie } = await setupUserAndClient();
    const pkce = await makePkce();
    const authRes = await app.request(
      "/oauth/authorize?response_type=code&client_id=conf-app&redirect_uri=" +
        encodeURIComponent(REDIRECT_URI) +
        `&code_challenge=${pkce.challenge}&code_challenge_method=S256`,
      { headers: cookie },
    );
    const html = await authRes.text();
    const requestId = /name="request_id" value="([^"]+)"/.exec(html)![1]!;

    // No session -> 401.
    const noSession = await jsonReq("/oauth/authorize/decision", "POST", {
      request_id: requestId,
      decision: "allow",
    });
    expect(noSession.status).toBe(401);

    // Another user's session -> 403.
    await adminPost("/admin/users", {
      email: "other-user@example.com",
      password: "password123",
    });
    const otherLogin = await jsonReq("/login", "POST", {
      email: "other-user@example.com",
      password: "password123",
    });
    const otherCookie = cookieHeader(sessionTokenFrom(otherLogin));
    const mismatched = await jsonReq(
      "/oauth/authorize/decision",
      "POST",
      { request_id: requestId, decision: "allow" },
      otherCookie,
    );
    expect(mismatched.status).toBe(403);

    // Unknown request id -> 400.
    const unknown = await jsonReq(
      "/oauth/authorize/decision",
      "POST",
      { request_id: "missing", decision: "allow" },
      cookie,
    );
    expect(unknown.status).toBe(400);
  });

  test("revoke endpoint revokes provider refresh tokens", async () => {
    const { cookie, client } = await setupUserAndClient();
    const pkce = await makePkce();
    const { decisionResponse } = await authorizeAndConsent(cookie, {
      clientId: "conf-app",
      challenge: pkce.challenge,
    });
    const code = new URL(decisionResponse.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const tokenRes = await formReq("/oauth/token", {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: "conf-app",
      client_secret: client.client_secret!,
      code_verifier: pkce.verifier,
    });
    const tokens = (await tokenRes.json()) as any;

    const revoke = await formReq("/oauth/revoke", {
      token: tokens.refresh_token,
      client_id: "conf-app",
      client_secret: client.client_secret!,
    });
    expect(revoke.status).toBe(200);

    const refresh = await formReq("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: "conf-app",
      client_secret: client.client_secret!,
    });
    expect(refresh.status).toBe(400);
    expect(((await refresh.json()) as any).error).toBe("invalid_grant");
  });

  test("configured issuer is used for ID/access tokens, discovery, userinfo and refresh", async () => {
    const ISSUER = "https://issuer.example.test";
    const saved = await adminPost("/admin/oidc-provider/config", {
      issuer: ISSUER,
    });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as any).config.issuer).toBe(ISSUER);

    const { user, cookie, client } = await setupUserAndClient();
    const pkce = await makePkce();
    const { decisionResponse } = await authorizeAndConsent(cookie, {
      clientId: "conf-app",
      challenge: pkce.challenge,
      nonce: "issuer-nonce",
    });
    const code = new URL(decisionResponse.headers.get("location")!).searchParams.get(
      "code",
    )!;

    // Token endpoint is requested from the local app origin, but the configured
    // issuer must be minted into provider JWTs.
    const tokenRes = await formReq("/oauth/token", {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: "conf-app",
      client_secret: client.client_secret!,
      code_verifier: pkce.verifier,
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as any;

    const idPayload = await prov.verifyProviderJwt(tokens.id_token, ISSUER);
    expect(idPayload.iss).toBe(ISSUER);
    expect(idPayload.sub).toBe(user.id);
    expect(idPayload.nonce).toBe("issuer-nonce");
    const accessPayload = await prov.verifyProviderJwt(tokens.access_token, ISSUER);
    expect(accessPayload.iss).toBe(ISSUER);

    // Discovery advertises the configured issuer and derived endpoints.
    const discovery = await app.request("/.well-known/openid-configuration");
    expect(discovery.status).toBe(200);
    const discoveryBody = (await discovery.json()) as any;
    expect(discoveryBody.issuer).toBe(ISSUER);
    expect(discoveryBody.token_endpoint).toBe(`${ISSUER}/oauth/token`);
    expect(discoveryBody.userinfo_endpoint).toBe(`${ISSUER}/oauth/userinfo`);

    // UserInfo accepts the token issued under the configured issuer.
    const userinfo = await app.request("/oauth/userinfo", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(userinfo.status).toBe(200);
    expect(((await userinfo.json()) as any).sub).toBe(user.id);

    // Refresh also mints access tokens with the configured issuer.
    const refreshedRes = await formReq("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: "conf-app",
      client_secret: client.client_secret!,
    });
    expect(refreshedRes.status).toBe(200);
    const refreshed = (await refreshedRes.json()) as any;
    const refreshedPayload = await prov.verifyProviderJwt(
      refreshed.access_token,
      ISSUER,
    );
    expect(refreshedPayload.iss).toBe(ISSUER);
    expect(refreshedPayload.sub).toBe(user.id);
  });

  test("password change revokes provider refresh tokens and authorization codes", async () => {
    const { user, cookie, client } = await setupUserAndClient();
    const pkce = await makePkce();
    const { decisionResponse } = await authorizeAndConsent(cookie, {
      clientId: "conf-app",
      challenge: pkce.challenge,
    });
    const code = new URL(decisionResponse.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const tokenRes = await formReq("/oauth/token", {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: "conf-app",
      client_secret: client.client_secret!,
      code_verifier: pkce.verifier,
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as any;

    // Also leave a second authorization code unexchanged.
    const pkce2 = await makePkce();
    const second = await authorizeAndConsent(cookie, {
      clientId: "conf-app",
      challenge: pkce2.challenge,
    });
    const pendingCode = new URL(
      second.decisionResponse.headers.get("location")!,
    ).searchParams.get("code")!;

    const changed = await adminPatch(`/admin/users/${user.id}`, {
      password: "newpassword456",
    });
    expect(changed.status).toBe(200);

    const oldRefresh = await formReq("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: "conf-app",
      client_secret: client.client_secret!,
    });
    expect(oldRefresh.status).toBe(400);
    expect(((await oldRefresh.json()) as any).error).toBe("invalid_grant");

    const oldCode = await formReq("/oauth/token", {
      grant_type: "authorization_code",
      code: pendingCode,
      redirect_uri: REDIRECT_URI,
      client_id: "conf-app",
      client_secret: client.client_secret!,
      code_verifier: pkce2.verifier,
    });
    expect(oldCode.status).toBe(400);
    expect(((await oldCode.json()) as any).error).toBe("invalid_grant");
  });

  test("disabling (and re-enabling) a user revokes prior refresh tokens", async () => {
    const { user, cookie, client } = await setupUserAndClient();
    const pkce = await makePkce();
    const { decisionResponse } = await authorizeAndConsent(cookie, {
      clientId: "conf-app",
      challenge: pkce.challenge,
    });
    const code = new URL(decisionResponse.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const tokenRes = await formReq("/oauth/token", {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: "conf-app",
      client_secret: client.client_secret!,
      code_verifier: pkce.verifier,
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as any;

    expect(
      (await adminPatch(`/admin/users/${user.id}`, { status: "disabled" }))
        .status,
    ).toBe(200);
    expect(
      (await adminPatch(`/admin/users/${user.id}`, { status: "active" }))
        .status,
    ).toBe(200);

    const refresh = await formReq("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: "conf-app",
      client_secret: client.client_secret!,
    });
    expect(refresh.status).toBe(400);
    expect(((await refresh.json()) as any).error).toBe("invalid_grant");
  });
});

/* -------------------------------------------------------------------------- */
/* Admin / provider logout session separation                                 */
/* -------------------------------------------------------------------------- */

describe("logout clears both admin and provider sessions", () => {
  async function fullApp() {
    const { admin } = await import("../src/routes/admin");
    const appWithAdmin = new Hono();
    appWithAdmin.route("/admin", admin);
    appWithAdmin.route("/", oidcProvider);
    return appWithAdmin;
  }

  test("auth-methods reports first-run setup until the first account exists", async () => {
    const appWithAdmin = await fullApp();
    const fresh = (await (
      await appWithAdmin.request("/admin/auth-methods")
    ).json()) as any;
    expect(fresh.setup_required).toBe(true);
    expect(fresh.local).toEqual({
      signed_in: false,
      admin: false,
      email: null,
    });

    const register = await appWithAdmin.request("/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "setup-admin@example.com",
        password: "password123",
      }),
    });
    expect(register.status).toBe(201);

    const after = (await (
      await appWithAdmin.request("/admin/auth-methods")
    ).json()) as any;
    expect(after.setup_required).toBe(false);
  });

  test("local admin login is the dashboard login and master-key browser login is disabled", async () => {
    const appWithAdmin = await fullApp();
    const { user, cookie } = await createAdminUser("localadmin-login@example.com");

    const methods = (await (
      await appWithAdmin.request("/admin/auth-methods", { headers: cookie })
    ).json()) as any;
    expect(methods.local).toEqual({
      signed_in: true,
      admin: true,
      email: "localadmin-login@example.com",
    });

    const me = await appWithAdmin.request("/admin/me", { headers: cookie });
    expect(me.status).toBe(200);
    const meBody = (await me.json()) as any;
    expect(meBody.authenticated).toBe(true);
    expect(meBody.principal.email).toBe("localadmin-login@example.com");
    expect(meBody.principal.principal).toBe(user.id);

    const disabled = await appWithAdmin.request("/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "test-key" }),
    });
    expect(disabled.status).toBe(410);
    expect((await disabled.json() as any).error.message).toContain("/login");
  });

  test("admin logout invalidates the local relay_user_session cookie", async () => {
    const appWithAdmin = await fullApp();

    const { cookie } = await createAdminUser("localadmin-logout@example.com");
    const me = await appWithAdmin.request("/admin/me", { headers: cookie });
    expect(me.status).toBe(200);
    expect(((await me.json()) as any).authenticated).toBe(true);

    const logout = await appWithAdmin.request("/admin/logout", {
      method: "POST",
      headers: cookie,
    });
    expect(logout.status).toBe(200);
    const setCookie = (logout.headers.get("set-cookie") || "").toLowerCase();
    expect(setCookie).toContain("relay_user_session=");

    const meAfter = await appWithAdmin.request("/admin/me", { headers: cookie });
    expect(meAfter.status).toBe(401);
    const accountAfter = await appWithAdmin.request("/account", {
      headers: { ...cookie, accept: "application/json" },
    });
    expect(accountAfter.status).toBe(401);
  });

  test("provider logout also invalidates the dashboard rc_session", async () => {
    const appWithAdmin = await fullApp();
    const { token } = store.createDashboardSession({
      principal: "master",
      admin: true,
    });
    const dashboardCookie = { cookie: `rc_session=${token}` };

    const me = await appWithAdmin.request("/admin/me", {
      headers: dashboardCookie,
    });
    expect(me.status).toBe(200);

    const logout = await appWithAdmin.request("/logout", {
      method: "POST",
      headers: { ...dashboardCookie, accept: "application/json" },
    });
    expect(logout.status).toBe(200);
    const setCookie = (logout.headers.get("set-cookie") || "").toLowerCase();
    expect(setCookie).toContain("rc_session=");
    expect(store.resolveDashboardSession(token)).toBeNull();

    const meAfter = await appWithAdmin.request("/admin/me", {
      headers: dashboardCookie,
    });
    expect(meAfter.status).toBe(401);
  });
});
