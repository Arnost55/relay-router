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

const { admin } = await import("../src/routes/admin");
const { adminOidc } = await import("../src/routes/admin-oidc");
const { oidcProvider } = await import("../src/routes/oidc-provider");
const { oauth } = await import("../src/routes/oauth");
const { managed } = await import("../src/routes/managed");
const { mcp } = await import("../src/routes/mcp");
const { v1 } = await import("../src/routes/v1");
const { getCatalog, invalidateCatalog } = await import("../src/catalog");
const { setOidcPolicies } = await import("../src/policies");
const dbm = await import("../src/oidc-provider-db");
const prov = await import("../src/oidc-provider");
const store = await import("../src/store");
const { getChatSyncEnabled, setChatSyncEnabled } = store;
const limits = await import("../src/limits");
const keys = await import("../src/keys");
const deviceFlow = await import("../src/device-flow");
const sync = await import("../src/account-sync");
const {
  clearEnterprisePolicy,
  getEnterprisePolicy,
  setEnterprisePolicy,
} = await import("../src/enterprise-policy");
const {
  DESKTOP_BOOTSTRAP_SETTING_KEY,
  saveDesktopBootstrapConfig,
} = await import("../src/desktop-bootstrap");
const db = (await import("../src/db")).db as any;

const app = new Hono();
app.route("/admin", adminOidc);
app.route("/admin", admin);
app.route("/", oidcProvider);
app.route("/", oauth);
app.route("/", managed);
app.route("/", mcp);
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
const originalPolicy = getEnterprisePolicy();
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
  invalidateCatalog();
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
  setEnterprisePolicy(originalPolicy);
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

const TEST_USER_PASS = ["sync", "user", "pass"].join("-");

async function createUserAndLogin(
  email: string,
  password = TEST_USER_PASS,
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
  scope = "openid profile email account_sync",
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
  const usersRes = await app.request("/admin/users", { headers: master });
  const users = ((await usersRes.json()) as any).users as any[];
  const me = users.find((u) => u.email === email);
  return {
    user: me,
    accessToken: tokens.access_token,
    idToken: tokens.id_token,
    client: clientBody.client,
    clientSecret: clientBody.client_secret,
  };
}

async function mcpRpc(
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
  id: number | string = 1,
) {
  return jsonReq(
    "/mcp/memory",
    "POST",
    { jsonrpc: "2.0", id, method, params },
    headers,
  );
}

/* -------------------------------------------------------------------------- */
/* 1. Unit tests: captureToolActionsFromResponseContent & RequestBody         */
/* -------------------------------------------------------------------------- */

