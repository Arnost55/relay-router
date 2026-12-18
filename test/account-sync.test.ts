import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { Hono } from "hono";
import { createHash } from "node:crypto";

const { adminOidc } = await import("../src/routes/admin-oidc");
const { oidcProvider } = await import("../src/routes/oidc-provider");
const { oauth } = await import("../src/routes/oauth");
const { managed } = await import("../src/routes/managed");
const { v1 } = await import("../src/routes/v1");
const { getCatalog, invalidateCatalog } = await import("../src/catalog");
const { setOidcPolicies } = await import("../src/policies");
const dbm = await import("../src/oidc-provider-db");
const prov = await import("../src/oidc-provider");
const store = await import("../src/store");
const { getChatSyncEnabled, setChatSyncEnabled } = store;
const limits = await import("../src/limits");
const deviceFlow = await import("../src/device-flow");
const sync = await import("../src/account-sync");
const {
  clearEnterprisePolicy,
  setEnterprisePolicy,
} = await import("../src/enterprise-policy");
const {
  DESKTOP_BOOTSTRAP_SETTING_KEY,
  saveDesktopBootstrapConfig,
} = await import("../src/desktop-bootstrap");
const db = (await import("../src/db")).db as any;

const app = new Hono();
app.route("/admin", adminOidc);
app.route("/", oidcProvider);
app.route("/", oauth);
app.route("/", managed);
app.route("/v1", v1);

const master = { "x-api-key": "test-key" };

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

const originalPublicUrl = process.env.PUBLIC_URL;
let prevChatSync = false;

function resetAll(): void {
  for (const table of TABLES) {
    db.run(`DELETE FROM ${table}`);
  }
  db.run("DELETE FROM audit_events");
  dbm.seedSystemRoles();
  store.setSetting(dbm.OIDC_PROVIDER_CONFIG_KEY, {});
  store.setSetting(dbm.REGISTRATION_POLICY_KEY, {});
  store.setSetting(DESKTOP_BOOTSTRAP_SETTING_KEY, null);
  store.setSetting("oidc_policies", []);
  clearEnterprisePolicy();
  prov.resetProviderCaches();
  limits.resetRateLimits();
  deviceFlow.resetDeviceFlow();
}

beforeAll(() => {
  delete process.env.PUBLIC_URL;
  prevChatSync = getChatSyncEnabled();
  setChatSyncEnabled(true);
});

beforeEach(() => {
  resetAll();
});

afterEach(() => {
  limits.resetRateLimits();
});

afterAll(() => {
  resetAll();
  setChatSyncEnabled(prevChatSync);
  if (originalPublicUrl === undefined) delete process.env.PUBLIC_URL;
  else process.env.PUBLIC_URL = originalPublicUrl;
});

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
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

function adminGet(path: string) {
  return app.request(path, { headers: master });
}
function adminPost(path: string, body?: unknown) {
  return jsonReq(path, "POST", body, master);
}

function sessionTokenFrom(res: Response): string {
  const raw = res.headers.get("set-cookie") || "";
  const match = /(?:^|,\s*)relay_user_session=([^;]+)/.exec(raw);
  return match ? match[1]! : "";
}

function cookieHeader(token: string) {
  return { cookie: `relay_user_session=${token}` };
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

async function createUserAndLogin(
  email: string,
  password = "password123",
): Promise<{ user: any; cookie: Record<string, string> }> {
  const users = await adminPost("/admin/users", {
    email,
    password,
    display_name: "Sync User",
  });
  expect(users.status).toBe(201);
  const user = ((await users.json()) as any).user;
  const login = await jsonReq("/login", "POST", { email, password });
  expect(login.status).toBe(200);
  return { user, cookie: cookieHeader(sessionTokenFrom(login)) };
}

const REDIRECT_URI = "https://app.example.com/callback";

async function obtainProviderTokens(
  email: string,
  password: string,
  clientId = "sync-app",
  scope = "openid profile email",
): Promise<{
  user: any;
  accessToken: string;
  idToken: string;
  client: any;
  clientSecret: string;
}> {
  const login = await jsonReq("/login", "POST", { email, password });
  expect(login.status).toBe(200);
  const cookie = cookieHeader(sessionTokenFrom(login));
  const clientRes = await adminPost("/admin/oidc-clients", {
    name: "Sync App",
    client_id: clientId,
    redirect_uris: [REDIRECT_URI],
    confidential: true,
  });
  expect(clientRes.status).toBe(201);
  const clientBody = (await clientRes.json()) as any;
  const pkce = await makePkce();
  const authorizeUrl = new URL("http://localhost/oauth/authorize");
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authorizeUrl.searchParams.set("scope", scope);
  authorizeUrl.searchParams.set("code_challenge", pkce.challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  const authRes = await app.request(authorizeUrl.pathname + authorizeUrl.search, {
    headers: cookie,
  });
  expect(authRes.status).toBe(200);
  const html = await authRes.text();
  const match = /name="request_id" value="([^"]+)"/.exec(html);
  expect(match).toBeTruthy();
  const decision = await formReq(
    "/oauth/authorize/decision",
    { request_id: match![1]!, decision: "allow" },
    cookie,
  );
  expect(decision.status).toBe(302);
  const location = new URL(decision.headers.get("location")!);
  const code = location.searchParams.get("code")!;
  expect(code.startsWith("code_")).toBe(true);
  const tokenRes = await formReq("/oauth/token", {
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    client_secret: clientBody.client_secret,
    code_verifier: pkce.verifier,
  });
  expect(tokenRes.status).toBe(200);
  const tokens = (await tokenRes.json()) as any;
  const usersRes = await adminGet("/admin/users");
  const users = ((await usersRes.json()) as any).users as any[];
  const user = users.find((u) => u.email === email);
  return {
    user,
    accessToken: tokens.access_token,
    idToken: tokens.id_token,
    client: clientBody.client,
    clientSecret: clientBody.client_secret,
  };
}

