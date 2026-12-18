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
export const WEB_SEARCH_CONNECTOR_NAME = "Web search";
export const WEB_SEARCH_MCP_PATH = "/mcp/web-search";

export function webSearchMcpUrl(origin: string, token?: string | null): string {
  const base = `${origin.replace(/\/+$/, "")}${WEB_SEARCH_MCP_PATH}`;
  return token ? `${base}/${encodeURIComponent(token)}` : base;
}

export function isManagedWebSearchEntry(server: EnterpriseMcpServer): boolean {
  if (server.server === "websearch") {
    return (
      typeof server.customUrl === "string" &&
      server.customUrl.includes(WEB_SEARCH_MCP_PATH)
    );
  }
  return (
    server.name === WEB_SEARCH_MCP_SERVER_NAME &&
    typeof server.url === "string" &&
    server.url.includes(WEB_SEARCH_MCP_PATH)
  );
}

function buildManagedConnector(
  existing: EnterpriseMcpServer | null,
  url: string,
): EnterpriseMcpServer {
  const next: EnterpriseMcpServer = {
    name:
      existing?.server === "websearch" && existing.name
        ? existing.name
        : WEB_SEARCH_CONNECTOR_NAME,
    server: "websearch",
    provider: "custom",
    customUrl: url,
  };
  if (existing?.headers) {
    const kept = Object.fromEntries(
      Object.entries(existing.headers).filter(
        ([name]) => !/^(authorization|x-api-key)$/i.test(name),
      ),
    );
    if (Object.keys(kept).length > 0) next.headers = kept;
  }
  if (existing?.toolTimeoutSec !== undefined) {
    next.toolTimeoutSec = existing.toolTimeoutSec;
  }
  next.toolPolicy = {
    web_search: "allow",
    ...(existing?.toolPolicy ?? {}),
  };
  next.defaultState = existing?.defaultState ?? "on";
  return next;
}

/**
 * Add, update, or remove Relay's managed Web Search connector in enterprise
 * policy. Claude Desktop receives the built-in `server: "websearch"` connector
 * (custom provider pointed at Relay's tokenized endpoint); Claude Code receives
 * the equivalent managed HTTP MCP entry derived in enterprise-policy.
 */
export function syncWebSearchEnterpriseConnector(
  enabled: boolean,
  origin: string,
  token?: string | null,
): boolean {
  const policy = getEnterprisePolicy();
  const servers = policy.mcp.servers.map((server) => ({ ...server }));
  const managedIndices = servers
    .map((server, index) => (isManagedWebSearchEntry(server) ? index : -1))
    .filter((index) => index >= 0);

  if (!enabled) {
    if (managedIndices.length === 0) return false;
    setEnterprisePolicy({
      ...policy,
      mcp: {
        ...policy.mcp,
        servers: servers.filter((server) => !isManagedWebSearchEntry(server)),
      },
    });
    return true;
  }

  const firstIndex = managedIndices.length > 0 ? managedIndices[0]! : -1;
  const existing = firstIndex >= 0 ? servers[firstIndex]! : null;
  const next = buildManagedConnector(
    existing,
    webSearchMcpUrl(origin, token),
  );
  if (
    firstIndex >= 0 &&
    managedIndices.length === 1 &&
    JSON.stringify(existing) === JSON.stringify(next)
  ) {
    return false;
  }

  const updated: EnterpriseMcpServer[] = [];
  for (let index = 0; index < servers.length; index += 1) {
    const server = servers[index]!;
    if (index === firstIndex) updated.push(next);
    else if (!isManagedWebSearchEntry(server)) updated.push(server);
  }
  if (firstIndex < 0) updated.push(next);
  setEnterprisePolicy({
    ...policy,
    mcp: { ...policy.mcp, servers: updated },
  });
  return true;
}

function tokenizedUrlFromExisting(
  existingUrl: string | undefined,
  token: string,
): string | null {
  if (!existingUrl) return null;
  try {
    const parsed = new URL(existingUrl);
    const markerAt = parsed.pathname.indexOf(WEB_SEARCH_MCP_PATH);
    if (markerAt < 0) return null;
    const basePath = parsed.pathname.slice(
      0,
      markerAt + WEB_SEARCH_MCP_PATH.length,
    );
    return `${parsed.origin}${basePath}/${encodeURIComponent(token)}`;
  } catch {
    return null;
  }
}

/**
 * Startup migration for policies created before the built-in Web Search
 * connector: convert the legacy custom MCP entry (or normalize an existing
 * built-in connector) to the tokenized built-in connector.
 */
export function migrateWebSearchEnterpriseConnector(): boolean {
  const config = getWebSearchConfig();
  if (!config.mcpEnabled) return false;
  const token = ensureWebSearchMcpToken();
  const policy = getEnterprisePolicy();
  const servers = policy.mcp.servers.map((server) => ({ ...server }));
  const managedIndices = servers
    .map((server, index) => (isManagedWebSearchEntry(server) ? index : -1))
    .filter((index) => index >= 0);
  if (managedIndices.length === 0) return false;

  const firstIndex = managedIndices[0]!;
  const existing = servers[firstIndex]!;
  const existingUrl =
    existing.server === "websearch" ? existing.customUrl : existing.url;
  const url = tokenizedUrlFromExisting(existingUrl, token);
  if (!url) return false;
  const next = buildManagedConnector(existing, url);

  const updated: EnterpriseMcpServer[] = [];
  for (let index = 0; index < servers.length; index += 1) {
    const server = servers[index]!;
    if (index === firstIndex) updated.push(next);
    else if (!isManagedWebSearchEntry(server)) updated.push(server);
  }
  if (JSON.stringify(updated) === JSON.stringify(servers)) return false;
  setEnterprisePolicy({
    ...policy,
    mcp: { ...policy.mcp, servers: updated },
  });
  return true;
}
