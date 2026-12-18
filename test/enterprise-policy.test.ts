import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";

import {
  buildClaudeCodeManagedSettings,
  buildDesktopManagedProfile,
  clearEnterprisePolicy,
  EnterprisePolicyError,
  enterprisePolicyView,
  getEnterprisePolicy,
  normalizeEnterprisePolicy,
  setEnterprisePolicy,
  type EnterprisePolicy,
} from "../src/enterprise-policy";
import { admin } from "../src/routes/admin";
import { managed } from "../src/routes/managed";
import { createApiKey, revokeApiKey } from "../src/keys";
import {
  buildDesktopConfig,
  decodeDesktopConfig,
  encodeDesktopConfig,
  RELAY_DESKTOP_CONFIG_FORMAT,
  RELAY_DESKTOP_CONFIG_VERSION,
  DesktopConfigError,
} from "../src/desktop-config";

const app = new Hono();
app.route("/admin", admin);
app.route("/", managed);

const auth = { "x-api-key": "test-key" };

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

function validPolicy(): Record<string, unknown> {
  return {
    version: 1,
    mcp: {
      servers: [
        {
          name: "docs",
          transport: "http",
          url: "https://mcp.example.com/mcp",
          headers: { Authorization: "Bearer token" },
          toolTimeoutSec: 30,
          toolPolicy: { search: "allow", write: "blocked" },
          defaultState: "on",
        },
        {
          name: "local-tool",
          transport: "stdio",
          command: "node",
          args: ["server.js", "--stdio"],
          env: { NODE_ENV: "production" },
        },
        {
          name: "events",
          transport: "sse",
          url: "http://127.0.0.1:8080/sse",
        },
      ],
      disableLocalMcpServers: true,
      allowManagedMcpServersOnly: true,
    },
    skills: {
      disableBundledSkills: true,
      disableSkillShellExecution: true,
      skillOverrides: { "my-skill": "name-only", other: "off" },
    },
    plugins: {
      userPluginMarketplacesEnabled: false,
      userPluginUploadsEnabled: false,
    },
    claudeCodeSettings: {
      permissions: { allow: ["Read"], deny: ["Bash(rm:*)"] },
      enabledPlugins: { company: true },
    },
    desktopProfile: {
      organizationInstructions: "Use only approved tools.",
      mcpToolTimeoutSec: 45,
      isLocalDevMcpEnabled: false,
      allowedPluginMarketplaces: [{ name: "internal", url: "https://plugins.example.com" }],
      allowedPluginMcpServers: ["docs"],
    },
  };
}

beforeEach(() => {
  clearEnterprisePolicy();
});

afterAll(() => {
  clearEnterprisePolicy();
});

