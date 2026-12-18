import { getSetting, setSetting } from "./store";

/**
 * Central enterprise policy for Claude Code / Claude Desktop managed settings,
 * MCP servers, skills, and plugins.
 *
 * Stored as a single JSON document in the `settings` table under
 * `enterprise_policy`, and derived into:
 *  - Claude Code managed settings (served at `GET /managed/settings`)
 *  - Claude Desktop managed-profile keys (embedded in desktop config bundles)
 */

export const ENTERPRISE_POLICY_SETTING_KEY = "enterprise_policy";
export const ENTERPRISE_POLICY_VERSION = 1 as const;

const MAX_POLICY_BYTES = 256 * 1024;
const MAX_RAW_SECTION_BYTES = 128 * 1024;
const MAX_JSON_DEPTH = 12;
const MAX_MCP_SERVERS = 100;
const MAX_ARGS = 100;
const MAX_ARG_LENGTH = 4096;
const MAX_ENV_ENTRIES = 200;
const MAX_HEADER_ENTRIES = 100;
const MAX_TOOL_POLICY_ENTRIES = 200;
const MAX_SKILL_OVERRIDES = 500;
const MAX_URL_LENGTH = 2048;
const MAX_COMMAND_LENGTH = 1024;
const MCP_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;

export class EnterprisePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnterprisePolicyError";
  }
}

export interface EnterpriseMcpServer {
  name: string;
  transport?: "http" | "sse" | "stdio";
  server?: "websearch";
  provider?: "custom";
  customUrl?: string;
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  toolTimeoutSec?: number;
  toolPolicy?: Record<string, "allow" | "ask" | "ask-session" | "blocked">;
  defaultState?: "on" | "off";
}

export type SkillOverrideState =
  | "on"
  | "name-only"
  | "user-invocable-only"
  | "off";

export interface EnterprisePolicy {
  version: 1;
  updatedAt: string | null;
  mcp: {
    servers: EnterpriseMcpServer[];
    disableLocalMcpServers?: boolean;
    allowManagedMcpServersOnly?: boolean;
  };
  skills: {
    disableBundledSkills?: boolean;
    disableSkillShellExecution?: boolean;
    skillOverrides?: Record<string, SkillOverrideState>;
  };
  plugins: {
    userPluginMarketplacesEnabled?: boolean;
    userPluginUploadsEnabled?: boolean;
  };
  claudeCodeSettings: Record<string, unknown>;
  desktopProfile: Record<string, unknown>;
}

/* -------------------------------------------------------------------------- */
/* Shared validation helpers                                                  */
/* -------------------------------------------------------------------------- */

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function fail(message: string): never {
  throw new EnterprisePolicyError(message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertKnownKeys(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      fail(`${path} has unknown key "${key}"`);
    }
  }
}

function requireBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") {
    fail(`${path} must be a boolean`);
  }
  return value;
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== "string") {
    fail(`${path} must be a string`);
  }
  return value;
}

function assertNoDangerousKeys(
  value: unknown,
  path: string,
  seen: Set<object> = new Set(),
): void {
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      fail(`${path} contains a circular reference`);
    }
    seen.add(value);
    value.forEach((item, index) => {
      assertNoDangerousKeys(item, `${path}[${index}]`, seen);
    });
    seen.delete(value);
    return;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) {
      fail(`${path} contains a circular reference`);
    }
    seen.add(value);
    for (const key of Object.keys(value)) {
      if (DANGEROUS_KEYS.has(key)) {
        fail(`${path} contains disallowed key "${key}"`);
      }
      assertNoDangerousKeys(value[key], `${path}.${key}`, seen);
    }
    seen.delete(value);
  }
}

function cloneJsonValue(
  value: unknown,
  path: string,
  depth = 0,
): unknown {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      fail(`${path} must not contain non-finite numbers`);
    }
    return value;
  }
  if (typeof value !== "object") {
    fail(`${path} must be JSON-serializable`);
  }
  if (depth >= MAX_JSON_DEPTH) {
    fail(`${path} is nested too deeply`);
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      cloneJsonValue(item, `${path}[${index}]`, depth + 1),
    );
  }
  if (!isPlainObject(value)) {
    fail(`${path} must be a plain JSON object`);
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) {
      fail(`${path} contains disallowed key "${key}"`);
    }
    out[key] = cloneJsonValue(value[key], `${path}.${key}`, depth + 1);
  }
  return out;
}

