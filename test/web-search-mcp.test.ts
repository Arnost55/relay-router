import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";

const { mcp } = await import("../src/routes/mcp");
const { admin } = await import("../src/routes/admin");
const { managed } = await import("../src/routes/managed");
const { createApiKey, revokeApiKey } = await import("../src/keys");
const {
  ensureWebSearchMcpToken,
  resetWebSearchCache,
  saveWebSearchConfig,
} = await import("../src/server-tools");
const {
  migrateWebSearchEnterpriseConnector,
} = await import("../src/web-search-mcp");
const {
  clearEnterprisePolicy,
  getEnterprisePolicy,
  setEnterprisePolicy,
} = await import("../src/enterprise-policy");
const store = await import("../src/store");

const app = new Hono();
app.route("/admin", admin);
app.route("/", mcp);
app.route("/", managed);

const masterHeaders = { "x-api-key": "test-key" };
const jsonHeaders = { ...masterHeaders, "content-type": "application/json" };

let searchServer: ReturnType<typeof Bun.serve>;
let searchRequests: any[] = [];
let searchResults: any[] = [];

const originalWsSetting = store.getSetting("web_search_config", {});
const originalPolicy = getEnterprisePolicy();
const createdKeyIds: string[] = [];

beforeAll(() => {
  searchServer = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/search") {
        return new Response("not found", { status: 404 });
      }
      const body = await req.json().catch(() => null);
      searchRequests.push(body);
      return Response.json({ results: searchResults });
    },
  });
});

afterAll(() => {
  searchServer.stop(true);
  store.setSetting("web_search_config", originalWsSetting);
  setEnterprisePolicy(originalPolicy);
  resetWebSearchCache();
  for (const id of createdKeyIds) revokeApiKey(id);
});

afterEach(() => {
  store.setSetting("web_search_config", {});
  clearEnterprisePolicy();
  resetWebSearchCache();
  searchRequests = [];
  searchResults = [];
});

beforeEach(() => {
  searchResults = [
    {
      title: "Example result",
      url: "https://example.com/a",
      description: "example snippet",
      page_age: "1 day",
    },
    {
      title: "Filtered result",
      url: "https://other.test/b",
      description: "other snippet",
    },
  ];
  saveWebSearchConfig({
    provider: "custom",
    endpoint: `http://127.0.0.1:${searchServer.port}/search`,
    cacheTtlMs: 0,
    maxUses: 5,
    mcpEnabled: false,
  });
});