describe("enterprise policy validation", () => {
  test("defaults to empty policy", () => {
    expect(normalizeEnterprisePolicy(undefined)).toEqual({
      version: 1,
      updatedAt: null,
      mcp: { servers: [] },
      skills: {},
      plugins: {},
      claudeCodeSettings: {},
      desktopProfile: {},
    });
    expect(normalizeEnterprisePolicy({})).toEqual(normalizeEnterprisePolicy(undefined));
    expect(getEnterprisePolicy()).toEqual(normalizeEnterprisePolicy(undefined));
  });

  test("accepts a full valid policy", () => {
    const policy = normalizeEnterprisePolicy(validPolicy());
    expect(policy.version).toBe(1);
    expect(policy.mcp.servers).toHaveLength(3);
    expect(policy.mcp.servers[0]).toEqual({
      name: "docs",
      transport: "http",
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer token" },
      toolTimeoutSec: 30,
      toolPolicy: { search: "allow", write: "blocked" },
      defaultState: "on",
    });
    expect(policy.mcp.servers[1]).toEqual({
      name: "local-tool",
      transport: "stdio",
      command: "node",
      args: ["server.js", "--stdio"],
      env: { NODE_ENV: "production" },
    });
    expect(policy.skills.skillOverrides).toEqual({
      "my-skill": "name-only",
      other: "off",
    });
    expect(policy.desktopProfile.organizationInstructions).toBe(
      "Use only approved tools.",
    );
  });

  test("rejects non-object root values", () => {
    for (const bad of [null, [], "policy", 42, true]) {
      expect(() => normalizeEnterprisePolicy(bad)).toThrow(EnterprisePolicyError);
    }
  });

  test("rejects unknown keys at every structured level", () => {
    expect(() => normalizeEnterprisePolicy({ surprise: true })).toThrow(/unknown key/);
    expect(() => normalizeEnterprisePolicy({ mcp: { nope: true } })).toThrow(/unknown key/);
    expect(() => normalizeEnterprisePolicy({ skills: { nope: true } })).toThrow(/unknown key/);
    expect(() => normalizeEnterprisePolicy({ plugins: { nope: true } })).toThrow(/unknown key/);
    expect(() =>
      normalizeEnterprisePolicy({
        mcp: { servers: [{ name: "a", transport: "stdio", command: "x", nope: 1 }] },
      }),
    ).toThrow(/unknown key/);
    expect(() =>
      normalizeEnterprisePolicy({ desktopProfile: { notAKey: true } }),
    ).toThrow(/unknown key/);
  });

  test("rejects invalid MCP server definitions", () => {
    const base = { name: "ok", transport: "http", url: "https://mcp.example.com" };
    const badServers: unknown[] = [
      { ...base, name: "" },
      { ...base, name: "bad name" },
      { ...base, name: "x".repeat(129) },
      { ...base, transport: "ws" },
      { ...base, url: "" },
      { ...base, url: "not a url" },
      { ...base, url: "ftp://mcp.example.com" },
      { ...base, url: "http://mcp.example.com/mcp" },
      { ...base, url: `https://mcp.example.com/${"a".repeat(2048)}` },
      { ...base, url: "https://user:pass@mcp.example.com" },
      { name: "a", transport: "stdio" },
      { name: "a", transport: "stdio", command: "" },
      { name: "a", transport: "stdio", command: "x".repeat(1025) },
      { name: "a", transport: "stdio", command: "bad\u0000cmd" },
      { name: "a", transport: "stdio", command: "node", args: "nope" },
      { name: "a", transport: "stdio", command: "node", args: [1] },
      { name: "a", transport: "stdio", command: "node", args: ["x".repeat(4097)] },
      {
        name: "a",
        transport: "stdio",
        command: "node",
        args: Array.from({ length: 101 }, () => "a"),
      },
      { name: "a", transport: "stdio", command: "node", env: { A: 1 } },
      { name: "a", transport: "stdio", command: "node", env: { "": "x" } },
      { ...base, headers: { X: 1 } },
      { ...base, headers: { "X-Bad": "a\r\nb" } },
      { ...base, toolTimeoutSec: 4 },
      { ...base, toolTimeoutSec: 3601 },
      { ...base, toolTimeoutSec: 10.5 },
      { ...base, toolTimeoutSec: "30" },
      { ...base, toolPolicy: { search: "maybe" } },
      { ...base, toolPolicy: "allow" },
      { ...base, defaultState: "yes" },
      { ...base, command: "node" },
      { name: "a", transport: "stdio", command: "node", url: "https://x" },
    ];
    for (const server of badServers) {
      expect(() =>
        normalizeEnterprisePolicy({ mcp: { servers: [server] } }),
      ).toThrow(EnterprisePolicyError);
    }
  });

  test("validates built-in Web Search connector entries", () => {
    const valid = normalizeEnterprisePolicy({
      mcp: {
        servers: [
          {
            name: "Web search",
            server: "websearch",
            provider: "custom",
            customUrl: "https://relay.example.com/mcp/web-search/token",
            toolPolicy: { web_search: "allow" },
            defaultState: "on",
          },
        ],
      },
    });
    expect(valid.mcp.servers[0]).toEqual({
      name: "Web search",
      server: "websearch",
      provider: "custom",
      customUrl: "https://relay.example.com/mcp/web-search/token",
      toolPolicy: { web_search: "allow" },
      defaultState: "on",
    });

    const base = {
      name: "Web search",
      server: "websearch",
      provider: "custom",
      customUrl: "https://relay.example.com/mcp/web-search/token",
    };
    const badServers: unknown[] = [
      { ...base, server: "other" },
      { ...base, provider: "brave" },
      { ...base, customUrl: "http://relay.example.com/mcp/web-search/token" },
      { ...base, customUrl: "https://user:pass@relay.example.com/mcp/web-search/token" },
      { ...base, customUrl: "" },
      { ...base, transport: "http" },
      { ...base, url: "https://relay.example.com/mcp/web-search/token" },
      { ...base, command: "node" },
      { name: "bad/name", server: "websearch", provider: "custom", customUrl: base.customUrl },
      { ...base, provider: undefined },
      { ...base, customUrl: undefined },
      {
        name: "custom",
        transport: "http",
        url: "https://mcp.example.com",
        provider: "custom",
      },
      {
        name: "custom",
        transport: "http",
        url: "https://mcp.example.com",
        customUrl: base.customUrl,
      },
    ];
    for (const server of badServers) {
      expect(() =>
        normalizeEnterprisePolicy({ mcp: { servers: [server] } }),
      ).toThrow(EnterprisePolicyError);
    }
  });

  test("rejects duplicate MCP server names and too many servers", () => {
    expect(() =>
      normalizeEnterprisePolicy({
        mcp: {
          servers: [
            { name: "dup", transport: "http", url: "https://a.example.com" },
            { name: "dup", transport: "sse", url: "https://b.example.com" },
          ],
        },
      }),
    ).toThrow(/duplicate/);
    const many = Array.from({ length: 101 }, (_, i) => ({
      name: `s${i}`,
      transport: "http",
      url: "https://mcp.example.com",
    }));
    expect(() =>
      normalizeEnterprisePolicy({ mcp: { servers: many } }),
    ).toThrow(/at most 100/);
  });

  test("rejects bad booleans and skillOverrides", () => {
    expect(() =>
      normalizeEnterprisePolicy({ mcp: { disableLocalMcpServers: "yes" } }),
    ).toThrow(/boolean/);
    expect(() =>
      normalizeEnterprisePolicy({ mcp: { allowManagedMcpServersOnly: 1 } }),
    ).toThrow(/boolean/);
    expect(() =>
      normalizeEnterprisePolicy({ skills: { disableBundledSkills: "true" } }),
    ).toThrow(/boolean/);
    expect(() =>
      normalizeEnterprisePolicy({ plugins: { userPluginUploadsEnabled: 0 } }),
    ).toThrow(/boolean/);
    expect(() =>
      normalizeEnterprisePolicy({ skills: { skillOverrides: [] } }),
    ).toThrow(/object/);
    expect(() =>
      normalizeEnterprisePolicy({ skills: { skillOverrides: { a: "maybe" } } }),
    ).toThrow(/skillOverrides/);
  });

  test("validates desktopProfile key types", () => {
    expect(() =>
      normalizeEnterprisePolicy({ desktopProfile: { disableBundledSkills: "yes" } }),
    ).toThrow(/boolean/);
    expect(() =>
      normalizeEnterprisePolicy({ desktopProfile: { organizationInstructions: 5 } }),
    ).toThrow(/string/);
    expect(() =>
      normalizeEnterprisePolicy({ desktopProfile: { mcpToolTimeoutSec: 0 } }),
    ).toThrow(/between 1 and 3600/);
    expect(() =>
      normalizeEnterprisePolicy({ desktopProfile: { mcpToolTimeoutSec: 5000 } }),
    ).toThrow(/between 1 and 3600/);
    expect(() =>
      normalizeEnterprisePolicy({ desktopProfile: { claudeCodeSettings: [] } }),
    ).toThrow(/object/);
    expect(() =>
      normalizeEnterprisePolicy({ desktopProfile: { allowedPluginMcpServers: [1] } }),
    ).toThrow(/string/);
    expect(() =>
      normalizeEnterprisePolicy({ desktopProfile: { coworkEgressAllowedHosts: "*" } }),
    ).toThrow(/array of strings/);
    expect(() =>
      normalizeEnterprisePolicy({ desktopProfile: { coworkEgressAllowedHosts: [1] } }),
    ).toThrow(/must be a string/);
    expect(() =>
      normalizeEnterprisePolicy({ desktopProfile: { allowedPluginMarketplaces: "x" } }),
    ).toThrow(/array/);
    expect(() =>
      normalizeEnterprisePolicy({
        desktopProfile: {
          managedMcpServers: [{ name: "a", transport: "http", url: "http://example.com" }],
        },
      }),
    ).toThrow(/loopback|https/);
    // Valid desktop MCP array passes.
    const policy = normalizeEnterprisePolicy({
      desktopProfile: {
        managedMcpServers: [
          {
            name: "desk",
            transport: "sse",
            url: "https://mcp.example.com/sse",
            toolPolicy: { read: "ask" },
            defaultState: "off",
            toolTimeoutSec: 15,
          },
        ],
      },
    });
    expect(policy.desktopProfile.managedMcpServers).toHaveLength(1);
  });

  test("rejects oversized claudeCodeSettings and whole policy", () => {
    expect(() =>
      normalizeEnterprisePolicy({
        claudeCodeSettings: { blob: "x".repeat(129 * 1024) },
      }),
    ).toThrow(/exceeds/);
    const whole = {
      claudeCodeSettings: { blob: "x".repeat(120 * 1024) },
      desktopProfile: {
        organizationInstructions: "y".repeat(100_000),
        orgPluginSettings: { blob: "z".repeat(100 * 1024) },
      },
    };
    expect(() => normalizeEnterprisePolicy(whole)).toThrow(/exceeds/);
  });

  test("rejects prototype-pollution keys and excessive nesting", () => {
    const polluted = JSON.parse(
      '{"mcp":{"__proto__":{"polluted":true},"servers":[]}}',
    );
    expect(() => normalizeEnterprisePolicy(polluted)).toThrow(/disallowed key/);
    const pollutedRaw = JSON.parse(
      '{"claudeCodeSettings":{"nested":{"constructor":{"prototype":{"x":1}}}}}',
    );
    expect(() => normalizeEnterprisePolicy(pollutedRaw)).toThrow(/disallowed key/);
    expect(() =>
      normalizeEnterprisePolicy({
        desktopProfile: { orgPluginSettings: { prototype: {} } },
      }),
    ).toThrow(/disallowed key/);

    let deep: unknown = "leaf";
    for (let i = 0; i < 16; i += 1) deep = { next: deep };
    expect(() =>
      normalizeEnterprisePolicy({ claudeCodeSettings: deep as Record<string, unknown> }),
    ).toThrow(/deeply/);
  });
});

