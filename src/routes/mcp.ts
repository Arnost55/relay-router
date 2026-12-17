import { Hono } from "hono";
import { authenticate } from "../auth";
import { config } from "../config";
import { timingSafeEqualString } from "../constant-time";
import { bodyLimitMiddleware, MAX_PUBLIC_JSON_BYTES } from "../body-limit";
import { checkRateLimitShared } from "../limits";
import {
  executeWebSearch,
  getWebSearchMcpToken,
  resolveWebSearchProvider,
  type WebSearchResult,
} from "../server-tools";
import {
  WEB_SEARCH_MCP_PATH,
  WEB_SEARCH_MCP_SERVER_NAME,
} from "../web-search-mcp";

export const mcp = new Hono();

mcp.use("*", bodyLimitMiddleware(MAX_PUBLIC_JSON_BYTES));

const PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
]);
const FALLBACK_PROTOCOL_VERSION = "2025-06-18";
const MAX_MCP_QUERY_LENGTH = 2000;
const MAX_DOMAIN_FILTERS = 100;

type JsonRpcId = string | number | null;

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: JsonRpcId;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

function rpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
) {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function toolError(text: string) {
  return {
    content: [{ type: "text", text }],
    isError: true,
  };
}

function parseDomainFilter(value: unknown, label: string): string[] | string {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return `${label} must be an array of strings`;
  if (value.length > MAX_DOMAIN_FILTERS) {
    return `${label} supports at most ${MAX_DOMAIN_FILTERS} entries`;
  }
  for (const item of value) {
    if (typeof item !== "string" || !item.trim() || item.length > 253) {
      return `${label} must contain non-empty domain strings`;
    }
  }
  return value.map((item) => item.trim());
}

function formatSearchResults(results: WebSearchResult[]): string {
  if (!results.length) return "No web search results found.";
  return results
    .map((result, index) => {
      const lines = [`${index + 1}. ${result.title}`, result.url];
      if (result.snippet) lines.push(result.snippet);
      if (result.page_age !== undefined && result.page_age !== null) {
        lines.push(`Age: ${result.page_age}`);
      }
      return lines.join("\n");
    })
    .join("\n\n");
}

async function handleToolCall(
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  const name = params.name;
  if (typeof name !== "string" || !name) {
    throw new RpcError(-32602, "Invalid params: name is required");
  }
  if (name !== "web_search") {
    throw new RpcError(-32602, `Unknown tool: ${name}`);
  }
  const rawArgs = params.arguments;
  if (
    rawArgs !== undefined &&
    (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))
  ) {
    return toolError("Arguments must be an object.");
  }
  const args = (rawArgs ?? {}) as Record<string, unknown>;
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query) {
    return toolError("query is required and must be a non-empty string.");
  }
  if (query.length > MAX_MCP_QUERY_LENGTH) {
    return toolError(
      `query is too long (maximum ${MAX_MCP_QUERY_LENGTH} characters).`,
    );
  }
  const allowed = parseDomainFilter(args.allowed_domains, "allowed_domains");
  if (typeof allowed === "string") return toolError(allowed);
  const blocked = parseDomainFilter(args.blocked_domains, "blocked_domains");
  if (typeof blocked === "string") return toolError(blocked);

  const outcome = await executeWebSearch(
    query,
    {
      name: "web_search",
      type: "web_search",
      maxUses: 1,
      allowedDomains: allowed,
      blockedDomains: blocked,
    },
    signal,
  );
  if (outcome.error) {
    return toolError(`Web search failed: ${outcome.error}`);
  }
  return {
    content: [
      {
        type: "text",
        text: formatSearchResults(outcome.results),
      },
    ],
  };
}

class RpcError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