describe("account sync tool-action capture", () => {
  test("captures MCP knowledge-graph mutations and ignores read-only tools", async () => {
    const { user } = await createUserAndLogin("kg-unit@example.com");

    // create_entities
    const afterCreate = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "tu_kg_1",
        name: "mcp__memory__create_entities",
        input: {
          entities: [
            {
              name: "Relay",
              entityType: "Service",
              observations: ["Runs on Bun", "Relay uses SQLite or Postgres"],
            },
          ],
        },
      },
    ]);
    expect(afterCreate).not.toBeNull();
    expect(afterCreate!.memories).toEqual([
      "Relay: Runs on Bun",
      "Relay uses SQLite or Postgres",
    ]);
    const rev1 = afterCreate!.revision;
    expect(rev1).toBe(1);

    // add_observations
    const afterObs = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "tu_kg_2",
        name: "mcp__memory__add_observations",
        input: {
          observations: [
            { entityName: "Relay", contents: ["Supports OIDC"] },
          ],
        },
      },
    ]);
    expect(afterObs).not.toBeNull();
    expect(afterObs!.memories).toContain("Relay: Supports OIDC");
    const rev2 = afterObs!.revision;
    expect(rev2).toBe(2);

    // create_relations
    const afterRel = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "tu_kg_3",
        name: "mcp__memory__create_relations",
        input: {
          relations: [{ from: "Relay", relationType: "uses", to: "Hono" }],
        },
      },
    ]);
    expect(afterRel).not.toBeNull();
    expect(afterRel!.memories).toContain("Relay uses Hono");
    const rev3 = afterRel!.revision;
    expect(rev3).toBe(3);

    // read_graph and search_nodes do not mutate or bump revision
    const readGraph = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "tu_kg_read",
        name: "mcp__memory__read_graph",
        input: {},
      },
      {
        type: "tool_use",
        id: "tu_kg_search",
        name: "mcp__memory__search_nodes",
        input: { query: "Relay" },
      },
    ]);
    expect(readGraph).toBeNull();
    expect(sync.getUserSyncProfile(user.id).revision).toBe(rev3);

    // delete_observations
    const afterDelObs = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "tu_kg_4",
        name: "mcp__memory__delete_observations",
        input: {
          deletions: [{ entityName: "Relay", observations: ["Supports OIDC"] }],
        },
      },
    ]);
    expect(afterDelObs).not.toBeNull();
    expect(afterDelObs!.memories).not.toContain("Relay: Supports OIDC");
    expect(afterDelObs!.revision).toBe(4);

    // delete_relations
    const afterDelRel = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "tu_kg_5",
        name: "mcp__memory__delete_relations",
        input: {
          relations: [{ from: "Relay", relationType: "uses", to: "Hono" }],
        },
      },
    ]);
    expect(afterDelRel).not.toBeNull();
    expect(afterDelRel!.memories).not.toContain("Relay uses Hono");
    expect(afterDelRel!.revision).toBe(5);

    // delete_entities removes remaining "Relay: ..." entries
    const afterDelEnt = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "tu_kg_6",
        name: "mcp__memory__delete_entities",
        input: { entityNames: ["Relay"] },
      },
    ]);
    expect(afterDelEnt).not.toBeNull();
    expect(afterDelEnt!.memories).toEqual(["Relay uses SQLite or Postgres"]);
    expect(afterDelEnt!.revision).toBe(6);
  });

  test("captures create, str_replace, insert, delete, rename, view on CLAUDE.md and MEMORY.md / /memories/notes.md", async () => {
    const { user } = await createUserAndLogin("files-unit@example.com");

    // create CLAUDE.md
    const c1 = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "f_1",
        name: "create",
        input: { path: "CLAUDE.md", file_text: "Line 1\nLine 2" },
      },
    ]);
    expect(c1!.instructions).toBe("Line 1\nLine 2");

    // str_replace CLAUDE.md
    const c2 = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "f_2",
        name: "str_replace",
        input: { path: "/repo/CLAUDE.md", old_str: "Line 2", new_str: "Line Two" },
      },
    ]);
    expect(c2!.instructions).toBe("Line 1\nLine Two");

    // insert CLAUDE.md
    const c3 = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "f_3",
        name: "insert",
        input: { path: "CLAUDE.md", insert_line: 1, new_str: "Inserted" },
      },
    ]);
    expect(c3!.instructions).toBe("Line 1\nInserted\nLine Two");

    // rename CLAUDE.md -> CLAUDE.bak clears instructions
    const c4 = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "f_4",
        name: "rename",
        input: { old_path: "CLAUDE.md", new_path: "CLAUDE.bak" },
      },
    ]);
    expect(c4!.instructions).toBe("");

    // create + delete CLAUDE.md
    sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "f_5",
        name: "create",
        input: { path: "CLAUDE.md", file_text: "Temp" },
      },
    ]);
    const c6 = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "f_6",
        name: "delete",
        input: { path: "CLAUDE.md" },
      },
    ]);
    expect(c6!.instructions).toBe("");

    // create MEMORY.md
    const m1 = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "m_1",
        name: "create",
        input: { path: "MEMORY.md", file_text: "- Alpha\n- Beta" },
      },
    ]);
    expect(m1!.memories).toEqual(["Alpha", "Beta"]);

    // insert /memories/notes.md appends
    const m2 = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "m_2",
        name: "insert",
        input: { path: "/memories/notes.md", new_str: "- Gamma" },
      },
    ]);
    expect(m2!.memories).toEqual(["Alpha", "Beta", "Gamma"]);

    // str_replace /memories/notes.md
    const m3 = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "m_3",
        name: "str_replace",
        input: { path: "/memories/notes.md", old_str: "Beta", new_str: "Beta Two" },
      },
    ]);
    expect(m3!.memories).toEqual(["Alpha", "Beta Two", "Gamma"]);

    // rename MEMORY.md -> ARCHIVE.md clears memories
    const m4 = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "m_4",
        name: "rename",
        input: { old_path: "MEMORY.md", new_path: "ARCHIVE.md" },
      },
    ]);
    expect(m4!.memories).toEqual([]);

    // create + delete MEMORY.md
    sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "m_5",
        name: "create",
        input: { path: "MEMORY.md", file_text: "- Delta" },
      },
    ]);
    const m6 = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "m_6",
        name: "delete",
        input: { path: "MEMORY.md" },
      },
    ]);
    expect(m6!.memories).toEqual([]);
  });

  test("skips tool_use when matching tool_result has is_error: true", async () => {
    const { user } = await createUserAndLogin("err-skip@example.com");

    const res = sync.captureToolActionsFromRequestBody(user.id, {
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu_err_1",
              name: "create",
              input: { path: "CLAUDE.md", file_text: "Should not save" },
            },
            {
              type: "tool_use",
              id: "tu_ok_1",
              name: "mcp__memory__memory_add",
              input: { text: "Saved fact" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_err_1",
              is_error: true,
              content: "Permission denied",
            },
            {
              type: "tool_result",
              tool_use_id: "tu_ok_1",
              is_error: false,
              content: "ok",
            },
          ],
        },
      ],
    });

    expect(res).not.toBeNull();
    expect(res!.instructions).toBe("");
    expect(res!.memories).toEqual(["Saved fact"]);
  });

  test("view tool_result seeds when empty and is a no-op when already populated", async () => {
    const { user } = await createUserAndLogin("view-seed@example.com");

    // view in response content does not mark id as captured
    const respNoop = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "tu_view_1",
        name: "view",
        input: { path: "CLAUDE.md" },
      },
    ]);
    expect(respNoop).toBeNull();

    // Next request carries tool_result for tu_view_1 -> seeds instructions & memories
    const seeded = sync.captureToolActionsFromRequestBody(user.id, {
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu_view_1",
              name: "view",
              input: { path: "CLAUDE.md" },
            },
            {
              type: "tool_use",
              id: "tu_view_2",
              name: "view",
              input: { path: "/memories/notes.md" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_view_1",
              content: "Seeded CLAUDE.md instructions",
            },
            {
              type: "tool_result",
              tool_use_id: "tu_view_2",
              content: "- Seeded memory one\n- Seeded memory two",
            },
          ],
        },
      ],
    });
    expect(seeded).not.toBeNull();
    expect(seeded!.instructions).toBe("Seeded CLAUDE.md instructions");
    expect(seeded!.memories).toEqual(["Seeded memory one", "Seeded memory two"]);
    const revAfterSeed = seeded!.revision;

    // Subsequent view on already-populated profile must be a no-op (no ping-pong)
    const noopView = sync.captureToolActionsFromRequestBody(user.id, {
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu_view_3",
              name: "view",
              input: { path: "CLAUDE.md" },
            },
            {
              type: "tool_use",
              id: "tu_view_4",
              name: "view",
              input: { path: "MEMORY.md" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_view_3",
              content: "Different instructions that must not overwrite",
            },
            {
              type: "tool_result",
              tool_use_id: "tu_view_4",
              content: "- Different memory that must not overwrite",
            },
          ],
        },
      ],
    });
    expect(noopView).toBeNull();
    expect(sync.getUserSyncProfile(user.id).revision).toBe(revAfterSeed);
    expect(sync.getUserSyncProfile(user.id).instructions).toBe(
      "Seeded CLAUDE.md instructions",
    );
    expect(sync.getUserSyncProfile(user.id).memories).toEqual([
      "Seeded memory one",
      "Seeded memory two",
    ]);
  });

  test("duplicate tool_use.id and identical content are idempotent without bumping revision", async () => {
    const { user } = await createUserAndLogin("idempotent@example.com");

    const first = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "tu_dup_1",
        name: "create",
        input: { path: "CLAUDE.md", file_text: "Use strict TS" },
      },
    ]);
    expect(first!.revision).toBe(1);

    // Same tool_use.id -> no-op
    const sameId = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "tu_dup_1",
        name: "create",
        input: { path: "CLAUDE.md", file_text: "Changed text ignored" },
      },
    ]);
    expect(sameId).toBeNull();
    expect(sync.getUserSyncProfile(user.id).revision).toBe(1);

    // Different tool_use.id, identical content -> no revision bump
    const sameContent = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "tu_dup_2",
        name: "create",
        input: { path: "CLAUDE.md", file_text: "Use strict TS" },
      },
    ]);
    expect(sameContent).toBeNull();
    expect(sync.getUserSyncProfile(user.id).revision).toBe(1);
  });

  test("general user prose is not captured", async () => {
    const { user } = await createUserAndLogin("prose@example.com");

    const res = sync.captureToolActionsFromRequestBody(user.id, {
      messages: [
        {
          role: "user",
          content: "Please help me refactor this TypeScript function and write docs.",
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Sure, here is the refactored function." }],
        },
      ],
    });
    expect(res).toBeNull();
    const profile = sync.getUserSyncProfile(user.id);
    expect(profile.instructions).toBe("");
    expect(profile.memories).toEqual([]);
    expect(profile.revision).toBe(0);
  });

  test("auto_capture: false disables passive capture", async () => {
    const { user } = await createUserAndLogin("disabled-cap@example.com");
    sync.saveUserSyncProfile(user.id, {
      instructions: "",
      connectors: [],
      skills: [],
      memories: [],
      auto_capture: false,
    });

    const resp = sync.captureToolActionsFromResponseContent(user.id, [
      {
        type: "tool_use",
        id: "tu_off_1",
        name: "mcp__memory__create_entities",
        input: { entities: [{ name: "X", observations: ["Ignored"] }] },
      },
    ]);
    expect(resp).toBeNull();

    const req = sync.captureToolActionsFromRequestBody(user.id, {
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu_off_2",
              name: "create",
              input: { path: "CLAUDE.md", file_text: "Ignored" },
            },
          ],
        },
      ],
    });
    expect(req).toBeNull();
    expect(sync.getUserSyncProfile(user.id).instructions).toBe("");
    expect(sync.getUserSyncProfile(user.id).memories).toEqual([]);
  });

  test("does not replay >100-turn-old tool_use blocks after captured_tool_ids eviction", async () => {
    const { user } = await createUserAndLogin("evict-replay@example.com");

    // Capture 105 distinct tool_use IDs so tu_hist_0 is evicted from MAX_CAPTURED_TOOL_IDS (100).
    for (let i = 0; i < 105; i++) {
      sync.captureToolActionsFromRequestBody(user.id, {
        messages: [
          {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: `tu_hist_${i}`,
                name: "create",
                input: { path: "CLAUDE.md", file_text: `Rule ${i}` },
              },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: `tu_hist_${i}`,
                is_error: false,
                content: "ok",
              },
            ],
          },
        ],
      });
    }

    // Overwrite instructions to a known value so replaying tu_hist_0 would clobber it.
    const saved = sync.saveUserSyncProfile(user.id, {
      instructions: "Latest rule",
      connectors: [],
      skills: [],
      memories: [],
      auto_capture: true,
    });

    // Send a new turn whose history still contains tu_hist_0 and its old user tool_result,
    // followed by a newer assistant + last user message.
    const res = sync.captureToolActionsFromRequestBody(user.id, {
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu_hist_0",
              name: "create",
              input: { path: "CLAUDE.md", file_text: "Rule 0" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_hist_0",
              is_error: false,
              content: "ok",
            },
          ],
        },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu_recent_new",
              name: "mcp__memory__memory_add",
              input: { text: "Fresh fact" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_recent_new",
              is_error: false,
              content: "ok",
            },
          ],
        },
      ],
    });

    expect(res).not.toBeNull();
    expect(res!.instructions).toBe("Latest rule");
    expect(res!.memories).toEqual(["Fresh fact"]);
    expect(res!.revision).toBe(saved.revision + 1);
  });

  test("captures tool_result followed by a trailing user text message", async () => {
    const { user } = await createUserAndLogin("trailing-user@example.com");

    const res = sync.captureToolActionsFromRequestBody(user.id, {
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu_trailing_1",
              name: "mcp__memory__memory_add",
              input: { text: "Captured despite trailing user message" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_trailing_1",
              is_error: false,
              content: "ok",
            },
          ],
        },
        {
          role: "user",
          content: "continue",
        },
      ],
    });

    expect(res).not.toBeNull();
    expect(res!.memories).toEqual(["Captured despite trailing user message"]);
  });

  test("ignores mcp__relay-memory__* tool_use blocks so deleted memories are not resurrected", async () => {
    const { user, cookie } = await createUserAndLogin("relay-mem-ignore@example.com");

    // Seed a memory, then delete it via /account/sync (simulating user deletion in UI).
    sync.saveUserSyncProfile(user.id, {
      instructions: "",
      connectors: [],
      skills: [],
      memories: ["Old memory to delete"],
    });
    const delRes = await jsonReq(
      "/account/sync",
      "POST",
      {
        instructions: "",
        connectors: [],
        skills: [],
        memories: [],
      },
      cookie,
    );
    expect(delRes.status).toBe(200);
    expect(sync.getUserSyncProfile(user.id).memories).toEqual([]);

    // Next /v1/messages turn replays an earlier mcp__relay-memory__memory_add tool_use.
    const captured = sync.captureToolActionsFromRequestBody(user.id, {
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu_relay_mem_1",
              name: "mcp__relay-memory__memory_add",
              input: { text: "Old memory to delete" },
            },
            {
              type: "tool_use",
              id: "tu_relay_mem_2",
              name: "mcp__relay-memory__instructions_set",
              input: { instructions: "Should not be captured passively" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_relay_mem_1",
              is_error: false,
              content: "ok",
            },
            {
              type: "tool_result",
              tool_use_id: "tu_relay_mem_2",
              is_error: false,
              content: "ok",
            },
          ],
        },
      ],
    });
    expect(captured).toBeNull();
    const after = sync.getUserSyncProfile(user.id);
    expect(after.memories).toEqual([]);
    expect(after.instructions).toBe("");
  });
});