describe("derived managed settings", () => {
  const policy: EnterprisePolicy = normalizeEnterprisePolicy(validPolicy());

  test("buildClaudeCodeManagedSettings uses .mcp.json shape and overrides raw", () => {
    const withRaw = normalizeEnterprisePolicy({
      ...validPolicy(),
      claudeCodeSettings: {
        permissions: { allow: ["Read"] },
        managedMcpServers: { stale: { type: "http", url: "https://stale.example.com" } },
        disableBundledSkills: false,
        customRawKey: 42,
      },
    });
    const cc = buildClaudeCodeManagedSettings(withRaw);
    expect(cc.customRawKey).toBe(42);
    expect(cc.permissions).toEqual({ allow: ["Read"] });
    expect(cc.disableBundledSkills).toBe(true);
    expect(cc.disableLocalMcpServers).toBe(true);
    expect(cc.allowManagedMcpServersOnly).toBe(true);
    expect(cc.disableSkillShellExecution).toBe(true);
    expect(cc.skillOverrides).toEqual({ "my-skill": "name-only", other: "off" });
    expect(cc.managedMcpServers).toEqual({
      docs: {
        type: "http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer token" },
      },
      "local-tool": {
        type: "stdio",
        command: "node",
        args: ["server.js", "--stdio"],
        env: { NODE_ENV: "production" },
      },
      events: { type: "sse", url: "http://127.0.0.1:8080/sse" },
    });
    // Desktop-only fields are not leaked into Claude Code settings.
    expect((cc.managedMcpServers as Record<string, any>).docs.toolPolicy).toBeUndefined();
    expect((cc.managedMcpServers as Record<string, any>).docs.defaultState).toBeUndefined();
  });

  test("buildClaudeCodeManagedSettings returns {} for an empty policy", () => {
    expect(buildClaudeCodeManagedSettings(normalizeEnterprisePolicy({}))).toEqual({});
  });

  test("built-in websearch derives Desktop native connector and Claude Code MCP entry", () => {
    const policy = normalizeEnterprisePolicy({
      mcp: {
        servers: [
          {
            name: "Web search",
            server: "websearch",
            provider: "custom",
            customUrl: "https://relay.example.com/mcp/web-search/token",
            toolPolicy: { web_search: "allow" },
            defaultState: "on",
          },
        ],
      },
    });
    expect(buildDesktopManagedProfile(policy).managedMcpServers).toEqual([
      {
        name: "Web search",
        server: "websearch",
        provider: "custom",
        customUrl: "https://relay.example.com/mcp/web-search/token",
        toolPolicy: { web_search: "allow" },
        defaultState: "on",
      },
    ]);
    expect(buildClaudeCodeManagedSettings(policy).managedMcpServers).toEqual({
      "Web search": {
        type: "http",
        url: "https://relay.example.com/mcp/web-search/token",
      },
    });
  });

  test("buildDesktopManagedProfile uses Desktop array shape and toggles", () => {
    const desktop = buildDesktopManagedProfile(policy);
    expect(desktop.managedMcpServers).toEqual([
      {
        name: "docs",
        transport: "http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer token" },
        toolTimeoutSec: 30,
        toolPolicy: { search: "allow", write: "blocked" },
        defaultState: "on",
      },
      {
        name: "local-tool",
        transport: "stdio",
        command: "node",
        args: ["server.js", "--stdio"],
        env: { NODE_ENV: "production" },
      },
      { name: "events", transport: "sse", url: "http://127.0.0.1:8080/sse" },
    ]);
    expect(desktop.isLocalDevMcpEnabled).toBe(false);
    expect(desktop.disableBundledSkills).toBe(true);
    expect(desktop.userPluginMarketplacesEnabled).toBe(false);
    expect(desktop.userPluginUploadsEnabled).toBe(false);
    expect(desktop.organizationInstructions).toBe("Use only approved tools.");
    expect(desktop.mcpToolTimeoutSec).toBe(45);
    expect(desktop.claudeCodeSettings).toEqual(
      buildClaudeCodeManagedSettings(policy),
    );
  });

  test("buildDesktopManagedProfile maps disableLocalMcpServers and raw overrides", () => {
    const local = normalizeEnterprisePolicy({
      mcp: { disableLocalMcpServers: false },
    });
    expect(buildDesktopManagedProfile(local).isLocalDevMcpEnabled).toBe(true);

    const managedOnly = normalizeEnterprisePolicy({
      mcp: { disableLocalMcpServers: false, allowManagedMcpServersOnly: true },
    });
    expect(buildDesktopManagedProfile(managedOnly).isLocalDevMcpEnabled).toBe(false);

    const rawOverride = normalizeEnterprisePolicy({
      skills: { disableBundledSkills: true },
      mcp: { servers: [{ name: "a", transport: "sse", url: "https://mcp.example.com" }] },
      desktopProfile: {
        disableBundledSkills: false,
        managedMcpServers: [{ name: "expert", transport: "http", url: "https://expert.example.com" }],
      },
    });
    const desktop = buildDesktopManagedProfile(rawOverride);
    expect(desktop.disableBundledSkills).toBe(false);
    expect(desktop.managedMcpServers).toEqual([
      { name: "expert", transport: "http", url: "https://expert.example.com" },
    ]);
  });

  test("enterprisePolicyView returns defaults for an empty policy", () => {
    expect(enterprisePolicyView()).toEqual({
      policy: normalizeEnterprisePolicy({}),
      derived: { claudeCodeSettings: {}, desktopProfile: {} },
    });
  });

  test("validates overrideClaudeCodeSettings as an object", () => {
    const policy = normalizeEnterprisePolicy({
      desktopProfile: {
        overrideClaudeCodeSettings: {
          claude: { disableBundledSkills: true },
          code: { disableBundledSkills: false },
        },
      },
    });
    expect(policy.desktopProfile.overrideClaudeCodeSettings).toEqual({
      claude: { disableBundledSkills: true },
      code: { disableBundledSkills: false },
    });
    expect(() =>
      normalizeEnterprisePolicy({
        desktopProfile: { overrideClaudeCodeSettings: true },
      }),
    ).toThrow(EnterprisePolicyError);
  });

  test("buildDesktopManagedProfile preserves coworkEgressAllowedHosts modes", () => {
    for (const hosts of [["*"], [], ["api.github.com", "*.corp.com"]]) {
      const policy = normalizeEnterprisePolicy({
        desktopProfile: { coworkEgressAllowedHosts: hosts },
      });
      expect(policy.desktopProfile.coworkEgressAllowedHosts).toEqual(hosts);
      expect(buildDesktopManagedProfile(policy).coworkEgressAllowedHosts).toEqual(hosts);
    }
  });
});