function sampleSyncInput() {
  return {
    instructions: "Prefer concise answers and cite Relay docs.",
    connectors: [
      {
        name: "user-http",
        transport: "http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer connector-secret" },
      },
      {
        name: "user-stdio",
        transport: "stdio",
        command: "node",
        args: ["server.js"],
        env: { TOKEN: "env-secret" },
      },
    ],
    skills: [
      {
        name: "alpha-skill",
        description: "Alpha helper",
        instructions: "Always answer with the alpha checklist.",
      },
      {
        name: "beta-skill",
        instructions: "Use beta formatting.",
      },
    ],
  };
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>> 0
  );
}

/* -------------------------------------------------------------------------- */
/* Validation + persistence                                                   */
/* -------------------------------------------------------------------------- */

describe("user sync validation and storage", () => {
  test("defaults empty fields and normalizes skills", () => {
    const input = sync.validateUserSyncInput({});
    expect(input).toEqual({
      instructions: "",
      connectors: [],
      skills: [],
      memories: [],
      auto_capture: true,
    });
    const withSkill = sync.validateUserSyncInput({
      skills: [{ name: "my-skill", instructions: "do things" }],
    });
    expect(withSkill.skills).toEqual([
      { name: "my-skill", description: "my-skill", instructions: "do things" },
    ]);
  });

  test("rejects instructions that are too long, NUL, or non-string", () => {
    for (const bad of [
      { instructions: "x".repeat(3001) },
      { instructions: "a\u0000b" },
      { instructions: 42 },
    ]) {
      expect(() => sync.validateUserSyncInput(bad)).toThrow(
        sync.SyncProfileError,
      );
    }
    expect(
      sync.validateUserSyncInput({ instructions: "x".repeat(3000) })
        .instructions.length,
    ).toBe(3000);
  });

  test("validates connectors via enterprise-policy MCP rules", () => {
    expect(() =>
      sync.validateUserSyncInput({ connectors: "nope" }),
    ).toThrow(sync.SyncProfileError);
    expect(() =>
      sync.validateUserSyncInput({
        connectors: [
          { name: "dup", transport: "http", url: "https://a.example.com" },
          { name: "dup", transport: "http", url: "https://b.example.com" },
        ],
      }),
    ).toThrow(/duplicate/);
    expect(() =>
      sync.validateUserSyncInput({
        connectors: [{ name: "bad", transport: "http", url: "http://a.example.com" }],
      }),
    ).toThrow(/https/);
    expect(() =>
      sync.validateUserSyncInput({
        connectors: [{ name: "__proto__", transport: "http", url: "https://a.example.com" }],
      }),
    ).toThrow(sync.SyncProfileError);
  });

  test("validates skills names, keys, sizes and duplicates", () => {
    const cases: unknown[] = [
      { skills: "nope" },
      { skills: [{ name: "Bad_Name", instructions: "x" }] },
      { skills: [{ name: "ok", instructions: "x", extra: 1 }] },
      { skills: [{ name: "ok" }] },
      { skills: [{ name: "ok", instructions: "a\u0000b" }] },
      { skills: [{ name: "ok", description: 5, instructions: "x" }] },
      {
        skills: [
          { name: "ok", instructions: "x" },
          { name: "ok", instructions: "y" },
        ],
      },
      {
        skills: Array.from({ length: 51 }, (_, i) => ({
          name: `s-${i}`,
          instructions: "x",
        })),
      },
    ];
    for (const bad of cases) {
      expect(() => sync.validateUserSyncInput(bad)).toThrow(
        sync.SyncProfileError,
      );
    }
    // Total serialized cap (>512KB) with 50 entries under per-field caps.
    const huge = {
      skills: Array.from({ length: 30 }, (_, i) => ({
        name: `s-${i}`,
        description: "d".repeat(500),
        instructions: "i".repeat(19000),
      })),
    };
    expect(() => sync.validateUserSyncInput(huge)).toThrow(/bytes/);
    // Dangerous own key rejected.
    const protoSkill = JSON.parse(
      '{"name":"ok","instructions":"x","__proto__":{}}',
    );
    expect(() =>
      sync.validateUserSyncInput({ skills: [protoSkill] }),
    ).toThrow(sync.SyncProfileError);
    expect(() =>
      sync.validateUserSyncInput({ surprise: true }),
    ).toThrow(sync.SyncProfileError);
  });

  test("save/get/delete profile round-trips", () => {
    const draft = sampleSyncInput();
    const saved = sync.saveUserSyncProfile("user-1", draft);
    expect(saved.user_id).toBe("user-1");
    expect(saved.instructions).toBe(draft.instructions);
    expect(saved.connectors).toEqual(draft.connectors);
    expect(saved.skills[1]!.description).toBe("beta-skill");
    expect(typeof saved.updated_at).toBe("string");
    expect(Number.isNaN(Date.parse(saved.updated_at!))).toBe(false);

    const loaded = sync.getUserSyncProfile("user-1");
    expect(loaded).toEqual(saved);

    const updated = sync.saveUserSyncProfile("user-1", {
      instructions: "updated",
      connectors: [],
      skills: [],
    });
    expect(updated.instructions).toBe("updated");
    expect(sync.getUserSyncProfile("user-1").connectors).toEqual([]);

    expect(sync.deleteUserSyncProfile("user-1")).toBe(true);
    expect(sync.getUserSyncProfile("user-1")).toEqual({
      user_id: "user-1",
      instructions: "",
      connectors: [],
      skills: [],
      memories: [],
      auto_capture: true,
      revision: 0,
      updated_at: null,
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Deterministic zip + marketplace + overlays                                 */
/* -------------------------------------------------------------------------- */

describe("sync delivery helpers", () => {
  test("zip builder is deterministic and contains the plugin and skills", () => {
    const input = sync.validateUserSyncInput(sampleSyncInput());
    const profile: any = {
      user_id: "u",
      ...input,
      updated_at: null,
    };
    const first = sync.buildUserSkillPluginZip(profile.skills);
    const second = sync.buildUserSkillPluginZip(profile.skills);
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true);
    expect(first[0]).toBe(0x50);
    expect(first[1]).toBe(0x4b);
    // EOCD signature at the end (no comment).
    const eocdOffset = first.length - 22;
    expect(readUInt32LE(first, eocdOffset)).toBe(0x06054b50);
    const text = new TextDecoder().decode(first);
    expect(text).toContain(".claude-plugin/plugin.json");
    expect(text).toContain('"name":"relay-skills"');
    expect(text).toContain('"version":"1.0.0"');
    expect(text).toContain("skills/alpha-skill/SKILL.md");
    expect(text).toContain("skills/beta-skill/SKILL.md");
    expect(text).toContain('description: "Alpha helper"');
    expect(text).toContain("Always answer with the alpha checklist.");

    const archive = sync.buildSyncSkillArchive(profile)!;
    expect(archive).not.toBeNull();
    const expectedHash = createHash("sha256").update(first).digest("hex");
    expect(archive.hash).toBe(expectedHash);
    expect(archive.filename).toBe(`${expectedHash}.zip`);
    expect(Buffer.from(archive.bytes).equals(Buffer.from(first))).toBe(true);

    expect(
      sync.buildSyncSkillArchive({ ...profile, skills: [] }),
    ).toBeNull();
  });

  test("marketplace JSON points at the archive with sha256", () => {
    const input = sync.validateUserSyncInput(sampleSyncInput());
    const profile: any = { user_id: "u", ...input, updated_at: null };
    const archive = sync.buildSyncSkillArchive(profile)!;
    const built = sync.buildSyncMarketplaceJson(profile, "https://relay.example.com/")!;
    expect(built.hash).toBe(archive.hash);
    expect(built.body).toEqual({
      name: "relay-personal",
      owner: { name: "Relay" },
      plugins: [
        {
          name: "relay-skills",
          description: "Personal skills synced from your Relay account",
          source: {
            source: "archive",
            url: `https://relay.example.com/account-sync/plugins/${archive.hash}.zip`,
            sha256: archive.hash,
          },
          installationPreference: "auto_install",
        },
      ],
    });
    // Deterministic, no timestamps.
    expect(
      JSON.stringify(sync.buildSyncMarketplaceJson(profile, "https://relay.example.com")),
    ).toBe(
      JSON.stringify(sync.buildSyncMarketplaceJson(profile, "https://relay.example.com/")),
    );
  });

  test("desktop overlay combines instructions, connectors and marketplace with org priority", () => {
    const input = sync.validateUserSyncInput(sampleSyncInput());
    const profile: any = { user_id: "u", ...input, updated_at: null };
    const base = {
      organizationInstructions: "ORG RULES",
      managedMcpServers: [
        { name: "user-http", transport: "http", url: "https://org.example.com/mcp" },
      ],
      allowedPluginMarketplaces: [{ name: "internal", url: "https://plugins.example.com" }],
      claudeCodeSettings: { foo: "bar", claudeMd: "ORG CLAUDE MD" },
    };
    const before = JSON.stringify(base);
    const merged = sync.applyUserSyncToDesktopProfile(
      base,
      profile,
      "https://relay.example.com/",
    );
    expect(JSON.stringify(base)).toBe(before); // not mutated

    expect(merged.organizationInstructions).toBe(
      `ORG RULES\n\n${input.instructions}`,
    );
    const cc = merged.claudeCodeSettings as any;
    expect(cc.foo).toBe("bar");
    expect(cc.claudeMd).toBe(`ORG CLAUDE MD\n\n${input.instructions}`);

    const mcp = merged.managedMcpServers as any[];
    expect(mcp).toHaveLength(2);
    expect(mcp[0]).toEqual({
      name: "user-http",
      transport: "http",
      url: "https://org.example.com/mcp",
    });
    expect(mcp[1].name).toBe("user-stdio");
    expect(mcp[1].env).toEqual({ TOKEN: "env-secret" });

    const markets = merged.allowedPluginMarketplaces as any[];
    expect(markets).toHaveLength(2);
    expect(markets[0]).toEqual({
      name: "internal",
      url: "https://plugins.example.com",
    });
    expect(markets[1]).toEqual({
      source: "url",
      url: "https://relay.example.com/account-sync/marketplace.json",
      expectedName: "relay-personal",
      credentialKind: "inferenceCredential",
      installationPreference: "available",
    });

    // Re-applying does not duplicate the marketplace entry.
    const again = sync.applyUserSyncToDesktopProfile(
      merged,
      profile,
      "https://relay.example.com",
    );
    expect(again.allowedPluginMarketplaces as any[]).toHaveLength(2);
  });

  test("desktop overlay truncates combined organization instructions to 3000 chars", () => {
    const profile: any = {
      user_id: "u",
      instructions: "U".repeat(3000),
      connectors: [],
      skills: [],
      updated_at: null,
    };
    const merged = sync.applyUserSyncToDesktopProfile(
      { organizationInstructions: "O".repeat(2900) },
      profile,
      "https://relay.example.com",
    );
    expect((merged.organizationInstructions as string).length).toBe(3000);
    expect((merged.organizationInstructions as string).startsWith("O")).toBe(true);

    const noOrg = sync.applyUserSyncToDesktopProfile(
      {},
      profile,
      "https://relay.example.com",
    );
    expect(noOrg.organizationInstructions).toBe("U".repeat(3000));
    expect((noOrg.claudeCodeSettings as any).claudeMd).toBe("U".repeat(3000));
  });

  test("claude code overlay merges settings and only adds marketplace with a bearer token", () => {
    const input = sync.validateUserSyncInput(sampleSyncInput());
    const profile: any = { user_id: "u", ...input, updated_at: null };
    const base = {
      claudeMd: "ORG MEMORY",
      managedMcpServers: {
        "user-http": { type: "http", url: "https://org.example.com/mcp" },
      },
      extraKnownMarketplaces: { org: { source: { source: "url", url: "https://org.example.com/m.json" } } },
      enabledPlugins: { "org-plugin@org": true },
    };
    const withoutToken = sync.applyUserSyncToClaudeCodeSettings(
      base,
      profile,
      "https://relay.example.com/",
      null,
    );
    expect(withoutToken.claudeMd).toBe(`ORG MEMORY\n\n${input.instructions}`);
    const managed = withoutToken.managedMcpServers as any;
    expect(managed["user-http"]).toEqual({
      type: "http",
      url: "https://org.example.com/mcp",
    });
    expect(managed["user-stdio"]).toEqual({
      type: "stdio",
      command: "node",
      args: ["server.js"],
      env: { TOKEN: "env-secret" },
    });
    expect(withoutToken.extraKnownMarketplaces).toEqual(base.extraKnownMarketplaces);
    expect(withoutToken.enabledPlugins).toEqual({ "org-plugin@org": true });
    expect(JSON.stringify(base)).toContain("ORG MEMORY"); // not mutated

    const withToken = sync.applyUserSyncToClaudeCodeSettings(
      base,
      profile,
      "https://relay.example.com/",
      "provider-token-value",
    );
    expect((withToken.extraKnownMarketplaces as any)["relay-personal"]).toEqual({
      source: {
        source: "url",
        url: "https://relay.example.com/account-sync/marketplace.json",
        headers: { Authorization: "Bearer provider-token-value" },
      },
      autoUpdate: true,
    });
    expect((withToken.enabledPlugins as any)["relay-skills@relay-personal"]).toBe(true);
    expect((withToken.enabledPlugins as any)["org-plugin@org"]).toBe(true);

    // Existing relay-personal key is organization policy and is not overwritten.
    const orgWins = sync.applyUserSyncToClaudeCodeSettings(
      {
        extraKnownMarketplaces: {
          "relay-personal": { source: { source: "url", url: "https://org.example.com/custom.json" } },
        },
        enabledPlugins: { "relay-skills@relay-personal": false },
      },
      profile,
      "https://relay.example.com",
      "provider-token-value",
    );
    expect((orgWins.extraKnownMarketplaces as any)["relay-personal"]).toEqual({
      source: { source: "url", url: "https://org.example.com/custom.json" },
    });
    expect((orgWins.enabledPlugins as any)["relay-skills@relay-personal"]).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Account sync pages/routes                                                     */
/* -------------------------------------------------------------------------- */

describe("account sync self-service and admin API", () => {
  test("GET/POST /account/sync JSON and HTML, account link, validation errors", async () => {
    const { user, cookie } = await createUserAndLogin("sync-route@example.com");

    const unauth = await app.request("/account/sync", {
      headers: { accept: "application/json" },
    });
    expect(unauth.status).toBe(401);

    const getJson = await app.request("/account/sync", {
      headers: { ...cookie, accept: "application/json" },
    });
    expect(getJson.status).toBe(200);
    const initial = (await getJson.json()) as any;
    expect(initial.ok).toBe(true);
    expect(initial.profile).toEqual({
      user_id: user.id,
      instructions: "",
      connectors: [],
      skills: [],
      memories: [],
      auto_capture: true,
      revision: 0,
      updated_at: null,
    });

    const draft = sampleSyncInput();
    const saveJson = await jsonReq("/account/sync", "POST", draft, cookie);
    expect(saveJson.status).toBe(200);
    const saved = (await saveJson.json()) as any;
    expect(saved.ok).toBe(true);
    expect(saved.profile.instructions).toBe(draft.instructions);
    expect(saved.profile.connectors).toEqual(draft.connectors);
    expect(saved.profile.skills[0].name).toBe("alpha-skill");

    const accountHtml = await app.request("/account", { headers: cookie });
    expect(accountHtml.status).toBe(200);
    const accountText = await accountHtml.text();
    expect(accountText).toContain("Account sync");
    expect(accountText).toContain("/account/sync");

    const invalid = await jsonReq(
      "/account/sync",
      "POST",
      { instructions: "x".repeat(3001) },
      cookie,
    );
    expect(invalid.status).toBe(400);
    const invalidBody = (await invalid.json()) as any;
    expect(invalidBody.ok).toBe(false);
    expect(invalidBody.error.code).toBe("invalid_instructions");

    // Form submission (with JSON-string fields) redirects and renders escaped values.
    const formRes = await formReq(
      "/account/sync",
      {
        instructions: "Form <memory> & notes",
        connectors_json: JSON.stringify([
          { name: "form-http", transport: "http", url: "https://mcp.example.com/mcp" },
        ]),
        skills_json: JSON.stringify([
          { name: "form-skill", instructions: "Form skill instructions" },
        ]),
      },
      cookie,
    );
    expect(formRes.status).toBe(302);
    expect(formRes.headers.get("location")).toBe("/account/sync?saved=1");

    const pageRes = await app.request("/account/sync?saved=1", { headers: cookie });
    expect(pageRes.status).toBe(200);
    const pageHtml = await pageRes.text();
    expect(pageHtml).toContain("Account sync profile saved.");
    expect(pageHtml).toContain("Form &lt;memory&gt; &amp; notes");
    expect(pageHtml).toContain("form-skill");
    expect(pageHtml).toContain("form-http");

    const formInvalid = await formReq(
      "/account/sync",
      {
        instructions: "ok",
        connectors_json: "not-json",
        skills_json: "[]",
      },
      cookie,
    );
    expect(formInvalid.status).toBe(400);
    const formInvalidHtml = await formInvalid.text();
    expect(formInvalidHtml).toContain("connectors_json must be valid JSON");

    // Audit entries do not leak connector headers or env values.
    const audits = db
      .query("SELECT * FROM audit_events WHERE event = ?")
      .all("oidc.account_sync.update") as any[];
    expect(audits.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(audits);
    expect(serialized).not.toContain("connector-secret");
    expect(serialized).not.toContain("env-secret");
  });

  test("admin GET/PUT/PATCH/DELETE /admin/users/:id/sync", async () => {
    const { user } = await createUserAndLogin("sync-admin@example.com");

    const unauth = await app.request(`/admin/users/${user.id}/sync`);
    expect(unauth.status).toBe(401);

    const missing = await adminGet("/admin/users/does-not-exist/sync");
    expect(missing.status).toBe(404);

    const empty = await adminGet(`/admin/users/${user.id}/sync`);
    expect(empty.status).toBe(200);
    expect(((await empty.json()) as any).profile.updated_at).toBeNull();

    const put = await jsonReq(
      `/admin/users/${user.id}/sync`,
      "PUT",
      sampleSyncInput(),
      master,
    );
    expect(put.status).toBe(200);
    const putProfile = ((await put.json()) as any).profile;
    expect(putProfile.instructions).toBe(sampleSyncInput().instructions);

    const patch = await jsonReq(
      `/admin/users/${user.id}/sync`,
      "PATCH",
      { instructions: "patched", connectors: [], skills: [] },
      master,
    );
    expect(patch.status).toBe(200);
    expect(((await patch.json()) as any).profile.instructions).toBe("patched");

    const bad = await jsonReq(
      `/admin/users/${user.id}/sync`,
      "PUT",
      { skills: [{ name: "BAD", instructions: "x" }] },
      master,
    );
    expect(bad.status).toBe(400);

    const reset = await app.request(`/admin/users/${user.id}/sync`, {
      method: "DELETE",
      headers: master,
    });
    expect(reset.status).toBe(200);
    const resetProfile = ((await reset.json()) as any).profile;
    expect(resetProfile).toEqual({
      user_id: user.id,
      instructions: "",
      connectors: [],
      skills: [],
      memories: [],
      auto_capture: true,
      revision: 0,
      updated_at: null,
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Provider token delivery                                                      */
/* -------------------------------------------------------------------------- */

describe("provider bearer account sync delivery", () => {
  test("marketplace and archive require a valid provider bearer token", async () => {
    const { user } = await createUserAndLogin("sync-provider@example.com");
    const { accessToken, idToken } = await obtainProviderTokens(
      "sync-provider@example.com",
      "password123",
    );

    // No auth / invalid token -> 401.
    const noAuth = await app.request("/account-sync/marketplace.json");
    expect(noAuth.status).toBe(401);
    const badAuth = await app.request("/account-sync/marketplace.json", {
      headers: { authorization: "Bearer abc.def.ghi" },
    });
    expect(badAuth.status).toBe(401);

    const noProfileAuth = await app.request("/account-sync/profile");
    expect(noProfileAuth.status).toBe(401);
    const emptyProfile = await app.request("/account-sync/profile", {
      headers: { authorization: `Bearer ${idToken}` },
    });
    expect(emptyProfile.status).toBe(200);
    expect(emptyProfile.headers.get("cache-control")).toBe("no-store");
    expect(((await emptyProfile.json()) as any).profile).toMatchObject({
      user_id: user.id,
      instructions: "",
      connectors: [],
      skills: [],
    });

    // No skills -> 200 with empty plugins.
    const emptyMarket = await app.request("/account-sync/marketplace.json", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(emptyMarket.status).toBe(200);
    expect(await emptyMarket.json()).toEqual({
      name: "relay-personal",
      owner: { name: "Relay" },
      plugins: [],
    });

    // Save a sync profile for the user.
    sync.saveUserSyncProfile(user.id, sampleSyncInput());
    const profile = sync.getUserSyncProfile(user.id);
    const expectedArchive = sync.buildSyncSkillArchive(profile)!;

    const nativeProfile = await app.request("/account-sync/profile", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(nativeProfile.status).toBe(200);
    expect(((await nativeProfile.json()) as any).profile).toEqual(profile);

    const market = await app.request("/account-sync/marketplace.json", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(market.status).toBe(200);
    expect(market.headers.get("cache-control")).toBe("no-store");
    const marketBody = (await market.json()) as any;
    expect(marketBody.name).toBe("relay-personal");
    expect(marketBody.plugins).toHaveLength(1);
    expect(marketBody.plugins[0].source.source).toBe("archive");
    expect(marketBody.plugins[0].source.sha256).toBe(expectedArchive.hash);
    expect(marketBody.plugins[0].source.url).toBe(
      `http://localhost/account-sync/plugins/${expectedArchive.hash}.zip`,
    );
    expect(marketBody.plugins[0].installationPreference).toBe("auto_install");

    // id_token is also accepted (Desktop bootstrapOidc default).
    const idMarket = await app.request("/account-sync/marketplace.json", {
      headers: { authorization: `Bearer ${idToken}` },
    });
    expect(idMarket.status).toBe(200);

    const archiveUrl = new URL(marketBody.plugins[0].source.url);
    const archiveRes = await app.request(archiveUrl.pathname, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.headers.get("content-type")).toBe("application/zip");
    expect(archiveRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(archiveRes.headers.get("cache-control")).toBe("private, no-store");
    const bytes = new Uint8Array(await archiveRes.arrayBuffer());
    expect(Buffer.from(bytes).equals(Buffer.from(expectedArchive.bytes))).toBe(true);

    const wrongHash = await app.request(
      "/account-sync/plugins/" + "0".repeat(64) + ".zip",
      { headers: { authorization: `Bearer ${accessToken}` } },
    );
    expect(wrongHash.status).toBe(404);
    const badPath = await app.request("/account-sync/plugins/not-a-hash.zip", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(badPath.status).toBe(404);

    // Disabled user token is no longer accepted.
    const disable = await jsonReq(
      `/admin/users/${user.id}`,
      "PATCH",
      { status: "disabled" },
      master,
    );
    expect(disable.status).toBe(200);
    const disabledMarket = await app.request("/account-sync/marketplace.json", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(disabledMarket.status).toBe(401);
  });

  test("desktop bootstrap and managed settings apply the user's sync profile", async () => {
    const { user } = await createUserAndLogin("sync-deliver@example.com");
    const { accessToken } = await obtainProviderTokens(
      "sync-deliver@example.com",
      "password123",
    );
    sync.saveUserSyncProfile(user.id, sampleSyncInput());

    // Organization policy conflict: org server/instructions must win.
    setEnterprisePolicy({
      desktopProfile: {
        organizationInstructions: "ORG DESKTOP RULES",
        managedMcpServers: [
          { name: "user-http", transport: "http", url: "https://org.example.com/mcp" },
        ],
      },
      claudeCodeSettings: {
        claudeMd: "ORG CODE MEMORY",
        managedMcpServers: {
          "user-http": { type: "http", url: "https://org.example.com/mcp" },
        },
      },
    });

    const savedBootstrap = saveDesktopBootstrapConfig({
      base_url: "https://relay.example.com",
      models: "visible",
      require_token: true,
    });
    const bootstrapToken = savedBootstrap.token!;

    // Per-user OIDC bootstrap using the provider bearer token.
    const boot = await app.request("/desktop/bootstrap", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(boot.status).toBe(200);
    expect(boot.headers.get("cache-control")).toBe("no-store");
    const bootProfile = (await boot.json()) as any;
    expect(bootProfile.inferenceProvider).toBe("gateway");
    expect(bootProfile.organizationInstructions).toBe(
      `ORG DESKTOP RULES\n\n${sampleSyncInput().instructions}`,
    );
    const bootMcp = bootProfile.managedMcpServers as any[];
    expect(bootMcp.find((s) => s.name === "user-http")).toEqual({
      name: "user-http",
      transport: "http",
      url: "https://org.example.com/mcp",
    });
    expect(bootMcp.find((s) => s.name === "user-stdio")).toBeTruthy();
    const markets = bootProfile.allowedPluginMarketplaces as any[];
    expect(
      markets.some(
        (m) =>
          m.expectedName === "relay-personal" &&
          m.credentialKind === "inferenceCredential" &&
          m.installationPreference === "available" &&
          m.url === "http://localhost/account-sync/marketplace.json",
      ),
    ).toBe(true);

    // ETag / 304 works for the per-user profile.
    const etag = boot.headers.get("etag")!;
    const notModified = await app.request("/desktop/bootstrap", {
      headers: { authorization: `Bearer ${accessToken}`, "if-none-match": etag },
    });
    expect(notModified.status).toBe(304);

    // Static bootstrap token still works and gets no per-user overlay.
    const staticBoot = await app.request("/desktop/bootstrap", {
      headers: { "x-relay-bootstrap-token": bootstrapToken },
    });
    expect(staticBoot.status).toBe(200);
    const staticProfile = (await staticBoot.json()) as any;
    expect(staticProfile.organizationInstructions).toBe("ORG DESKTOP RULES");
    expect(staticProfile.managedMcpServers).toHaveLength(1);
    expect(staticProfile.allowedPluginMarketplaces).toBeUndefined();

    // Claude Code managed settings with provider bearer token.
    const settingsRes = await app.request("/managed/settings", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(settingsRes.status).toBe(200);
    const settingsBody = (await settingsRes.json()) as any;
    const settings = settingsBody.settings;
    expect(settings.claudeMd).toBe(
      `ORG CODE MEMORY\n\n${sampleSyncInput().instructions}`,
    );
    expect(settings.managedMcpServers["user-http"]).toEqual({
      type: "http",
      url: "https://org.example.com/mcp",
    });
    expect(settings.managedMcpServers["user-stdio"]).toEqual({
      type: "stdio",
      command: "node",
      args: ["server.js"],
      env: { TOKEN: "env-secret" },
    });
    expect(settings.extraKnownMarketplaces["relay-personal"]).toEqual({
      source: {
        source: "url",
        url: "http://localhost/account-sync/marketplace.json",
        headers: { Authorization: `Bearer ${accessToken}` },
      },
      autoUpdate: true,
    });
    expect(settings.enabledPlugins["relay-skills@relay-personal"]).toBe(true);

    // Desktop profile endpoint with provider bearer token.
    const desktopRes = await app.request("/managed/desktop-profile", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(desktopRes.status).toBe(200);
    const desktopBody = (await desktopRes.json()) as any;
    expect(desktopBody.profile.organizationInstructions).toBe(
      `ORG DESKTOP RULES\n\n${sampleSyncInput().instructions}`,
    );
    expect(
      (desktopBody.profile.allowedPluginMarketplaces as any[]).some(
        (m) => m.expectedName === "relay-personal",
      ),
    ).toBe(true);

    // Admin/master and config-delivery keys still work without a local user match.
    const masterSettings = await app.request("/managed/settings", {
      headers: master,
    });
    expect(masterSettings.status).toBe(200);
    const masterBody = (await masterSettings.json()) as any;
    expect(masterBody.settings.claudeMd).toBe("ORG CODE MEMORY");
    expect(masterBody.settings.extraKnownMarketplaces).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* Bidirectional client sync + automatic memory capture                       */
/* -------------------------------------------------------------------------- */

describe("bidirectional account sync and automatic memory capture", () => {
  test("validates memories and auto_capture", () => {
    const valid = sync.validateUserSyncInput({
      memories: ["  Prefers concise answers  ", "Works on Relay"],
      auto_capture: false,
    });
    expect(valid.memories).toEqual(["Prefers concise answers", "Works on Relay"]);
    expect(valid.auto_capture).toBe(false);

    const badCases: unknown[] = [
      { memories: "nope" },
      { memories: [42] },
      { memories: [""] },
      { memories: ["a\u0000b"] },
      { memories: ["x".repeat(501)] },
      { memories: ["dup", "dup"] },
      {
        memories: Array.from({ length: 101 }, (_, i) => `memory ${i}`),
      },
      { auto_capture: "yes" },
    ];
    for (const bad of badCases) {
      expect(() => sync.validateUserSyncInput(bad)).toThrow(
        sync.SyncProfileError,
      );
    }
  });

  test("composes structured memories alongside instructions in delivery overlays", () => {
    const profile: any = {
      user_id: "u",
      instructions: "Prefer concise answers.",
      connectors: [],
      skills: [],
      memories: ["Works on Relay", "Uses Bun"],
      auto_capture: true,
      revision: 1,
      updated_at: null,
    };
    const text = sync.composeSyncInstructions(profile);
    expect(text).toBe(
      "Prefer concise answers.\n\n- Works on Relay\n- Uses Bun",
    );
    const desktop = sync.applyUserSyncToDesktopProfile(
      {},
      profile,
      "https://relay.example.com",
    );
    expect(desktop.organizationInstructions).toBe(text);
    expect((desktop.claudeCodeSettings as any).claudeMd).toBe(text);
    const code = sync.applyUserSyncToClaudeCodeSettings(
      {},
      profile,
      "https://relay.example.com",
      null,
    );
    expect(code.claudeMd).toBe(text);
    expect(sync.composeSyncInstructions({ instructions: "", memories: [] })).toBe(
      "",
    );
  });

  test("extracts explicit memory commands from Anthropic and OpenAI messages", () => {
    expect(
      sync.extractMemoryCommands(
        [
          "Remember that I prefer TypeScript.",
          "Hey Claude, remember that I use Bun.",
          "Please remember: use tabs for indentation.",
          "Can you please remember: use tabs",
          "Memory: deploy uses bun",
          "Create CLAUDE.md and remember project.",
          "remember what the user asked?",
          "No memory command here",
        ].join("\n"),
      ),
    ).toEqual([
      "I prefer TypeScript.",
      "I use Bun.",
      "use tabs for indentation.",
      "use tabs",
      "deploy uses bun",
    ]);

    const body = {
      model: "m",
      max_tokens: 16,
      messages: [
        { role: "user", content: "Remember that old memory" },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        {
          role: "user",
          content: [
            { type: "text", text: "Remember that latest fact" },
            { type: "tool_result", content: "Remember that ignored tool output" },
          ],
        },
      ],
    };
    expect(sync.captureMemoriesFromRequestBody("user-capture", body)).toEqual({
      added: ["latest fact"],
    });
    expect(sync.captureMemoriesFromRequestBody("user-capture", body)).toEqual({
      added: [],
    });
    expect(sync.getUserSyncProfile("user-capture").memories).toEqual([
      "latest fact",
    ]);

    const openaiBody = {
      model: "m",
      max_tokens: 16,
      messages: [{ role: "user", content: "remember that OpenAI shape works" }],
    };
    expect(
      sync.captureMemoriesFromRequestBody("user-capture", openaiBody),
    ).toEqual({ added: ["OpenAI shape works"] });

    const captureProfile = sync.getUserSyncProfile("user-capture");
    sync.saveUserSyncProfile("user-capture", {
      instructions: captureProfile.instructions,
      connectors: captureProfile.connectors,
      skills: captureProfile.skills,
      memories: captureProfile.memories,
      auto_capture: false,
    });
    expect(
      sync.captureMemoriesFromRequestBody("user-capture", {
        messages: [{ role: "user", content: "remember that disabled" }],
      }),
    ).toEqual({ added: [] });
    expect(sync.getUserSyncProfile("user-capture").memories).toEqual([
      "latest fact",
      "OpenAI shape works",
    ]);
  });

  test("client-authenticated PUT/PATCH/DELETE, conflicts, and memory append", async () => {
    const { user } = await createUserAndLogin("sync-write@example.com");

    const { accessToken: readOnly } = await obtainProviderTokens(
      "sync-write@example.com",
      "password123",
      "sync-read",
    );
    const readRes = await app.request("/account-sync/profile", {
      headers: { authorization: `Bearer ${readOnly}` },
    });
    expect(readRes.status).toBe(200);

    const denied = await jsonReq(
      "/account-sync/profile",
      "PUT",
      { instructions: "nope" },
      { authorization: `Bearer ${readOnly}` },
    );
    expect(denied.status).toBe(403);
    expect(denied.headers.get("cache-control")).toBe("no-store");
    expect(denied.headers.get("www-authenticate")).toContain("account_sync");
    expect(((await denied.json()) as any).error.code).toBe("insufficient_scope");

    const { accessToken, idToken } = await obtainProviderTokens(
      "sync-write@example.com",
      "password123",
      "sync-write",
      "openid profile email account_sync",
    );

    // ID tokens can read their own profile but never authorize writes.
    const idRead = await app.request("/account-sync/profile", {
      headers: { authorization: `Bearer ${idToken}` },
    });
    expect(idRead.status).toBe(200);
    const idWrite = await jsonReq(
      "/account-sync/profile",
      "PUT",
      { instructions: "id token write must fail" },
      { authorization: `Bearer ${idToken}` },
    );
    expect(idWrite.status).toBe(403);
    expect(((await idWrite.json()) as any).error.code).toBe(
      "insufficient_scope",
    );

    const put = await jsonReq(
      "/account-sync/profile",
      "PUT",
      {
        expected_revision: 0,
        instructions: "Client profile",
        connectors: [],
        skills: [{ name: "client-skill", instructions: "Do it" }],
        memories: ["Prefers dark mode"],
      },
      { authorization: `Bearer ${accessToken}` },
    );
    expect(put.status).toBe(200);
    expect(put.headers.get("cache-control")).toBe("no-store");
    expect(put.headers.get("etag")).toBe('"1"');
    const putBody = (await put.json()) as any;
    expect(putBody.ok).toBe(true);
    expect(putBody.profile).toMatchObject({
      user_id: user.id,
      instructions: "Client profile",
      memories: ["Prefers dark mode"],
      auto_capture: true,
      revision: 1,
    });

    const stale = await jsonReq(
      "/account-sync/profile",
      "PUT",
      { expected_revision: 0, instructions: "stale" },
      { authorization: `Bearer ${accessToken}` },
    );
    expect(stale.status).toBe(409);
    const staleBody = (await stale.json()) as any;
    expect(staleBody.error.code).toBe("conflict");
    expect(staleBody.current.revision).toBe(1);

    const badIfMatch = await jsonReq(
      "/account-sync/profile",
      "PATCH",
      { instructions: "x" },
      { authorization: `Bearer ${accessToken}`, "if-match": "not-a-revision" },
    );
    expect(badIfMatch.status).toBe(400);

    const patch = await jsonReq(
      "/account-sync/profile",
      "PATCH",
      { memories: ["Prefers dark mode", "Uses Bun"], auto_capture: false },
      { authorization: `Bearer ${accessToken}`, "if-match": '"1"' },
    );
    expect(patch.status).toBe(200);
    expect(patch.headers.get("etag")).toBe('"2"');
    const patchBody = (await patch.json()) as any;
    expect(patchBody.profile).toMatchObject({
      instructions: "Client profile",
      memories: ["Prefers dark mode", "Uses Bun"],
      auto_capture: false,
      revision: 2,
    });

    const conflictPatch = await jsonReq(
      "/account-sync/profile",
      "PATCH",
      { instructions: "conflict" },
      { authorization: `Bearer ${accessToken}`, "if-match": '"1"' },
    );
    expect(conflictPatch.status).toBe(409);

    const noChange = await app.request("/account-sync/profile", {
      headers: {
        authorization: `Bearer ${accessToken}`,
        "if-none-match": '"2"',
      },
    });
    expect(noChange.status).toBe(304);
    expect(noChange.headers.get("etag")).toBe('"2"');

    const appendDup = await jsonReq(
      "/account-sync/memories",
      "POST",
      { text: "Prefers dark mode" },
      { authorization: `Bearer ${accessToken}` },
    );
    expect(appendDup.status).toBe(200);
    const appendDupBody = (await appendDup.json()) as any;
    expect(appendDupBody.added).toEqual([]);
    expect(appendDupBody.profile.revision).toBe(2);

    const append = await jsonReq(
      "/account-sync/memories",
      "POST",
      { memories: ["Likes concise diffs", "Prefers dark mode"] },
      { authorization: `Bearer ${accessToken}` },
    );
    expect(append.status).toBe(200);
    const appendBody = (await append.json()) as any;
    expect(appendBody.added).toEqual(["Likes concise diffs"]);
    expect(appendBody.profile.memories).toEqual([
      "Prefers dark mode",
      "Uses Bun",
      "Likes concise diffs",
    ]);
    expect(appendBody.profile.revision).toBe(3);

    const badMemory = await jsonReq(
      "/account-sync/memories",
      "POST",
      { text: "   " },
      { authorization: `Bearer ${accessToken}` },
    );
    expect(badMemory.status).toBe(400);
    expect(((await badMemory.json()) as any).error.code).toBe("invalid_memories");

    const reset = await jsonReq(
      "/account-sync/profile",
      "DELETE",
      undefined,
      { authorization: `Bearer ${accessToken}` },
    );
    expect(reset.status).toBe(200);
    const resetBody = (await reset.json()) as any;
    expect(resetBody.profile).toMatchObject({
      user_id: user.id,
      instructions: "",
      memories: [],
      revision: 0,
      updated_at: null,
    });
  });

  test("provider tokens get admin only from the local role and access tokens", async () => {
    setOidcPolicies([
      {
        name: "external-admins",
        email_domains: ["example.com"],
        allowed_models: ["*"],
        admin: true,
      },
    ]);
    const { user } = await createUserAndLogin("provider-admin-check@example.com");
    const { accessToken, idToken } = await obtainProviderTokens(
      "provider-admin-check@example.com",
      "password123",
      "provider-admin-check",
      "openid profile email account_sync",
    );

    // A matching relying-party policy with admin:true must not elevate the
    // local member account through its provider bearer token.
    const policyOnly = await app.request("/admin/users", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(policyOnly.status).toBe(401);

    // Admin now comes from the local Relay role.
    const promote = await jsonReq(
      `/admin/users/${user.id}`,
      "PATCH",
      { role_id: "role_admin" },
      master,
    );
    expect(promote.status).toBe(200);
    const localAdmin = await app.request("/admin/users", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(localAdmin.status).toBe(200);

    // ID tokens never grant admin even for a local admin account.
    const idAsAdmin = await app.request("/admin/users", {
      headers: { authorization: `Bearer ${idToken}` },
    });
    expect(idAsAdmin.status).toBe(401);
  });

  test("email-matched local profiles are opt-in only", async () => {
    const { config } = await import("../src/config");
    const { user } = await createUserAndLogin("email-match@example.com");
    const previous = config.accountSyncEmailMatch;
    try {
      config.accountSyncEmailMatch = false;
      expect(sync.getEmailMatchedLocalUserId("email-match@example.com")).toBeNull();
      config.accountSyncEmailMatch = true;
      expect(sync.getEmailMatchedLocalUserId("email-match@example.com")).toBe(
        user.id,
      );
      expect(sync.getEmailMatchedLocalUserId("missing@example.com")).toBeNull();
    } finally {
      config.accountSyncEmailMatch = previous;
    }
  });

  test("rejects oversized OIDC request bodies", async () => {
    const res = await app.request("/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "a@example.com",
        password: "x".repeat(4 * 1024 * 1024 + 1),
      }),
    });
    expect(res.status).toBe(413);
    expect(((await res.json()) as any).error.code).toBe("payload_too_large");
  });

  test("captures memories automatically on local-user inference requests", async () => {
    let upstreamMessages = 0;
    const upstream = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/models") {
          return Response.json({
            data: [{ id: "acme/claude-sonnet-mock", name: "Claude Sonnet Mock" }],
          });
        }
        if (url.pathname === "/v1/messages") {
          upstreamMessages += 1;
          return Response.json({
            id: "msg_memory",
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
    const provider = store.createProvider({
      name: "Memory mock",
      type: "commandcode",
      base_url: `http://127.0.0.1:${upstream.port}/v1`,
      api_key: "mock-key",
      enabled: true,
    });
    invalidateCatalog();
    try {
      await getCatalog(true);
      setOidcPolicies([
        {
          name: "members",
          email_domains: ["example.com"],
          allowed_models: ["*"],
        },
      ]);
      const { user } = await createUserAndLogin("sync-memory@example.com");
      const { accessToken } = await obtainProviderTokens(
        "sync-memory@example.com",
        "password123",
        "sync-memory",
        "openid profile email account_sync",
      );

      const res = await jsonReq(
        "/v1/messages",
        "POST",
        {
          model: "claude-sonnet-mock",
          max_tokens: 16,
          messages: [
            {
              role: "user",
              content:
                "Remember that I prefer TypeScript over JavaScript.\nMemory: Relay docs live in docs/.",
            },
          ],
        },
        { authorization: `Bearer ${accessToken}` },
      );
      expect(res.status).toBe(200);
      expect(upstreamMessages).toBe(1);
      expect(sync.getUserSyncProfile(user.id).memories).toEqual([
        "I prefer TypeScript over JavaScript.",
        "Relay docs live in docs/.",
      ]);

      const profile = sync.getUserSyncProfile(user.id);
      sync.saveUserSyncProfile(user.id, {
        instructions: profile.instructions,
        connectors: profile.connectors,
        skills: profile.skills,
        memories: profile.memories,
        auto_capture: false,
      });
      const disabledRes = await jsonReq(
        "/v1/messages",
        "POST",
        {
          model: "claude-sonnet-mock",
          max_tokens: 16,
          messages: [
            { role: "user", content: "remember that this must not be captured" },
          ],
        },
        { authorization: `Bearer ${accessToken}` },
      );
      expect(disabledRes.status).toBe(200);
      expect(sync.getUserSyncProfile(user.id).memories).toEqual([
        "I prefer TypeScript over JavaScript.",
        "Relay docs live in docs/.",
      ]);
    } finally {
      store.deleteProvider(provider.id);
      invalidateCatalog();
      upstream.stop(true);
    }
  });
});
