import {
  getEnterprisePolicy,
  setEnterprisePolicy,
  type EnterpriseMcpServer,
} from "./enterprise-policy";
import {
  ensureWebSearchMcpToken,
  getWebSearchConfig,
} from "./server-tools";

export const WEB_SEARCH_MCP_SERVER_NAME = "relay-web-search";
export const WEB_SEARCH_MCP_PATH = "/mcp/web-search";

export function webSearchMcpUrl(origin: string, token?: string | null): string {
  const base = `${origin.replace(/\/+$/, "")}${WEB_SEARCH_MCP_PATH}`;
  return token ? `${base}/${encodeURIComponent(token)}` : base;
}

function preserveServerFields(
  existing: EnterpriseMcpServer | null,
  url: string,
): EnterpriseMcpServer {
  const next: EnterpriseMcpServer = {
    name: WEB_SEARCH_MCP_SERVER_NAME,
    transport: "http",
    url,
  };
  if (existing) {
    if (existing.headers) next.headers = { ...existing.headers };
    if (existing.toolTimeoutSec !== undefined) {
      next.toolTimeoutSec = existing.toolTimeoutSec;
    }
    if (existing.toolPolicy) next.toolPolicy = { ...existing.toolPolicy };
    if (existing.defaultState !== undefined) {
      next.defaultState = existing.defaultState;
    }
  }
  return next;
}

/**
 * Add or remove the Relay-hosted web-search MCP server from enterprise policy.
 * The managed URL includes the auto-generated URL token so clients do not need
 * manual credential headers. Existing headers/tool settings are preserved.
 */
export function syncWebSearchEnterpriseMcp(
  enabled: boolean,
  origin: string,
  token?: string | null,
): boolean {
  const policy = getEnterprisePolicy();
  const servers = policy.mcp.servers.map((server) => ({ ...server }));
  const index = servers.findIndex(
    (server) => server.name === WEB_SEARCH_MCP_SERVER_NAME,
  );

  if (!enabled) {
    if (index < 0) return false;
    servers.splice(index, 1);
    setEnterprisePolicy({
      ...policy,
      mcp: { ...policy.mcp, servers },
    });
    return true;
  }

  const url = webSearchMcpUrl(origin, token);
  const existing = index >= 0 ? servers[index] : null;
  if (
    existing &&
    existing.transport === "http" &&
    existing.url === url &&
    existing.command === undefined &&
    existing.args === undefined &&
    existing.env === undefined
  ) {
    return false;
  }

  const next = preserveServerFields(existing, url);
  if (index >= 0) servers[index] = next;
  else servers.push(next);
  setEnterprisePolicy({
    ...policy,
    mcp: { ...policy.mcp, servers },
  });
  return true;
}

/**
 * One-time/idempotent startup migration for policies created before URL tokens:
 * appends the persisted MCP token to an existing relay-web-search URL.
 */
export function migrateWebSearchMcpUrlToken(): boolean {
  const config = getWebSearchConfig();
  if (!config.mcpEnabled) return false;
  const token = ensureWebSearchMcpToken();
  const policy = getEnterprisePolicy();
  const servers = policy.mcp.servers.map((server) => ({ ...server }));
  const index = servers.findIndex(
    (server) => server.name === WEB_SEARCH_MCP_SERVER_NAME,
  );
  if (index < 0) return false;
  const current = servers[index]!;
  if (typeof current.url !== "string") return false;
  const markerAt = current.url.indexOf(WEB_SEARCH_MCP_PATH);
  if (markerAt < 0) return false;
  const base = current.url.slice(0, markerAt + WEB_SEARCH_MCP_PATH.length);
  const nextUrl = `${base}/${encodeURIComponent(token)}`;
  if (current.url === nextUrl) return false;
  servers[index] = preserveServerFields(current, nextUrl);
  setEnterprisePolicy({
    ...policy,
    mcp: { ...policy.mcp, servers },
  });
  return true;
}