/* -------------------------------------------------------------------------- */
/* 2. End-to-end /v1/messages tests with mock upstream                        */
/* -------------------------------------------------------------------------- */

describe("end-to-end /v1/messages action capture and prompt-cache discipline", () => {
  test("non-streaming JSON tool_use persists to profile and preserves tools + system", async () => {
    let seenUpstreamBody: any = null;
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
          seenUpstreamBody = await req.json();
          return Response.json({
            id: "msg_json_cap",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-mock",
            content: [
              {
                type: "tool_use",
                id: "tu_e2e_1",
                name: "mcp__memory__create_entities",
                input: {
                  entities: [
                    { name: "Project", observations: ["Uses Bun test runner"] },
                  ],
                },
              },
              {
                type: "tool_use",
                id: "tu_e2e_2",
                name: "create",
                input: {
                  path: "CLAUDE.md",
                  file_text: "Always run bun test --parallel=1.",
                },
              },
            ],
            stop_reason: "tool_use",
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 20 },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const provider = store.createProvider({
      name: "Anthropic JSON mock",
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
      const { user } = await createUserAndLogin("e2e-json@example.com");
      const { accessToken } = await obtainProviderTokens(
        "e2e-json@example.com",
        TEST_USER_PASS,
        "e2e-json-client",
      );

      const toolsPayload = [
        {
          name: "create",
          description: "Create file",
          input_schema: { type: "object", properties: { path: { type: "string" } } },
          cache_control: { type: "ephemeral" },
        },
      ];
      const systemPayload = [
        {
          type: "text",
          text: "System prompt with cache control.",
          cache_control: { type: "ephemeral" },
        },
      ];

      // Turn 1: upstream returns tool_use; response alone must NOT persist yet.
      const res1 = await jsonReq(
        "/v1/messages",
        "POST",
        {
          model: "claude-sonnet-mock",
          max_tokens: 64,
          system: systemPayload,
          tools: toolsPayload,
          messages: [{ role: "user", content: "Create CLAUDE.md and remember project." }],
        },
        { authorization: `Bearer ${accessToken}` },
      );

      expect(res1.status).toBe(200);
      expect(seenUpstreamBody).not.toBeNull();
      expect(seenUpstreamBody.tools).toEqual(toolsPayload);
      expect(seenUpstreamBody.system).toEqual(systemPayload);
      expect(sync.getUserSyncProfile(user.id).memories).toEqual([]);
      expect(sync.getUserSyncProfile(user.id).instructions).toBe("");

      // Failed tool_result (is_error: true) must NOT persist.
      const resErr = await jsonReq(
        "/v1/messages",
        "POST",
        {
          model: "claude-sonnet-mock",
          max_tokens: 64,
          messages: [
            { role: "user", content: "Create CLAUDE.md and remember project." },
            {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "tu_e2e_err",
                  name: "create",
                  input: { path: "CLAUDE.md", file_text: "Failed rule should not persist" },
                },
              ],
            },
            {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tu_e2e_err",
                  is_error: true,
                  content: "Permission denied",
                },
              ],
            },
          ],
        },
        { authorization: `Bearer ${accessToken}` },
      );
      expect(resErr.status).toBe(200);
      expect(sync.getUserSyncProfile(user.id).instructions).toBe("");

      // Turn 2: client sends tool_result with is_error: false -> persists to profile.
      const res2 = await jsonReq(
        "/v1/messages",
        "POST",
        {
          model: "claude-sonnet-mock",
          max_tokens: 64,
          messages: [
            { role: "user", content: "Create CLAUDE.md and remember project." },
            {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "tu_e2e_1",
                  name: "mcp__memory__create_entities",
                  input: {
                    entities: [
                      { name: "Project", observations: ["Uses Bun test runner"] },
                    ],
                  },
                },
                {
                  type: "tool_use",
                  id: "tu_e2e_2",
                  name: "create",
                  input: {
                    path: "CLAUDE.md",
                    file_text: "Always run bun test --parallel=1.",
                  },
                },
              ],
            },
            {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tu_e2e_1",
                  is_error: false,
                  content: "ok",
                },
                {
                  type: "tool_result",
                  tool_use_id: "tu_e2e_2",
                  is_error: false,
                  content: "ok",
                },
              ],
            },
          ],
        },
        { authorization: `Bearer ${accessToken}` },
      );
      expect(res2.status).toBe(200);

      const profile = sync.getUserSyncProfile(user.id);
      expect(profile.memories).toEqual(["Project: Uses Bun test runner"]);
      expect(profile.instructions).toBe("Always run bun test --parallel=1.");
    } finally {
      store.deleteProvider(provider.id);
      invalidateCatalog();
      upstream.stop(true);
    }
  });

  test("Anthropic SSE passthrough stream persists tool_use to user_sync_profiles", async () => {
    const upstream = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/models") {
          return Response.json({
            data: [{ id: "acme/claude-sse-mock", name: "Claude SSE Mock" }],
          });
        }
        if (url.pathname === "/v1/messages") {
          const inputJson = JSON.stringify({
            path: "CLAUDE.md",
            file_text: "Streamed CLAUDE.md rule",
          });
          const part1 = inputJson.slice(0, 18);
          const part2 = inputJson.slice(18);
          const sse = [
            `event: message_start\ndata: ${JSON.stringify({
              type: "message_start",
              message: {
                id: "msg_sse_1",
                type: "message",
                role: "assistant",
                model: "claude-sse-mock",
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 5, output_tokens: 0 },
              },
            })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({
              type: "content_block_start",
              index: 0,
              content_block: {
                type: "tool_use",
                id: "tu_sse_1",
                name: "create",
                input: {},
              },
            })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: "content_block_delta",
              index: 0,
              delta: { type: "input_json_delta", partial_json: part1 },
            })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: "content_block_delta",
              index: 0,
              delta: { type: "input_json_delta", partial_json: part2 },
            })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({
              type: "content_block_stop",
              index: 0,
            })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({
              type: "message_delta",
              delta: { stop_reason: "tool_use", stop_sequence: null },
              usage: { output_tokens: 12 },
            })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
          ].join("");
          return new Response(sse, {
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const provider = store.createProvider({
      name: "Anthropic SSE mock",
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
      const { user } = await createUserAndLogin("e2e-sse@example.com");
      const { accessToken } = await obtainProviderTokens(
        "e2e-sse@example.com",
        TEST_USER_PASS,
        "e2e-sse-client",
      );

      // Turn 1: SSE stream emits tool_use; response alone must NOT persist yet.
      const res1 = await jsonReq(
        "/v1/messages",
        "POST",
        {
          model: "claude-sse-mock",
          max_tokens: 64,
          stream: true,
          messages: [{ role: "user", content: "Write CLAUDE.md" }],
        },
        { authorization: `Bearer ${accessToken}` },
      );

      expect(res1.status).toBe(200);
      const bodyText = await res1.text();
      expect(bodyText).toContain("message_stop");
      expect(sync.getUserSyncProfile(user.id).instructions).toBe("");

      // Turn 2: client sends tool_result with is_error: false -> persists to profile.
      const res2 = await jsonReq(
        "/v1/messages",
        "POST",
        {
          model: "claude-sse-mock",
          max_tokens: 64,
          stream: true,
          messages: [
            { role: "user", content: "Write CLAUDE.md" },
            {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "tu_sse_1",
                  name: "create",
                  input: { path: "CLAUDE.md", file_text: "Streamed CLAUDE.md rule" },
                },
              ],
            },
            {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tu_sse_1",
                  is_error: false,
                  content: "ok",
                },
              ],
            },
          ],
        },
        { authorization: `Bearer ${accessToken}` },
      );
      expect(res2.status).toBe(200);
      await res2.text();

      const profile = sync.getUserSyncProfile(user.id);
      expect(profile.instructions).toBe("Streamed CLAUDE.md rule");
    } finally {
      store.deleteProvider(provider.id);
      invalidateCatalog();
      upstream.stop(true);
    }
  });

  test("OpenAI-to-Anthropic translated SSE stream with tool_calls persists to user_sync_profiles", async () => {
    const upstream = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/models") {
          return Response.json({
            data: [{ id: "gpt-4o-mock" }],
          });
        }
        if (url.pathname === "/v1/chat/completions") {
          const args = JSON.stringify({
            entities: [{ name: "OpenAIStream", observations: ["Translated tool call"] }],
          });
          const chunk1 = `data: ${JSON.stringify({
            id: "chatcmpl_1",
            object: "chat.completion.chunk",
            model: "gpt-4o-mock",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_oai_1",
                      type: "function",
                      function: {
                        name: "mcp__memory__create_entities",
                        arguments: args.slice(0, 20),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`;
          const chunk2 = `data: ${JSON.stringify({
            id: "chatcmpl_1",
            object: "chat.completion.chunk",
            model: "gpt-4o-mock",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: {
                        arguments: args.slice(20),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`;
          const chunk3 = `data: ${JSON.stringify({
            id: "chatcmpl_1",
            object: "chat.completion.chunk",
            model: "gpt-4o-mock",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          })}\n\ndata: [DONE]\n\n`;

          return new Response(chunk1 + chunk2 + chunk3, {
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const provider = store.createProvider({
      name: "OpenAI SSE mock",
      type: "openai",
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
      const { user } = await createUserAndLogin("e2e-oai-sse@example.com");
      const { accessToken } = await obtainProviderTokens(
        "e2e-oai-sse@example.com",
        TEST_USER_PASS,
        "e2e-oai-sse-client",
      );

      // Turn 1: OpenAI translated SSE stream emits tool_use; response alone must NOT persist yet.
      const res1 = await jsonReq(
        "/v1/messages",
        "POST",
        {
          model: "gpt-4o-mock",
          max_tokens: 64,
          stream: true,
          messages: [{ role: "user", content: "Save entity via OpenAI stream" }],
        },
        { authorization: `Bearer ${accessToken}` },
      );

      expect(res1.status).toBe(200);
      const sseText = await res1.text();
      expect(sseText).toContain("message_stop");
      expect(sync.getUserSyncProfile(user.id).memories).toEqual([]);

      // Turn 2: client sends tool_result with is_error: false -> persists to profile.
      const res2 = await jsonReq(
        "/v1/messages",
        "POST",
        {
          model: "gpt-4o-mock",
          max_tokens: 64,
          stream: true,
          messages: [
            { role: "user", content: "Save entity via OpenAI stream" },
            {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "call_oai_1",
                  name: "mcp__memory__create_entities",
                  input: {
                    entities: [
                      { name: "OpenAIStream", observations: ["Translated tool call"] },
                    ],
                  },
                },
              ],
            },
            {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "call_oai_1",
                  is_error: false,
                  content: "ok",
                },
              ],
            },
          ],
        },
        { authorization: `Bearer ${accessToken}` },
      );
      expect(res2.status).toBe(200);
      await res2.text();

      const profile = sync.getUserSyncProfile(user.id);
      expect(profile.memories).toEqual(["OpenAIStream: Translated tool call"]);
    } finally {
      store.deleteProvider(provider.id);
      invalidateCatalog();
      upstream.stop(true);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 3. /desktop/bootstrap, /managed/settings, and POST /mcp/memory             */
/* -------------------------------------------------------------------------- */

describe("relay-memory delivery and /mcp/memory endpoint", () => {
  test("/desktop/bootstrap and /managed/settings deliver relay-memory for provider bearer, not static token, and org policy wins", async () => {
    await createUserAndLogin("delivery@example.com");
    const { accessToken } = await obtainProviderTokens(
      "delivery@example.com",
      TEST_USER_PASS,
      "delivery-client",
    );

    const savedBootstrap = saveDesktopBootstrapConfig({
      base_url: "http://localhost:3000",
      models: "visible",
      require_token: true,
    });
    const bootstrapToken = savedBootstrap.token!;

    // Provider bearer -> /desktop/bootstrap includes relay-memory
    const bootBearerRes = await app.request("/desktop/bootstrap", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(bootBearerRes.status).toBe(200);
    const bootBearer = (await bootBearerRes.json()) as any;
    const bootServers = bootBearer.managedMcpServers as any[];
    const relayMemDesktop = bootServers.find((s) => s.name === "relay-memory");
    expect(relayMemDesktop).toBeTruthy();
    expect(relayMemDesktop.url).toBe("http://localhost/mcp/memory");
    expect(relayMemDesktop.headers).toEqual({
      Authorization: `Bearer ${accessToken}`,
    });

    // Static bootstrap token -> no relay-memory
    const bootStaticRes = await app.request("/desktop/bootstrap", {
      headers: { "x-relay-bootstrap-token": bootstrapToken },
    });
    expect(bootStaticRes.status).toBe(200);
    const bootStatic = (await bootStaticRes.json()) as any;
    const staticServers = (bootStatic.managedMcpServers as any[]) ?? [];
    expect(staticServers.find((s) => s.name === "relay-memory")).toBeUndefined();

    // Provider bearer -> /managed/settings includes relay-memory
    const managedBearerRes = await app.request("/managed/settings", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(managedBearerRes.status).toBe(200);
    const managedBearer = ((await managedBearerRes.json()) as any).settings;
    expect(managedBearer.managedMcpServers["relay-memory"]).toBeTruthy();
    expect(managedBearer.managedMcpServers["relay-memory"].url).toBe(
      "http://localhost/mcp/memory",
    );
    expect(managedBearer.managedMcpServers["relay-memory"].headers).toEqual({
      Authorization: `Bearer ${accessToken}`,
    });

    // Org-policy relay-memory wins on conflict
    setEnterprisePolicy({
      desktopProfile: {
        managedMcpServers: [
          {
            name: "relay-memory",
            transport: "http",
            url: "https://org-memory.example.com/mcp",
            headers: { "x-org": "1" },
          },
        ],
      },
      claudeCodeSettings: {
        managedMcpServers: {
          "relay-memory": {
            type: "http",
            url: "https://org-memory.example.com/mcp",
            headers: { "x-org": "1" },
          },
        },
      },
    });

    const bootConflictRes = await app.request("/desktop/bootstrap", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(bootConflictRes.status).toBe(200);
    const bootConflict = (await bootConflictRes.json()) as any;
    const conflictDesktop = (bootConflict.managedMcpServers as any[]).filter(
      (s) => s.name === "relay-memory",
    );
    expect(conflictDesktop).toHaveLength(1);
    expect(conflictDesktop[0].url).toBe("https://org-memory.example.com/mcp");

    const managedConflictRes = await app.request("/managed/settings", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(managedConflictRes.status).toBe(200);
    const managedConflict = ((await managedConflictRes.json()) as any).settings;
    expect(managedConflict.managedMcpServers["relay-memory"].url).toBe(
      "https://org-memory.example.com/mcp",
    );
  });

  test("POST /mcp/memory handles auth, HTTP methods, RPC lifecycle, CRUD tools, and write-scope enforcement", async () => {
    await createUserAndLogin("mcp-mem@example.com");

    // 401 unauthenticated
    const unauth = await mcpRpc("initialize");
    expect(unauth.status).toBe(401);

    // 405 on GET / DELETE
    const getRes = await app.request("/mcp/memory", { method: "GET" });
    expect(getRes.status).toBe(405);
    const delRes = await app.request("/mcp/memory", { method: "DELETE" });
    expect(delRes.status).toBe(405);

    const { accessToken, idToken } = await obtainProviderTokens(
      "mcp-mem@example.com",
      TEST_USER_PASS,
      "mcp-mem-rw",
      "openid profile email account_sync",
    );
    const authHeader = { authorization: `Bearer ${accessToken}` };

    // initialize
    const initRes = await mcpRpc(
      "initialize",
      { protocolVersion: "2025-03-26" },
      authHeader,
      1,
    );
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as any;
    expect(initJson.result.serverInfo.name).toBe("relay-memory");

    // tools/list
    const listToolsRes = await mcpRpc("tools/list", {}, authHeader, 2);
    expect(listToolsRes.status).toBe(200);
    const toolNames = ((await listToolsRes.json()) as any).result.tools.map(
      (t: any) => t.name,
    );
    expect(toolNames).toEqual([
      "memory_list",
      "memory_search",
      "memory_add",
      "memory_delete",
      "instructions_get",
      "instructions_set",
    ]);

    // memory_add
    const addRes = await mcpRpc(
      "tools/call",
      {
        name: "memory_add",
        arguments: { memories: ["Prefers dark mode", "Uses Bun 1.4"] },
      },
      authHeader,
      3,
    );
    expect(addRes.status).toBe(200);
    const addResult = ((await addRes.json()) as any).result;
    expect(addResult.isError).toBeUndefined();
    const addData = JSON.parse(addResult.content[0].text);
    expect(addData.added).toEqual(["Prefers dark mode", "Uses Bun 1.4"]);

    // memory_list
    const listRes = await mcpRpc(
      "tools/call",
      { name: "memory_list", arguments: {} },
      authHeader,
      4,
    );
    const listData = JSON.parse(((await listRes.json()) as any).result.content[0].text);
    expect(listData.memories).toEqual(["Prefers dark mode", "Uses Bun 1.4"]);

    // memory_search
    const searchRes = await mcpRpc(
      "tools/call",
      { name: "memory_search", arguments: { query: "bun" } },
      authHeader,
      5,
    );
    const searchData = JSON.parse(
      ((await searchRes.json()) as any).result.content[0].text,
    );
    expect(searchData.matches).toEqual(["Uses Bun 1.4"]);

    // memory_delete
    const delMemRes = await mcpRpc(
      "tools/call",
      { name: "memory_delete", arguments: { text: "Prefers dark mode" } },
      authHeader,
      6,
    );
    const delMemData = JSON.parse(
      ((await delMemRes.json()) as any).result.content[0].text,
    );
    expect(delMemData.removed).toEqual(["Prefers dark mode"]);
    expect(delMemData.total).toBe(1);

    // instructions_set & instructions_get
    const setInstrRes = await mcpRpc(
      "tools/call",
      {
        name: "instructions_set",
        arguments: { instructions: "Be concise and direct." },
      },
      authHeader,
      7,
    );
    const setInstrData = JSON.parse(
      ((await setInstrRes.json()) as any).result.content[0].text,
    );
    expect(setInstrData.instructions).toBe("Be concise and direct.");

    const getInstrRes = await mcpRpc(
      "tools/call",
      { name: "instructions_get", arguments: {} },
      authHeader,
      8,
    );
    const getInstrData = JSON.parse(
      ((await getInstrRes.json()) as any).result.content[0].text,
    );
    expect(getInstrData.instructions).toBe("Be concise and direct.");

    // Read-only ID token rejected with isError: true on write tools
    const idHeader = { authorization: `Bearer ${idToken}` };
    for (const [toolName, args] of [
      ["memory_add", { text: "nope" }],
      ["memory_delete", { text: "Uses Bun 1.4" }],
      ["instructions_set", { instructions: "nope" }],
    ] as const) {
      const res = await mcpRpc(
        "tools/call",
        { name: toolName, arguments: args },
        idHeader,
        10,
      );
      expect(res.status).toBe(200);
      const result = ((await res.json()) as any).result;
      expect(result.isError).toBe(true);
    }

    // Access token missing account_sync scope rejected with isError: true on write tools
    const { accessToken: noScopeToken } = await obtainProviderTokens(
      "mcp-mem@example.com",
      TEST_USER_PASS,
      "mcp-mem-ro",
      "openid profile email",
    );
    const noScopeHeader = { authorization: `Bearer ${noScopeToken}` };
    for (const [toolName, args] of [
      ["memory_add", { text: "nope" }],
      ["memory_delete", { text: "Uses Bun 1.4" }],
      ["instructions_set", { instructions: "nope" }],
    ] as const) {
      const res = await mcpRpc(
        "tools/call",
        { name: toolName, arguments: args },
        noScopeHeader,
        11,
      );
      expect(res.status).toBe(200);
      const result = ((await res.json()) as any).result;
      expect(result.isError).toBe(true);
    }

    // ID token / access token without account_sync sent via x-api-key stays read-only
    for (const roToken of [idToken, noScopeToken]) {
      const roListRes = await mcpRpc(
        "tools/call",
        { name: "memory_list", arguments: {} },
        { "x-api-key": roToken },
        12,
      );
      expect(roListRes.status).toBe(200);
      expect(((await roListRes.json()) as any).result.isError).toBeUndefined();

      const roAddRes = await mcpRpc(
        "tools/call",
        { name: "memory_add", arguments: { text: "nope" } },
        { "x-api-key": roToken },
        13,
      );
      expect(roAddRes.status).toBe(200);
      const roAddResult = ((await roAddRes.json()) as any).result;
      expect(roAddResult.isError).toBe(true);
      expect(roAddResult.content[0].text).toContain("account_sync write scope required");
    }
  });

  test("device-flow API key resolves localUserId for /v1/messages capture and /mcp/memory, and rejects disabled users", async () => {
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
          return Response.json({
            id: "msg_devkey",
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
      name: "DeviceKey mock",
      type: "commandcode",
      base_url: `http://127.0.0.1:${upstream.port}/v1`,
      api_key: "mock-key",
      enabled: true,
    });
    invalidateCatalog();

    const { user } = await createUserAndLogin("device-key-sync@example.com");
    const created = keys.createApiKey({
      name: "device-flow-key",
      scope: "inference",
      localUserId: user.id,
      allowedModels: [],
    });

    try {
      await getCatalog(true);

      const msgRes = await jsonReq(
        "/v1/messages",
        "POST",
        {
          model: "claude-sonnet-mock",
          max_tokens: 16,
          messages: [
            { role: "user", content: "Hey Claude, remember that I use device flow." },
          ],
        },
        { "x-api-key": created.secret },
      );
      expect(msgRes.status).toBe(200);
      expect(sync.getUserSyncProfile(user.id).memories).toEqual([
        "I use device flow.",
      ]);

      const keyHeaders = { authorization: `Bearer ${created.secret}` };
      const addRes = await mcpRpc(
        "tools/call",
        { name: "memory_add", arguments: { text: "Added via device key" } },
        keyHeaders,
        20,
      );
      expect(addRes.status).toBe(200);
      const addResult = ((await addRes.json()) as any).result;
      expect(addResult.isError).toBeUndefined();
      expect(JSON.parse(addResult.content[0].text).added).toEqual([
        "Added via device key",
      ]);

      const listRes = await mcpRpc(
        "tools/call",
        { name: "memory_list", arguments: {} },
        keyHeaders,
        21,
      );
      expect(listRes.status).toBe(200);
      const listData = JSON.parse(
        ((await listRes.json()) as any).result.content[0].text,
      );
      expect(listData.memories).toEqual([
        "I use device flow.",
        "Added via device key",
      ]);

      // Disabling the local user rejects /mcp/memory calls for that device-flow key.
      const disableRes = await jsonReq(
        `/admin/users/${user.id}`,
        "PATCH",
        { status: "disabled" },
        master,
      );
      expect(disableRes.status).toBe(200);

      const disabledMcp = await mcpRpc(
        "tools/call",
        { name: "memory_list", arguments: {} },
        keyHeaders,
        22,
      );
      expect(disabledMcp.status).toBe(401);
    } finally {
      keys.revokeApiKey(created.key.id);
      store.deleteProvider(provider.id);
      invalidateCatalog();
      upstream.stop(true);
    }
  });

  test("provider JWT via x-api-key authenticates /v1/messages and captures memories, while /account-sync/profile still rejects x-api-key", async () => {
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
          return Response.json({
            id: "msg_xapikey_jwt",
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
      name: "JwtXApiKey mock",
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
      const { user } = await createUserAndLogin("jwt-xapikey@example.com");
      const { accessToken } = await obtainProviderTokens(
        "jwt-xapikey@example.com",
        TEST_USER_PASS,
        "jwt-xapikey-client",
      );

      const msgRes = await jsonReq(
        "/v1/messages",
        "POST",
        {
          model: "claude-sonnet-mock",
          max_tokens: 16,
          messages: [
            { role: "user", content: "Can you please remember: sent via x-api-key" },
          ],
        },
        { "x-api-key": accessToken },
      );
      expect(msgRes.status).toBe(200);
      expect(sync.getUserSyncProfile(user.id).memories).toEqual([
        "sent via x-api-key",
      ]);

      const profileRes = await app.request("/account-sync/profile", {
        headers: { "x-api-key": accessToken },
      });
      expect(profileRes.status).toBe(401);
    } finally {
      store.deleteProvider(provider.id);
      invalidateCatalog();
      upstream.stop(true);
    }
  });

  test("chat_sync_enabled defaults to false, toggles via /admin/settings, and disables capture/delivery/MCP when false", async () => {
    const { user } = await createUserAndLogin("chat-sync-disabled@example.com");
    const { accessToken } = await obtainProviderTokens(
      "chat-sync-disabled@example.com",
      TEST_USER_PASS,
      "chat-sync-disabled-client",
      "openid profile email account_sync",
    );

    try {
      // Unset -> defaults to false
      store.setSetting("chat_sync_enabled", null);
      const getDefaultRes = await app.request("/admin/settings", {
        headers: master,
      });
      expect(getDefaultRes.status).toBe(200);
      expect(((await getDefaultRes.json()) as any).chat_sync_enabled).toBe(false);

      // Enable via POST /admin/settings
      const postEnableRes = await jsonReq(
        "/admin/settings",
        "POST",
        { chat_sync_enabled: true },
        master,
      );
      expect(postEnableRes.status).toBe(200);
      expect(((await postEnableRes.json()) as any).chat_sync_enabled).toBe(true);

      const getEnabledRes = await app.request("/admin/settings", {
        headers: master,
      });
      expect(getEnabledRes.status).toBe(200);
      expect(((await getEnabledRes.json()) as any).chat_sync_enabled).toBe(true);

      // Disable chat sync and verify capture, delivery, and /mcp/memory behavior
      setChatSyncEnabled(false);

      const memCapture = sync.captureMemoriesFromRequestBody(user.id, {
        messages: [
          { role: "user", content: "Please remember: should not be captured" },
        ],
      });
      expect(memCapture).toEqual({ added: [] });

      const toolCapture = sync.captureToolActionsFromRequestBody(user.id, {
        messages: [
          {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "tu_disabled_1",
                name: "mcp__memory__add_observations",
                input: {
                  observations: [
                    { entityName: "Relay", contents: ["Should not capture"] },
                  ],
                },
              },
            ],
          },
        ],
      });
      expect(toolCapture).toBeNull();

      const profile = sync.getUserSyncProfile(user.id);
      const desktopProfile = sync.applyUserSyncToDesktopProfile(
        {},
        profile,
        "http://localhost",
        accessToken,
      ) as any;
      const desktopMcpNames = Array.isArray(desktopProfile.managedMcpServers)
        ? desktopProfile.managedMcpServers.map((s: any) => s.name)
        : [];
      expect(desktopMcpNames).not.toContain("relay-memory");

      const claudeSettings = sync.applyUserSyncToClaudeCodeSettings(
        {},
        profile,
        "http://localhost",
        accessToken,
      ) as any;
      expect(claudeSettings.managedMcpServers?.["relay-memory"]).toBeUndefined();

      const authHeader = { authorization: `Bearer ${accessToken}` };
      const listRes = await mcpRpc("tools/list", {}, authHeader, 1);
      expect(listRes.status).toBe(200);
      expect(((await listRes.json()) as any).result).toEqual({ tools: [] });

      const callRes = await mcpRpc(
        "tools/call",
        { name: "memory_list", arguments: {} },
        authHeader,
        2,
      );
      expect(callRes.status).toBe(200);
      const callResult = ((await callRes.json()) as any).result;
      expect(callResult.isError).toBe(true);
      expect(callResult.content?.[0]?.text).toContain("Chat sync is disabled");
    } finally {
      setChatSyncEnabled(true);
    }
  });
});
