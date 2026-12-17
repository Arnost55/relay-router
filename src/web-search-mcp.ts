import {
  getEnterprisePolicy,
  setEnterprisePolicy,
  type EnterpriseMcpServer,
} from "./enterprise-policy";

export const WEB_SEARCH_MCP_SERVER_NAME = "relay-web-search";
export const WEB_SEARCH_MCP_PATH = "/mcp/web-search";

export function webSearchMcpUrl(origin: string): string {
  return `${origin.replace(/\/+$/, "")}${WEB_SEARCH_MCP_PATH}`;
}

/**
 * Add or remove the Relay-hosted web-search MCP server from enterprise policy.
 * Existing headers/tool settings on the managed entry are preserved so admins
 * can attach their own Relay credential in Enterprise -> MCP servers.
 */
export function syncWebSearchEnterpriseMcp(
  enabled: boolean,
  origin: string,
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

  const url = webSearchMcpUrl(origin);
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
  if (index >= 0) servers[index] = next;
  else servers.push(next);
  setEnterprisePolicy({
    ...policy,
    mcp: { ...policy.mcp, servers },
  });
  return true;
}