describe("GET /managed/settings", () => {
  test("requires authentication", async () => {
    const res = await app.request("/managed/settings");
    expect(res.status).toBe(401);
    const body = (await res.json()) as any;
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("authentication_error");

    const bad = await app.request("/managed/settings", {
      headers: { "x-api-key": "wrong" },
    });
    expect(bad.status).toBe(401);
  });

  test("accepts master key and config-delivery client key", async () => {
    const master = await app.request("/managed/settings", { headers: auth });
    expect(master.status).toBe(200);
    expect(await master.json()).toEqual({ settings: {} });

    const plain = createApiKey({
      name: "managed-test-plain",
      scope: "inference",
      allowedModels: [],
    });
    const allowed = createApiKey({
      name: "managed-test-client",
      scope: "inference",
      allowedModels: [],
      configDelivery: true,
    });
    try {
      const denied = await app.request("/managed/settings", {
        headers: { "x-api-key": plain.secret },
      });
      expect(denied.status).toBe(403);

      const res = await app.request("/managed/settings", {
        headers: { "x-api-key": allowed.secret },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ settings: {} });
    } finally {
      revokeApiKey(plain.key.id);
      revokeApiKey(allowed.key.id);
    }
  });

  test("returns derived settings with ETag / cache headers and 304 handling", async () => {
    setEnterprisePolicy(validPolicy());

    const first = await app.request("/managed/settings", { headers: auth });
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    expect(first.headers.get("content-type")).toContain("application/json");
    const body = (await first.json()) as any;
    expect(body.settings.managedMcpServers.docs.type).toBe("http");
    expect(body.settings.disableBundledSkills).toBe(true);
    expect(body.settings.skillOverrides).toEqual({
      "my-skill": "name-only",
      other: "off",
    });
    expect(body.settings.permissions).toEqual({
      allow: ["Read"],
      deny: ["Bash(rm:*)"],
    });

    const notModified = await app.request("/managed/settings", {
      headers: { ...auth, "if-none-match": etag! },
    });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("etag")).toBe(etag);
    expect(notModified.headers.get("cache-control")).toBe("no-store");
    expect(await notModified.text()).toBe("");

    // Weak / list form also matches; mismatched tag returns 200.
    const listed = await app.request("/managed/settings", {
      headers: { ...auth, "if-none-match": `"other", W/${etag}` },
    });
    expect(listed.status).toBe(304);

    const stale = await app.request("/managed/settings", {
      headers: { ...auth, "if-none-match": '"stale"' },
    });
    expect(stale.status).toBe(200);

    // Policy update changes the ETag and body.
    setEnterprisePolicy({
      skills: { disableSkillShellExecution: true },
    });
    const updated = await app.request("/managed/settings", {
      headers: { ...auth, "if-none-match": etag! },
    });
    expect(updated.status).toBe(200);
    expect(updated.headers.get("etag")).not.toBe(etag);
    expect(await updated.json()).toEqual({
      settings: { disableSkillShellExecution: true },
    });
  });
});