function validateRawJsonObject(
  value: unknown,
  path: string,
  maxBytes = MAX_RAW_SECTION_BYTES,
): Record<string, unknown> {
  if (!isPlainObject(value)) {
    fail(`${path} must be an object`);
  }
  const cloned = cloneJsonValue(value, path) as Record<string, unknown>;
  const bytes = Buffer.byteLength(JSON.stringify(cloned), "utf8");
  if (bytes > maxBytes) {
    fail(`${path} exceeds ${maxBytes} bytes`);
  }
  return cloned;
}

function validateStringRecord(
  value: unknown,
  path: string,
  options: {
    maxEntries: number;
    maxKeyLength: number;
    maxValueLength: number;
    forbidHeaderBreaks?: boolean;
  },
): Record<string, string> {
  if (!isPlainObject(value)) {
    fail(`${path} must be an object`);
  }
  const keys = Object.keys(value);
  if (keys.length > options.maxEntries) {
    fail(`${path} has too many entries (max ${options.maxEntries})`);
  }
  const out: Record<string, string> = {};
  for (const key of keys) {
    if (!key || key.length > options.maxKeyLength) {
      fail(`${path} keys must be non-empty and at most ${options.maxKeyLength} characters`);
    }
    if (/[\x00-\x1f\x7f]/.test(key)) {
      fail(`${path} keys must not contain control characters`);
    }
    const item = value[key];
    if (typeof item !== "string") {
      fail(`${path}.${key} must be a string`);
    }
    if (item.length > options.maxValueLength) {
      fail(`${path}.${key} is too long`);
    }
    if (/[\x00]/.test(item)) {
      fail(`${path}.${key} must not contain NUL characters`);
    }
    if (options.forbidHeaderBreaks && /[\r\n]/.test(item)) {
      fail(`${path}.${key} must not contain CR/LF characters`);
    }
    out[key] = item;
  }
  return out;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host === "::1" ||
    /^127(?:\.[0-9]{1,3}){3}$/.test(host) ||
    host.endsWith(".localhost")
  );
}