function mcpPost(body: unknown, headers: Record<string, string> = masterHeaders) {
  return app.request("/mcp/web-search", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("Relay web-search MCP endpoint", () => {
  test("initialize negotiates protocol version and advertises tools capability", async () => {
    const initialize = await mcpPost({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    expect(initialize.status).toBe(200);
    const body = (await initialize.json()) as any;
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBe(1);
    expect(body.result.protocolVersion).toBe("2025-06-18");
    expect(body.result.capabilities.tools).toBeTruthy();
    expect(body.result.serverInfo.name).toBe("relay-web-search");

    const older = await mcpPost({
      jsonrpc: "2.0",
      id: "init-2",
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    const olderBody = (await older.json()) as any;
    expect(olderBody.id).toBe("init-2");
    expect(olderBody.result.protocolVersion).toBe("2024-11-05");

    const unknown = await mcpPost({
      jsonrpc: "2.0",
      id: 3,
      method: "initialize",
      params: { protocolVersion: "2099-01-01" },
    });
    expect(((await unknown.json()) as any).result.protocolVersion).toBe(
      "2025-06-18",
    );
  });

  test("notifications are accepted with 202 and no body", async () => {
    const res = await mcpPost({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });

  test("requires an active Relay credential and accepts client keys via Bearer", async () => {
    const anon = await app.request("/mcp/web-search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(anon.status).toBe(401);
    expect(anon.headers.get("www-authenticate")).toContain("Bearer");

    const bad = await mcpPost(
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { authorization: "Bearer sk-relay-invalid" },
    );
    expect(bad.status).toBe(401);

    const { secret, key } = createApiKey({
      name: "mcp-test-key",
      scope: "inference",
    });
    createdKeyIds.push(key.id);
    const ok = await mcpPost(
      { jsonrpc: "2.0", id: 2, method: "ping" },
      { authorization: `Bearer ${secret}` },
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
  });

  test("accepts the auto-generated managed URL token without headers", async () => {
    const token = ensureWebSearchMcpToken();
    const ok = await app.request(`/mcp/web-search/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ jsonrpc: "2.0", id: 11, result: {} });

    const bad = await app.request("/mcp/web-search/relay-mcp-wrong", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "ping" }),
    });
    expect(bad.status).toBe(401);
  });

  test("serves Claude Desktop built-in Web Search custom-provider requests", async () => {
    const token = ensureWebSearchMcpToken();
    const res = await app.request(`/mcp/web-search/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ q: "built-in web search query" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      results: [
        {
          title: "Example result",
          url: "https://example.com/a",
          snippet: "example snippet",
        },
        {
          title: "Filtered result",
          url: "https://other.test/b",
          snippet: "other snippet",
        },
      ],
    });
    expect(searchRequests[0].query).toBe("built-in web search query");

    searchResults = Array.from({ length: 12 }, (_, index) => ({
      title: `Result ${index}`,
      url: `https://example.com/${index}`,
      description: "x".repeat(700),
    }));
    const many = await app.request(`/mcp/web-search/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ q: "many results" }),
    });
    expect(many.status).toBe(200);
    const manyBody = (await many.json()) as any;
    expect(manyBody.results).toHaveLength(10);
    expect(manyBody.results[0].snippet).toHaveLength(600);

    const empty = await app.request(`/mcp/web-search/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ q: "   " }),
    });
    expect(empty.status).toBe(400);

    const anon = await app.request("/mcp/web-search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ q: "nope" }),
    });
    expect(anon.status).toBe(401);
  });

  test("GET and DELETE are rejected with 405", async () => {
    const token = ensureWebSearchMcpToken();
    const get = await app.request("/mcp/web-search", { headers: masterHeaders });
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    const del = await app.request(`/mcp/web-search/${token}`, {
      method: "DELETE",
    });
    expect(del.status).toBe(405);
  });

  test("tools/list exposes the web_search tool schema", async () => {
    const res = await mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.result.tools).toHaveLength(1);
    const tool = body.result.tools[0];
    expect(tool.name).toBe("web_search");
    expect(tool.inputSchema.required).toEqual(["query"]);
    expect(tool.inputSchema.properties.query.type).toBe("string");
    expect(tool.inputSchema.properties.allowed_domains.type).toBe("array");
    expect(tool.inputSchema.properties.blocked_domains.type).toBe("array");
  });

  test("tools/call executes the configured provider and filters domains", async () => {
    const res = await mcpPost({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "web_search",
        arguments: {
          query: "relay test query",
          allowed_domains: ["example.com"],
        },
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.result.isError).toBeUndefined();
    const text = body.result.content[0].text;
    expect(text).toContain("Example result");
    expect(text).toContain("https://example.com/a");
    expect(text).toContain("example snippet");
    expect(text).not.toContain("other.test");
    expect(searchRequests).toHaveLength(1);
    expect(searchRequests[0].query).toBe("relay test query");
  });

  test("tool input errors are returned as tool results with isError", async () => {
    const missing = await mcpPost({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "web_search", arguments: {} },
    });
    expect(missing.status).toBe(200);
    const missingBody = (await missing.json()) as any;
    expect(missingBody.result.isError).toBe(true);
    expect(missingBody.result.content[0].text).toContain("query is required");

    const badDomains = await mcpPost({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "web_search",
        arguments: { query: "q", allowed_domains: "example.com" },
      },
    });
    const badDomainsBody = (await badDomains.json()) as any;
    expect(badDomainsBody.result.isError).toBe(true);
    expect(badDomainsBody.result.content[0].text).toContain(
      "allowed_domains must be an array",
    );
  });

  test("unknown tools and methods are JSON-RPC errors", async () => {
    const unknownTool = await mcpPost({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "nope", arguments: {} },
    });
    expect(unknownTool.status).toBe(200);
    const toolBody = (await unknownTool.json()) as any;
    expect(toolBody.error.code).toBe(-32602);
    expect(toolBody.error.message).toContain("Unknown tool");

    const unknownMethod = await mcpPost({
      jsonrpc: "2.0",
      id: 8,
      method: "resources/list",
    });
    const methodBody = (await unknownMethod.json()) as any;
    expect(methodBody.error.code).toBe(-32601);

    const parse = await app.request("/mcp/web-search", {
      method: "POST",
      headers: { "content-type": "application/json", ...masterHeaders },
      body: "{not-json",
    });
    expect(parse.status).toBe(400);
    expect(((await parse.json()) as any).error.code).toBe(-32700);
  });

  test("lists no tools and reports unavailable when web search is disabled", async () => {
    saveWebSearchConfig({
      provider: "none",
      mcpEnabled: false,
      cacheTtlMs: 0,
    });
    const list = await mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(((await list.json()) as any).result.tools).toEqual([]);

    const call = await mcpPost({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "web_search", arguments: { query: "q" } },
    });
    const body = (await call.json()) as any;
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("unavailable");
  });
});

describe("web search enterprise connector toggle", () => {
  test("saving the toggle adds/removes the built-in connector and strips auth headers", async () => {
    clearEnterprisePolicy();
    const endpoint = `http://127.0.0.1:${searchServer.port}/search`;
    const enable = await app.request("/admin/settings", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        web_search_config: {
          provider: "custom",
          endpoint,
          mcpEnabled: true,
          cacheTtlMs: 0,
        },
      }),
    });
    expect(enable.status).toBe(200);
    const enabled = (await enable.json()) as any;
    expect(enabled.web_search.mcpEnabled).toBe(true);
    expect(enabled.web_search.mcpServerName).toBe("relay-web-search");
    expect(enabled.web_search.enterpriseConnectorName).toBe("Web search");
    expect(enabled.web_search.mcpServerUrl).toMatch(
      /\/mcp\/web-search\/relay-mcp-[0-9a-f]{48}$/,
    );

    let policy = getEnterprisePolicy();
    expect(policy.mcp.servers).toEqual([
      {
        name: "Web search",
        server: "websearch",
        provider: "custom",
        customUrl: enabled.web_search.mcpServerUrl,
        toolPolicy: { web_search: "allow" },
        defaultState: "on",
      },
    ]);

    // Legacy credential headers are dropped; unrelated headers are preserved.
    setEnterprisePolicy({
      ...policy,
      mcp: {
        ...policy.mcp,
        servers: [
          {
            ...policy.mcp.servers[0],
            headers: {
              "x-api-key": "sk-relay-example",
              "X-Tenant-ID": "acme",
            },
          },
        ],
      },
    });

    const saveAgain = await app.request("/admin/settings", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        web_search_config: {
          provider: "custom",
          endpoint,
          mcpEnabled: true,
          cacheTtlMs: 0,
        },
      }),
    });
    expect(saveAgain.status).toBe(200);
    policy = getEnterprisePolicy();
    expect(policy.mcp.servers[0]).toMatchObject({
      name: "Web search",
      server: "websearch",
      provider: "custom",
      customUrl: enabled.web_search.mcpServerUrl,
      headers: { "X-Tenant-ID": "acme" },
    });

    // Managed /managed/settings derives the equivalent MCP entry for Code.
    const managedSettings = await app.request("/managed/settings", {
      headers: masterHeaders,
    });
    expect(managedSettings.status).toBe(200);
    const managedBody = (await managedSettings.json()) as any;
    expect(managedBody.settings.managedMcpServers["Web search"]).toEqual({
      type: "http",
      url: enabled.web_search.mcpServerUrl,
      headers: { "X-Tenant-ID": "acme" },
    });

    // Desktop managed profile receives the native built-in websearch entry.
    const desktopProfile = await app.request("/managed/desktop-profile", {
      headers: masterHeaders,
    });
    expect(desktopProfile.status).toBe(200);
    const desktopBody = (await desktopProfile.json()) as any;
    expect(desktopBody.profile.managedMcpServers[0]).toMatchObject({
      name: "Web search",
      server: "websearch",
      provider: "custom",
      customUrl: enabled.web_search.mcpServerUrl,
      toolPolicy: { web_search: "allow" },
      defaultState: "on",
      headers: { "X-Tenant-ID": "acme" },
    });

    const viewRes = await app.request("/admin/settings", {
      headers: masterHeaders,
    });
    const view = ((await viewRes.json()) as any).web_search;
    expect(view.mcpAuthConfigured).toBe(true);
    expect(view.mcpUrlHttps).toBe(enabled.web_search.mcpServerUrl.startsWith("https://"));
    expect(typeof view.mcpBootstrapConfigured).toBe("boolean");

    const disable = await app.request("/admin/settings", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        web_search_config: {
          provider: "custom",
          endpoint,
          mcpEnabled: false,
          cacheTtlMs: 0,
        },
      }),
    });
    expect(disable.status).toBe(200);
    expect(((await disable.json()) as any).web_search.mcpEnabled).toBe(false);
    policy = getEnterprisePolicy();
    expect(policy.mcp.servers).toEqual([]);
  });

  test("rejects enabling the MCP toggle when web search provider is none", async () => {
    const res = await app.request("/admin/settings", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        web_search_config: { provider: "none", mcpEnabled: true },
      }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toContain("provider none");

    const get = await app.request("/admin/settings", { headers: masterHeaders });
    const body = (await get.json()) as any;
    expect(body.web_search.mcpEnabled).toBe(false);
    expect(body.web_search.provider).toBe("custom");
    expect(getEnterprisePolicy().mcp.servers).toEqual([]);
  });

  test("startup migration converts the legacy MCP entry to the built-in connector", () => {
    clearEnterprisePolicy();
    saveWebSearchConfig({
      provider: "custom",
      endpoint: `http://127.0.0.1:${searchServer.port}/search`,
      mcpEnabled: true,
      cacheTtlMs: 0,
    });
    setEnterprisePolicy({
      version: 1,
      updatedAt: new Date().toISOString(),
      mcp: {
        servers: [
          {
            name: "relay-web-search",
            transport: "http",
            url: "https://relay.example.com/mcp/web-search",
            headers: {
              Authorization: "Bearer sk-relay-old",
              "X-Tenant-ID": "acme",
            },
          },
        ],
        disableLocalMcpServers: false,
        allowManagedMcpServersOnly: false,
      },
      skills: {
        disableBundledSkills: false,
        disableSkillShellExecution: false,
        skillOverrides: {},
      },
      plugins: {
        userPluginMarketplacesEnabled: true,
        userPluginUploadsEnabled: true,
      },
      claudeCodeSettings: {},
      desktopProfile: {},
    });
    expect(migrateWebSearchEnterpriseConnector()).toBe(true);
    const token = ensureWebSearchMcpToken();
    expect(getEnterprisePolicy().mcp.servers[0]).toEqual({
      name: "Web search",
      server: "websearch",
      provider: "custom",
      customUrl: `https://relay.example.com/mcp/web-search/${token}`,
      headers: { "X-Tenant-ID": "acme" },
      toolPolicy: { web_search: "allow" },
      defaultState: "on",
    });
    expect(migrateWebSearchEnterpriseConnector()).toBe(false);
  });

  test("startup migration leaves unrelated or removed Web Search entries alone", () => {
    clearEnterprisePolicy();
    saveWebSearchConfig({
      provider: "custom",
      endpoint: `http://127.0.0.1:${searchServer.port}/search`,
      mcpEnabled: true,
      cacheTtlMs: 0,
    });
    expect(migrateWebSearchEnterpriseConnector()).toBe(false);
    expect(getEnterprisePolicy().mcp.servers).toEqual([]);

    const empty = getEnterprisePolicy();
    setEnterprisePolicy({
      ...empty,
      mcp: {
        ...empty.mcp,
        servers: [
          {
            name: "Web search",
            server: "websearch",
            provider: "custom",
            customUrl: "https://search.other.example/api",
          },
        ],
      },
    });
    expect(migrateWebSearchEnterpriseConnector()).toBe(false);
    expect(getEnterprisePolicy().mcp.servers[0]?.customUrl).toBe(
      "https://search.other.example/api",
    );
  });

  test("rejects non-boolean mcpEnabled values", async () => {
    const res = await app.request("/admin/settings", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        web_search_config: { mcpEnabled: "yes" },
      }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toContain(
      "mcpEnabled must be a boolean",
    );
  });
});