describe("GET /managed/desktop-profile", () => {
  test("requires auth and returns derived desktop profile with ETag/304", async () => {
    const anon = await app.request("/managed/desktop-profile");
    expect(anon.status).toBe(401);

    setEnterprisePolicy({
      mcp: {
        servers: [
          {
            name: "docs",
            transport: "http",
            url: "https://mcp.example.com/mcp",
            toolPolicy: { search: "allow" },
          },
        ],
      },
      skills: { disableBundledSkills: true },
    });

    const res = await app.request("/managed/desktop-profile", { headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const etag = res.headers.get("etag")!;
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    const body = (await res.json()) as any;
    expect(body.profile.managedMcpServers).toEqual([
      {
        name: "docs",
        transport: "http",
        url: "https://mcp.example.com/mcp",
        toolPolicy: { search: "allow" },
      },
    ]);
    expect(body.profile.disableBundledSkills).toBe(true);

    const cached = await app.request("/managed/desktop-profile", {
      headers: { ...auth, "if-none-match": etag },
    });
    expect(cached.status).toBe(304);
  });
});

describe("admin enterprise policy API", () => {
  test("requires admin auth", async () => {
    for (const method of ["GET", "POST", "DELETE"]) {
      const res = await app.request("/admin/enterprise-policy", {
        method,
        headers: method === "POST" ? { "content-type": "application/json" } : {},
        body: method === "POST" ? JSON.stringify({}) : undefined,
      });
      expect(res.status).toBe(401);
    }
  });

  test("GET returns policy view and managed endpoint", async () => {
    const res = await app.request("/admin/enterprise-policy", { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.policy).toEqual(normalizeEnterprisePolicy({}));
    expect(body.derived).toEqual({ claudeCodeSettings: {}, desktopProfile: {} });
    expect(body.endpoint).toMatch(/\/managed\/settings$/);
  });

  test("POST sets policy (wrapped or direct), returns derived, validates errors", async () => {
    const wrapped = await postJson("/admin/enterprise-policy", {
      policy: validPolicy(),
    });
    expect(wrapped.status).toBe(200);
    const body = (await wrapped.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.policy.updatedAt).toBeTruthy();
    expect(body.policy.mcp.servers).toHaveLength(3);
    expect(body.derived.claudeCodeSettings.managedMcpServers.docs.type).toBe("http");
    expect(body.derived.desktopProfile.managedMcpServers[0].transport).toBe("http");
    expect(body.endpoint).toMatch(/\/managed\/settings$/);

    const direct = await postJson("/admin/enterprise-policy", {
      skills: { disableBundledSkills: true },
    });
    expect(direct.status).toBe(200);
    const directBody = (await direct.json()) as any;
    expect(directBody.policy.skills.disableBundledSkills).toBe(true);
    expect(directBody.derived.claudeCodeSettings).toEqual({
      disableBundledSkills: true,
    });

    const invalid = await postJson("/admin/enterprise-policy", {
      policy: { mcp: { servers: [{ name: "bad name", transport: "http", url: "https://x" }] } },
    });
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as any).error.message).toBeTruthy();

    const invalidBody = await app.request("/admin/enterprise-policy", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: "[]",
    });
    expect(invalidBody.status).toBe(400);
  });

  test("DELETE clears policy and GET returns empty view", async () => {
    setEnterprisePolicy(validPolicy());
    const cleared = await app.request("/admin/enterprise-policy", {
      method: "DELETE",
      headers: auth,
    });
    expect(cleared.status).toBe(200);
    const clearedBody = (await cleared.json()) as any;
    expect(clearedBody.ok).toBe(true);
    expect(clearedBody.policy).toEqual(normalizeEnterprisePolicy({}));
    expect(clearedBody.derived).toEqual({ claudeCodeSettings: {}, desktopProfile: {} });

    const get = await app.request("/admin/enterprise-policy", { headers: auth });
    const getBody = (await get.json()) as any;
    expect(getBody.policy).toEqual(normalizeEnterprisePolicy({}));
  });
});