function validateMcpUrl(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim()) {
    fail(`${path} must be a non-empty URL`);
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_URL_LENGTH) {
    fail(`${path} is too long (max ${MAX_URL_LENGTH} characters)`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    fail(`${path} must be a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail(`${path} must use http or https`);
  }
  if (!parsed.hostname) {
    fail(`${path} must include a hostname`);
  }
  if (parsed.username || parsed.password) {
    fail(`${path} must not include credentials`);
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    fail(`${path} must use https (http is only allowed for loopback hosts)`);
  }
  return trimmed;
}

const MCP_SERVER_KEYS = new Set([
  "name",
  "transport",
  "server",
  "provider",
  "customUrl",
  "url",
  "headers",
  "command",
  "args",
  "env",
  "toolTimeoutSec",
  "toolPolicy",
  "defaultState",
]);

const BUILTIN_MCP_NAME_RE = /^[A-Za-z0-9_. -]{1,128}$/;

const TOOL_PERMISSIONS = new Set(["allow", "ask", "ask-session", "blocked"]);

function validateMcpServer(
  raw: unknown,
  path: string,
): EnterpriseMcpServer {
  if (!isPlainObject(raw)) {
    fail(`${path} must be an object`);
  }
  assertKnownKeys(raw, MCP_SERVER_KEYS, path);

  const isBuiltin = raw.server !== undefined;
  const name = raw.name;
  if (isBuiltin) {
    if (raw.server !== "websearch") {
      fail(`${path}.server must be "websearch"`);
    }
    if (typeof name !== "string" || !BUILTIN_MCP_NAME_RE.test(name)) {
      fail(`${path}.name must match /^[A-Za-z0-9_. -]{1,128}$/`);
    }
  } else if (typeof name !== "string" || !MCP_NAME_RE.test(name)) {
    fail(`${path}.name must match /^[A-Za-z0-9_.-]{1,128}$/`);
  }

  const out: EnterpriseMcpServer = { name };

  if (isBuiltin) {
    if (
      raw.transport !== undefined ||
      raw.url !== undefined ||
      raw.command !== undefined ||
      raw.args !== undefined ||
      raw.env !== undefined
    ) {
      fail(
        `${path} built-in websearch entry cannot include transport, url, command, args, or env`,
      );
    }
    if (raw.provider !== "custom") {
      fail(`${path}.provider must be "custom"`);
    }
    out.server = "websearch";
    out.provider = "custom";
    out.customUrl = validateMcpUrl(raw.customUrl, `${path}.customUrl`);
    if (raw.headers !== undefined) {
      out.headers = validateStringRecord(raw.headers, `${path}.headers`, {
        maxEntries: MAX_HEADER_ENTRIES,
        maxKeyLength: 256,
        maxValueLength: 8192,
        forbidHeaderBreaks: true,
      });
    }
  } else {
    if (raw.provider !== undefined || raw.customUrl !== undefined) {
      fail(
        `${path} provider and customUrl are only supported for server "websearch"`,
      );
    }
    const transport = raw.transport;
    if (transport !== "http" && transport !== "sse" && transport !== "stdio") {
      fail(`${path}.transport must be "http", "sse", or "stdio"`);
    }
    out.transport = transport;

    if (transport === "http" || transport === "sse") {
      if (
        raw.command !== undefined ||
        raw.args !== undefined ||
        raw.env !== undefined
      ) {
        fail(`${path} for ${transport} transport cannot include command, args, or env`);
      }
      out.url = validateMcpUrl(raw.url, `${path}.url`);
      if (raw.headers !== undefined) {
        out.headers = validateStringRecord(raw.headers, `${path}.headers`, {
          maxEntries: MAX_HEADER_ENTRIES,
          maxKeyLength: 256,
          maxValueLength: 8192,
          forbidHeaderBreaks: true,
        });
      }
    } else {
      if (raw.url !== undefined || raw.headers !== undefined) {
        fail(`${path} for stdio transport cannot include url or headers`);
      }
      if (typeof raw.command !== "string" || !raw.command.trim()) {
        fail(`${path}.command must be a non-empty string`);
      }
      if (raw.command.length > MAX_COMMAND_LENGTH) {
        fail(`${path}.command is too long (max ${MAX_COMMAND_LENGTH} characters)`);
      }
      if (/[\x00-\x1f\x7f]/.test(raw.command)) {
        fail(`${path}.command must not contain control characters`);
      }
      out.command = raw.command;
      if (raw.args !== undefined) {
        if (!Array.isArray(raw.args)) {
          fail(`${path}.args must be an array of strings`);
        }
        if (raw.args.length > MAX_ARGS) {
          fail(`${path}.args has too many entries (max ${MAX_ARGS})`);
        }
        out.args = raw.args.map((item, index) => {
          if (typeof item !== "string") {
            fail(`${path}.args[${index}] must be a string`);
          }
          if (item.length > MAX_ARG_LENGTH) {
            fail(`${path}.args[${index}] is too long (max ${MAX_ARG_LENGTH} characters)`);
          }
          return item;
        });
      }
      if (raw.env !== undefined) {
        out.env = validateStringRecord(raw.env, `${path}.env`, {
          maxEntries: MAX_ENV_ENTRIES,
          maxKeyLength: 256,
          maxValueLength: 8192,
        });
      }
    }
  }

  if (raw.toolTimeoutSec !== undefined) {
    const timeout = raw.toolTimeoutSec;
    if (
      typeof timeout !== "number" ||
      !Number.isInteger(timeout) ||
      timeout < 5 ||
      timeout > 3600
    ) {
      fail(`${path}.toolTimeoutSec must be an integer between 5 and 3600`);
    }
    out.toolTimeoutSec = timeout;
  }

  if (raw.toolPolicy !== undefined) {
    if (!isPlainObject(raw.toolPolicy)) {
      fail(`${path}.toolPolicy must be an object`);
    }
    const keys = Object.keys(raw.toolPolicy);
    if (keys.length > MAX_TOOL_POLICY_ENTRIES) {
      fail(`${path}.toolPolicy has too many entries (max ${MAX_TOOL_POLICY_ENTRIES})`);
    }
    const policy: Record<string, "allow" | "ask" | "ask-session" | "blocked"> =
      {};
    for (const key of keys) {
      if (!key || key.length > 128) {
        fail(`${path}.toolPolicy keys must be non-empty and at most 128 characters`);
      }
      const value = raw.toolPolicy[key];
      if (typeof value !== "string" || !TOOL_PERMISSIONS.has(value)) {
        fail(
          `${path}.toolPolicy.${key} must be "allow", "ask", "ask-session", or "blocked"`,
        );
      }
      policy[key] = value as "allow" | "ask" | "ask-session" | "blocked";
    }
    out.toolPolicy = policy;
  }

  if (raw.defaultState !== undefined) {
    if (raw.defaultState !== "on" && raw.defaultState !== "off") {
      fail(`${path}.defaultState must be "on" or "off"`);
    }
    out.defaultState = raw.defaultState;
  }

  return out;
}

/* -------------------------------------------------------------------------- */
/* Desktop managed-profile whitelist                                          */
/* -------------------------------------------------------------------------- */

export const DESKTOP_MANAGED_PROFILE_KEYS = [
  "managedMcpServers",
  "allowedPluginMarketplaces",
  "orgPluginSettings",
  "claudeCodeSettings",
  "overrideClaudeCodeSettings",
  "disableBundledSkills",
  "skillBundles",
  "userPluginMarketplacesEnabled",
  "userPluginUploadsEnabled",
  "isLocalDevMcpEnabled",
  "allowedPluginMcpServers",
  "deniedPluginMcpServers",
  "mcpToolTimeoutSec",
  "toolSearchEnabled",
  "organizationInstructions",
  "organizationAnnouncement",
  "skillCreationEnabled",
  "skillScanningEnabled",
  "skillScanningAllowedFingerprints",
  "allowManagedHooksOnly",
  "allowManagedPermissionRulesOnly",
  "disableBypassPermissionsMode",
  "codeDefaultPermissionMode",
  "claudeCodeProcessWrapperEnabled",
  "disableSideloadFlags",
  "disableCommandPluginSources",
  "coworkEgressAllowedHosts",
] as const;

const DESKTOP_MANAGED_PROFILE_KEY_SET = new Set<string>(
  DESKTOP_MANAGED_PROFILE_KEYS,
);

const DESKTOP_BOOLEAN_KEYS = new Set<string>([
  "disableBundledSkills",
  "userPluginMarketplacesEnabled",
  "userPluginUploadsEnabled",
  "isLocalDevMcpEnabled",
  "toolSearchEnabled",
  "skillCreationEnabled",
  "skillScanningEnabled",
  "allowManagedHooksOnly",
  "allowManagedPermissionRulesOnly",
  "disableBypassPermissionsMode",
  "claudeCodeProcessWrapperEnabled",
  "disableSideloadFlags",
  "disableCommandPluginSources",
]);

const DESKTOP_STRING_KEYS = new Set<string>([
  "organizationInstructions",
  "organizationAnnouncement",
  "codeDefaultPermissionMode",
]);

const DESKTOP_OBJECT_KEYS = new Set<string>([
  "claudeCodeSettings",
  "overrideClaudeCodeSettings",
  "orgPluginSettings",
]);

const DESKTOP_STRING_ARRAY_KEYS = new Set<string>([
  "allowedPluginMcpServers",
  "deniedPluginMcpServers",
  "skillScanningAllowedFingerprints",
  "coworkEgressAllowedHosts",
]);

const DESKTOP_ANY_ARRAY_KEYS = new Set<string>([
  "allowedPluginMarketplaces",
  "skillBundles",
]);

const MAX_DESKTOP_ARRAY_ENTRIES = 1000;
const MAX_DESKTOP_STRING_LENGTH = 100_000;

export function isDesktopManagedProfileKey(key: string): boolean {
  return DESKTOP_MANAGED_PROFILE_KEY_SET.has(key);
}

/** Validate the Desktop `managedMcpServers` array (also used by desktop-config). */
export function validateDesktopMcpServers(value: unknown): EnterpriseMcpServer[] {
  if (!Array.isArray(value)) {
    fail("desktopProfile.managedMcpServers must be an array");
  }
  if (value.length > MAX_MCP_SERVERS) {
    fail(
      `desktopProfile.managedMcpServers supports at most ${MAX_MCP_SERVERS} servers`,
    );
  }
  const names = new Set<string>();
  return value.map((entry, index) => {
    const server = validateMcpServer(
      entry,
      `desktopProfile.managedMcpServers[${index}]`,
    );
    if (names.has(server.name)) {
      fail(
        `desktopProfile.managedMcpServers has duplicate server name "${server.name}"`,
      );
    }
    names.add(server.name);
    return server;
  });
}

/** Validate and normalize one whitelisted Desktop managed-profile key value. */
export function validateDesktopManagedProfileEntry(
  key: string,
  value: unknown,
  path = `desktopProfile.${key}`,
): unknown {
  if (!isDesktopManagedProfileKey(key)) {
    fail(`desktopProfile has unknown key "${key}"`);
  }
  if (DESKTOP_BOOLEAN_KEYS.has(key)) {
    return requireBoolean(value, path);
  }
  if (DESKTOP_STRING_KEYS.has(key)) {
    const text = requireString(value, path);
    const max = key === "codeDefaultPermissionMode" ? 128 : MAX_DESKTOP_STRING_LENGTH;
    if (text.length > max) {
      fail(`${path} is too long (max ${max} characters)`);
    }
    if (/[\x00]/.test(text)) {
      fail(`${path} must not contain NUL characters`);
    }
    return text;
  }
  if (key === "mcpToolTimeoutSec") {
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > 3600
    ) {
      fail(`${path} must be an integer between 1 and 3600`);
    }
    return value;
  }
  if (key === "managedMcpServers") {
    return validateDesktopMcpServers(value);
  }
  if (DESKTOP_OBJECT_KEYS.has(key)) {
    return validateRawJsonObject(value, path, MAX_RAW_SECTION_BYTES);
  }
  if (DESKTOP_STRING_ARRAY_KEYS.has(key)) {
    if (!Array.isArray(value)) {
      fail(`${path} must be an array of strings`);
    }
    if (value.length > MAX_DESKTOP_ARRAY_ENTRIES) {
      fail(`${path} has too many entries (max ${MAX_DESKTOP_ARRAY_ENTRIES})`);
    }
    return value.map((item, index) => {
      if (typeof item !== "string") {
        fail(`${path}[${index}] must be a string`);
      }
      if (item.length > MAX_DESKTOP_STRING_LENGTH) {
        fail(`${path}[${index}] is too long`);
      }
      return item;
    });
  }
  if (DESKTOP_ANY_ARRAY_KEYS.has(key)) {
    if (!Array.isArray(value)) {
      fail(`${path} must be an array`);
    }
    if (value.length > MAX_DESKTOP_ARRAY_ENTRIES) {
      fail(`${path} has too many entries (max ${MAX_DESKTOP_ARRAY_ENTRIES})`);
    }
    const cloned = cloneJsonValue(value, path) as unknown[];
    if (Buffer.byteLength(JSON.stringify(cloned), "utf8") > MAX_RAW_SECTION_BYTES) {
      fail(`${path} exceeds ${MAX_RAW_SECTION_BYTES} bytes`);
    }
    return cloned;
  }
  fail(path + ` has unsupported key`);
}

export function validateDesktopProfileObject(
  raw: unknown,
  path = "desktopProfile",
): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    fail(`${path} must be an object`);
  }
  assertKnownKeys(raw, DESKTOP_MANAGED_PROFILE_KEY_SET, path);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    out[key] = validateDesktopManagedProfileEntry(
      key,
      raw[key],
      `${path}.${key}`,
    );
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Policy normalization                                                       */
/* -------------------------------------------------------------------------- */

const POLICY_KEYS = new Set([
  "version",
  "updatedAt",
  "mcp",
  "skills",
  "plugins",
  "claudeCodeSettings",
  "desktopProfile",
]);

const MCP_KEYS = new Set([
  "servers",
  "disableLocalMcpServers",
  "allowManagedMcpServersOnly",
]);

const SKILLS_KEYS = new Set([
  "disableBundledSkills",
  "disableSkillShellExecution",
  "skillOverrides",
]);

const PLUGINS_KEYS = new Set([
  "userPluginMarketplacesEnabled",
  "userPluginUploadsEnabled",
]);

const SKILL_OVERRIDE_STATES = new Set([
  "on",
  "name-only",
  "user-invocable-only",
  "off",
]);

function emptyEnterprisePolicy(): EnterprisePolicy {
  return {
    version: 1,
    updatedAt: null,
    mcp: { servers: [] },
    skills: {},
    plugins: {},
    claudeCodeSettings: {},
    desktopProfile: {},
  };
}

/** Validate and normalize a raw/partial enterprise policy object. */
export function normalizeEnterprisePolicy(input: unknown): EnterprisePolicy {
  if (input === undefined) {
    return emptyEnterprisePolicy();
  }
  if (!isPlainObject(input)) {
    fail("policy must be an object");
  }
  assertNoDangerousKeys(input, "policy");

  let rawText: string | undefined;
  try {
    rawText = JSON.stringify(input);
  } catch {
    fail("policy must be JSON-serializable");
  }
  if (typeof rawText !== "string") {
    fail("policy must be JSON-serializable");
  }
  if (Buffer.byteLength(rawText, "utf8") > MAX_POLICY_BYTES) {
    fail(`policy exceeds ${MAX_POLICY_BYTES} bytes`);
  }

  assertKnownKeys(input, POLICY_KEYS, "policy");

  if (input.version !== undefined && input.version !== 1) {
    fail("policy.version must be 1");
  }

  let updatedAt: string | null = null;
  if (input.updatedAt !== undefined && input.updatedAt !== null) {
    if (
      typeof input.updatedAt !== "string" ||
      Number.isNaN(Date.parse(input.updatedAt))
    ) {
      fail("policy.updatedAt must be an ISO timestamp string or null");
    }
    updatedAt = input.updatedAt;
  }

  const mcp: EnterprisePolicy["mcp"] = { servers: [] };
  if (input.mcp !== undefined) {
    if (!isPlainObject(input.mcp)) {
      fail("policy.mcp must be an object");
    }
    assertKnownKeys(input.mcp, MCP_KEYS, "policy.mcp");
    if (input.mcp.servers !== undefined) {
      if (!Array.isArray(input.mcp.servers)) {
        fail("policy.mcp.servers must be an array");
      }
      if (input.mcp.servers.length > MAX_MCP_SERVERS) {
        fail(`policy.mcp.servers supports at most ${MAX_MCP_SERVERS} servers`);
      }
      const names = new Set<string>();
      mcp.servers = input.mcp.servers.map((entry, index) => {
        const server = validateMcpServer(
          entry,
          `policy.mcp.servers[${index}]`,
        );
        if (names.has(server.name)) {
          fail(`policy.mcp.servers has duplicate server name "${server.name}"`);
        }
        names.add(server.name);
        return server;
      });
    }
    if (input.mcp.disableLocalMcpServers !== undefined) {
      mcp.disableLocalMcpServers = requireBoolean(
        input.mcp.disableLocalMcpServers,
        "policy.mcp.disableLocalMcpServers",
      );
    }
    if (input.mcp.allowManagedMcpServersOnly !== undefined) {
      mcp.allowManagedMcpServersOnly = requireBoolean(
        input.mcp.allowManagedMcpServersOnly,
        "policy.mcp.allowManagedMcpServersOnly",
      );
    }
  }

  const skills: EnterprisePolicy["skills"] = {};
  if (input.skills !== undefined) {
    if (!isPlainObject(input.skills)) {
      fail("policy.skills must be an object");
    }
    assertKnownKeys(input.skills, SKILLS_KEYS, "policy.skills");
    if (input.skills.disableBundledSkills !== undefined) {
      skills.disableBundledSkills = requireBoolean(
        input.skills.disableBundledSkills,
        "policy.skills.disableBundledSkills",
      );
    }
    if (input.skills.disableSkillShellExecution !== undefined) {
      skills.disableSkillShellExecution = requireBoolean(
        input.skills.disableSkillShellExecution,
        "policy.skills.disableSkillShellExecution",
      );
    }
    if (input.skills.skillOverrides !== undefined) {
      if (!isPlainObject(input.skills.skillOverrides)) {
        fail("policy.skills.skillOverrides must be an object");
      }
      const keys = Object.keys(input.skills.skillOverrides);
      if (keys.length > MAX_SKILL_OVERRIDES) {
        fail(
          `policy.skills.skillOverrides has too many entries (max ${MAX_SKILL_OVERRIDES})`,
        );
      }
      const overrides: Record<string, SkillOverrideState> = {};
      for (const key of keys) {
        if (!key || key.length > 256) {
          fail("policy.skills.skillOverrides keys must be non-empty and at most 256 characters");
        }
        const value = input.skills.skillOverrides[key];
        if (typeof value !== "string" || !SKILL_OVERRIDE_STATES.has(value)) {
          fail(
            `policy.skills.skillOverrides.${key} must be "on", "name-only", "user-invocable-only", or "off"`,
          );
        }
        overrides[key] = value as SkillOverrideState;
      }
      skills.skillOverrides = overrides;
    }
  }

  const plugins: EnterprisePolicy["plugins"] = {};
  if (input.plugins !== undefined) {
    if (!isPlainObject(input.plugins)) {
      fail("policy.plugins must be an object");
    }
    assertKnownKeys(input.plugins, PLUGINS_KEYS, "policy.plugins");
    if (input.plugins.userPluginMarketplacesEnabled !== undefined) {
      plugins.userPluginMarketplacesEnabled = requireBoolean(
        input.plugins.userPluginMarketplacesEnabled,
        "policy.plugins.userPluginMarketplacesEnabled",
      );
    }
    if (input.plugins.userPluginUploadsEnabled !== undefined) {
      plugins.userPluginUploadsEnabled = requireBoolean(
        input.plugins.userPluginUploadsEnabled,
        "policy.plugins.userPluginUploadsEnabled",
      );
    }
  }

  const claudeCodeSettings =
    input.claudeCodeSettings === undefined
      ? {}
      : validateRawJsonObject(
          input.claudeCodeSettings,
          "policy.claudeCodeSettings",
        );

  const desktopProfile =
    input.desktopProfile === undefined
      ? {}
      : validateDesktopProfileObject(input.desktopProfile, "policy.desktopProfile");

  const policy: EnterprisePolicy = {
    version: 1,
    updatedAt,
    mcp,
    skills,
    plugins,
    claudeCodeSettings,
    desktopProfile,
  };

  const normalizedBytes = Buffer.byteLength(JSON.stringify(policy), "utf8");
  if (normalizedBytes > MAX_POLICY_BYTES) {
    fail(`policy exceeds ${MAX_POLICY_BYTES} bytes`);
  }

  return policy;
}

/* -------------------------------------------------------------------------- */
/* Storage                                                                    */
/* -------------------------------------------------------------------------- */

let lastPolicyRaw: unknown = undefined;
let lastPolicyNormalized: EnterprisePolicy | null = null;

export function getEnterprisePolicy(): EnterprisePolicy {
  const stored = getSetting<unknown>(ENTERPRISE_POLICY_SETTING_KEY, null);
  if (stored === null || stored === undefined) {
    return emptyEnterprisePolicy();
  }
  if (stored === lastPolicyRaw && lastPolicyNormalized) {
    return lastPolicyNormalized;
  }
  try {
    const normalized = normalizeEnterprisePolicy(stored);
    lastPolicyRaw = stored;
    lastPolicyNormalized = normalized;
    return normalized;
  } catch {
    return emptyEnterprisePolicy();
  }
}

export function setEnterprisePolicy(input: unknown): EnterprisePolicy {
  const normalized = normalizeEnterprisePolicy(input);
  const policy: EnterprisePolicy = {
    ...normalized,
    version: ENTERPRISE_POLICY_VERSION,
    updatedAt: new Date().toISOString(),
  };
  setSetting(ENTERPRISE_POLICY_SETTING_KEY, policy);
  return policy;
}

export function clearEnterprisePolicy(): void {
  setSetting(ENTERPRISE_POLICY_SETTING_KEY, null);
}

/* -------------------------------------------------------------------------- */
/* Derivations                                                                */
/* -------------------------------------------------------------------------- */

export function claudeCodeMcpEntry(server: EnterpriseMcpServer): Record<string, unknown> {
  if (server.server === "websearch") {
    const entry: Record<string, unknown> = {
      type: "http",
      url: server.customUrl,
    };
    if (server.headers && Object.keys(server.headers).length > 0) {
      entry.headers = { ...server.headers };
    }
    return entry;
  }
  if (server.transport === "stdio") {
    const entry: Record<string, unknown> = {
      type: "stdio",
      command: server.command,
    };
    if (server.args && server.args.length > 0) {
      entry.args = [...server.args];
    }
    if (server.env && Object.keys(server.env).length > 0) {
      entry.env = { ...server.env };
    }
    return entry;
  }
  const entry: Record<string, unknown> = {
    type: server.transport,
    url: server.url,
  };
  if (server.headers && Object.keys(server.headers).length > 0) {
    entry.headers = { ...server.headers };
  }
  return entry;
}

export function desktopMcpEntry(server: EnterpriseMcpServer): Record<string, unknown> {
  if (server.server === "websearch") {
    const entry: Record<string, unknown> = {
      name: server.name,
      server: "websearch",
      provider: server.provider,
      customUrl: server.customUrl,
    };
    if (server.headers && Object.keys(server.headers).length > 0) {
      entry.headers = { ...server.headers };
    }
    if (server.toolTimeoutSec !== undefined) {
      entry.toolTimeoutSec = server.toolTimeoutSec;
    }
    if (server.toolPolicy && Object.keys(server.toolPolicy).length > 0) {
      entry.toolPolicy = { ...server.toolPolicy };
    }
    if (server.defaultState !== undefined) {
      entry.defaultState = server.defaultState;
    }
    return entry;
  }
  const entry: Record<string, unknown> = {
    name: server.name,
    transport: server.transport,
  };
  if (server.transport === "stdio") {
    entry.command = server.command;
    if (server.args && server.args.length > 0) {
      entry.args = [...server.args];
    }
    if (server.env && Object.keys(server.env).length > 0) {
      entry.env = { ...server.env };
    }
  } else {
    entry.url = server.url;
    if (server.headers && Object.keys(server.headers).length > 0) {
      entry.headers = { ...server.headers };
    }
  }
  if (server.toolTimeoutSec !== undefined) {
    entry.toolTimeoutSec = server.toolTimeoutSec;
  }
  if (server.toolPolicy && Object.keys(server.toolPolicy).length > 0) {
    entry.toolPolicy = { ...server.toolPolicy };
  }
  if (server.defaultState !== undefined) {
    entry.defaultState = server.defaultState;
  }
  return entry;
}

/** Build Claude Code managed settings (`.mcp.json`-shaped MCP servers). */
export function buildClaudeCodeManagedSettings(
  policy: EnterprisePolicy = getEnterprisePolicy(),
): Record<string, unknown> {
  const settings: Record<string, unknown> = { ...policy.claudeCodeSettings };

  if (policy.mcp.servers.length > 0) {
    const managedMcpServers: Record<string, unknown> = {};
    for (const server of policy.mcp.servers) {
      managedMcpServers[server.name] = claudeCodeMcpEntry(server);
    }
    settings.managedMcpServers = managedMcpServers;
  }

  if (policy.mcp.disableLocalMcpServers !== undefined) {
    settings.disableLocalMcpServers = policy.mcp.disableLocalMcpServers;
  }
  if (policy.mcp.allowManagedMcpServersOnly !== undefined) {
    settings.allowManagedMcpServersOnly = policy.mcp.allowManagedMcpServersOnly;
  }
  if (policy.skills.disableBundledSkills !== undefined) {
    settings.disableBundledSkills = policy.skills.disableBundledSkills;
  }
  if (policy.skills.disableSkillShellExecution !== undefined) {
    settings.disableSkillShellExecution = policy.skills.disableSkillShellExecution;
  }
  if (
    policy.skills.skillOverrides &&
    Object.keys(policy.skills.skillOverrides).length > 0
  ) {
    settings.skillOverrides = { ...policy.skills.skillOverrides };
  }

  return settings;
}

/** Build Claude Desktop managed-profile keys from the policy. */
export function buildDesktopManagedProfile(
  policy: EnterprisePolicy = getEnterprisePolicy(),
): Record<string, unknown> {
  const profile: Record<string, unknown> = {};

  if (policy.mcp.servers.length > 0) {
    profile.managedMcpServers = policy.mcp.servers.map(desktopMcpEntry);
  }
  if (policy.mcp.disableLocalMcpServers !== undefined) {
    profile.isLocalDevMcpEnabled = !policy.mcp.disableLocalMcpServers;
  }
  if (policy.mcp.allowManagedMcpServersOnly === true) {
    profile.isLocalDevMcpEnabled = false;
  }
  if (policy.skills.disableBundledSkills !== undefined) {
    profile.disableBundledSkills = policy.skills.disableBundledSkills;
  }
  if (policy.plugins.userPluginMarketplacesEnabled !== undefined) {
    profile.userPluginMarketplacesEnabled =
      policy.plugins.userPluginMarketplacesEnabled;
  }
  if (policy.plugins.userPluginUploadsEnabled !== undefined) {
    profile.userPluginUploadsEnabled = policy.plugins.userPluginUploadsEnabled;
  }

  const claudeCode = buildClaudeCodeManagedSettings(policy);
  if (Object.keys(claudeCode).length > 0) {
    profile.claudeCodeSettings = claudeCode;
  }

  // Raw expert overrides win over derived keys.
  for (const [key, value] of Object.entries(policy.desktopProfile)) {
    profile[key] = value;
  }

  return profile;
}

/** Aggregate view used by the admin API. */
export function enterprisePolicyView(): {
  policy: EnterprisePolicy;
  derived: {
    claudeCodeSettings: Record<string, unknown>;
    desktopProfile: Record<string, unknown>;
  };
} {
  const policy = getEnterprisePolicy();
  return {
    policy,
    derived: {
      claudeCodeSettings: buildClaudeCodeManagedSettings(policy),
      desktopProfile: buildDesktopManagedProfile(policy),
    },
  };
}