async function handleRpcRequest(
  message: JsonRpcMessage,
  signal: AbortSignal,
): Promise<unknown> {
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    throw new RpcError(-32600, "Invalid Request");
  }
  const method = message.method;
  const params =
    message.params &&
    typeof message.params === "object" &&
    !Array.isArray(message.params)
      ? (message.params as Record<string, unknown>)
      : {};

  if (method === "initialize") {
    const requested =
      typeof params.protocolVersion === "string"
        ? params.protocolVersion
        : FALLBACK_PROTOCOL_VERSION;
    const protocolVersion = PROTOCOL_VERSIONS.has(requested)
      ? requested
      : FALLBACK_PROTOCOL_VERSION;
    return {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: WEB_SEARCH_MCP_SERVER_NAME,
        version: config.version,
      },
      instructions:
        "Search the web through Relay's configured web-search backend.",
    };
  }

  if (method === "ping") return {};

  if (method === "tools/list") {
    if (resolveWebSearchProvider() === "none") {
      return { tools: [] };
    }
    return {
      tools: [
        {
          name: "web_search",
          title: "Web search",
          description:
            "Search the web with Relay's configured search backend and return ranked results with titles, URLs and snippets.",
          inputSchema: {
            type: "object",
            properties: {
              query: {
                type: "string",
                minLength: 1,
                maxLength: MAX_MCP_QUERY_LENGTH,
                description: "Search query",
              },
              allowed_domains: {
                type: "array",
                items: { type: "string" },
                description: "Only return results from these domains",
              },
              blocked_domains: {
                type: "array",
                items: { type: "string" },
                description: "Exclude results from these domains",
              },
            },
            required: ["query"],
            additionalProperties: false,
          },
          annotations: {
            readOnlyHint: true,
            openWorldHint: true,
          },
        },
      ],
    };
  }

  if (method === "tools/call") {
    return handleToolCall(params, signal);
  }

  throw new RpcError(-32601, `Method not found: ${method}`);
}

const MCP_POST_PATHS = [
  WEB_SEARCH_MCP_PATH,
  `${WEB_SEARCH_MCP_PATH}/:token`,
] as const;

async function resolveMcpAuth(c: any): Promise<{ id: string; rpm: number } | null> {
  const pathToken = c.req.param("token") || "";
  if (pathToken) {
    const expected = getWebSearchMcpToken();
    if (expected && timingSafeEqualString(pathToken, expected)) {
      return { id: "url-token", rpm: 0 };
    }
  }
  const auth = await authenticate(c);
  if (!auth) return null;
  return { id: auth.id, rpm: auth.rpm ?? 0 };
}

for (const path of MCP_POST_PATHS) {
  mcp.post(path, async (c) => {
    const auth = await resolveMcpAuth(c);
    if (!auth) {
      c.header("www-authenticate", 'Bearer realm="relay"');
      return c.json(rpcError(null, -32001, "Unauthorized"), 401);
    }
    const rate = await checkRateLimitShared(
      `mcp:web-search:${auth.id}`,
      auth.rpm,
    );
    if (!rate.ok) {
      c.header("retry-after", String(rate.retryAfter ?? 60));
      return c.json(rpcError(null, -32029, "Rate limit exceeded"), 429);
    }

    const text = await c.req.text().catch(() => "");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      c.header("cache-control", "no-store");
      return c.json(rpcError(null, -32700, "Parse error"), 400);
    }
    if (Array.isArray(parsed) || !parsed || typeof parsed !== "object") {
      c.header("cache-control", "no-store");
      return c.json(rpcError(null, -32600, "Invalid Request"), 400);
    }
    const message = parsed as JsonRpcMessage;
    const hasId =
      Object.prototype.hasOwnProperty.call(message, "id") &&
      message.id !== undefined;
    const id: JsonRpcId = hasId ? (message.id as JsonRpcId) : null;

    // JSON-RPC notifications and responses are accepted with no body.
    if (!hasId) {
      c.header("cache-control", "no-store");
      if (message.jsonrpc !== "2.0") {
        return c.json(rpcError(null, -32600, "Invalid Request"), 400);
      }
      if (typeof message.method !== "string") {
        if (message.result !== undefined || message.error !== undefined) {
          return c.body(null, 202);
        }
        return c.json(rpcError(null, -32600, "Invalid Request"), 400);
      }
      return c.body(null, 202);
    }

    try {
      const result = await handleRpcRequest(message, c.req.raw.signal);
      c.header("cache-control", "no-store");
      return c.json(rpcResult(id, result));
    } catch (error) {
      c.header("cache-control", "no-store");
      if (error instanceof RpcError) {
        return c.json(rpcError(id, error.code, error.message), 200);
      }
      throw error;
    }
  });

  mcp.get(path, () =>
    new Response("Method Not Allowed", {
      status: 405,
      headers: { allow: "POST" },
    }),
  );

  mcp.delete(path, () =>
    new Response("Method Not Allowed", {
      status: 405,
      headers: { allow: "POST" },
    }),
  );
}