describe("desktop config integration", () => {
  const origin = "https://relay.example.com";

  function baseProfile(): Record<string, unknown> {
    return {
      inferenceProvider: "gateway",
      inferenceGatewayBaseUrl: origin,
      inferenceCredentialKind: "interactive",
      inferenceModels: [
        {
          name: "claude-sonnet-4-6",
          labelOverride: "Claude Sonnet 4.6",
          behavesAs: "claude-sonnet-4-6",
          maxEffort: "medium",
        },
      ],
      deploymentMode: "3p",
      disableDeploymentModeChooser: true,
    };
  }

  test("roundtrips derived enterprise desktop profile through encode/decode", () => {
    const policy = normalizeEnterprisePolicy({
      mcp: {
        servers: [
          {
            name: "docs",
            transport: "http",
            url: "https://mcp.example.com/mcp",
            toolPolicy: { search: "allow" },
            defaultState: "on",
            toolTimeoutSec: 20,
          },
          { name: "local", transport: "stdio", command: "node", args: ["s.js"] },
        ],
      },
      skills: { disableBundledSkills: true },
      plugins: { userPluginUploadsEnabled: false },
    });
    const profile = {
      ...baseProfile(),
      ...buildDesktopManagedProfile(policy),
    };
    const config = {
      format: RELAY_DESKTOP_CONFIG_FORMAT,
      version: RELAY_DESKTOP_CONFIG_VERSION,
      createdAt: "2025-01-01T00:00:00.000Z",
      baseUrl: origin,
      credentialKind: "interactive" as const,
      modelCount: 1,
      profile,
    };
    const decoded = decodeDesktopConfig(encodeDesktopConfig(config));
    expect(decoded.profile).toEqual(profile);
    expect(decoded.profile.managedMcpServers).toHaveLength(2);
    expect(decoded.profile.disableBundledSkills).toBe(true);
    expect((decoded.profile.claudeCodeSettings as any).disableBundledSkills).toBe(true);
    expect(decoded.profile.userPluginUploadsEnabled).toBe(false);
  });

  test("decode rejects malformed managedMcpServers entries", () => {
    const config = {
      format: RELAY_DESKTOP_CONFIG_FORMAT,
      version: RELAY_DESKTOP_CONFIG_VERSION,
      createdAt: "2025-01-01T00:00:00.000Z",
      baseUrl: origin,
      credentialKind: "interactive" as const,
      modelCount: 1,
      profile: {
        ...baseProfile(),
        managedMcpServers: [{ name: "bad", transport: "http", url: "http://example.com" }],
      },
    };
    const encoded = Buffer.from(JSON.stringify(config), "utf8").toString("base64");
    expect(() => decodeDesktopConfig(encoded)).toThrow(DesktopConfigError);
    expect(() => decodeDesktopConfig(encoded)).toThrow(/loopback|https/);
  });

  test("buildDesktopConfig preserves coworkEgressAllowedHosts in generated profile", async () => {
    const hosts = ["api.github.com", "*.corp.com"];
    setEnterprisePolicy({
      desktopProfile: { coworkEgressAllowedHosts: hosts },
    });
    const config = await buildDesktopConfig(
      { credential_kind: "interactive", models: ["claude-opus-4-6"] },
      origin,
    );
    expect(config.profile.coworkEgressAllowedHosts).toEqual(hosts);
    expect(decodeDesktopConfig(encodeDesktopConfig(config)).profile.coworkEgressAllowedHosts).toEqual(hosts);
  });
});
