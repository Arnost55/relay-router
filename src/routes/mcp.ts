import { Hono } from "hono";
import type { Context } from "hono";
import { authenticate, presentedKey } from "../auth";
import { config } from "../config";
import { timingSafeEqualString } from "../constant-time";
import { bodyLimitMiddleware, MAX_PUBLIC_JSON_BYTES } from "../body-limit";
import { checkRateLimitShared } from "../limits";
import { getChatSyncEnabled } from "../store";
import * as dbm from "../oidc-provider-db";
import {
  MEMORY_MCP_PATH,
  MEMORY_MCP_SERVER_NAME,
  SyncProfileError,
  appendUserMemories,
  getUserSyncProfile,
  resolveProviderBearerUser,
  resolveProviderJwtUser,
  saveUserSyncProfile,
} from "../account-sync";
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

function toolJson(data: unknown) {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
  };
}

function parseToolCallParams(params: Record<string, unknown>): {
  name: string;
  args: Record<string, unknown>;
} | { errorResult: ReturnType<typeof toolError> } {
  const name = params.name;
  if (typeof name !== "string" || !name) {
    throw new RpcError(-32602, "Invalid params: name is required");
  }
  const rawArgs = params.arguments;
  if (
    rawArgs !== undefined &&
    (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))
  ) {
    return { errorResult: toolError("Arguments must be an object.") };
  }
  return { name, args: (rawArgs ?? {}) as Record<string, unknown> };
}

function negotiateProtocolVersion(params: Record<string, unknown>): string {
  const requested =
    typeof params.protocolVersion === "string"
      ? params.protocolVersion
      : FALLBACK_PROTOCOL_VERSION;
  return PROTOCOL_VERSIONS.has(requested)
    ? requested
    : FALLBACK_PROTOCOL_VERSION;
}

function parseRpcEnvelope(message: JsonRpcMessage): {
  method: string;
  params: Record<string, unknown>;
} {
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    throw new RpcError(-32600, "Invalid Request");
  }
  const params =
    message.params &&
    typeof message.params === "object" &&
    !Array.isArray(message.params)
      ? (message.params as Record<string, unknown>)
      : {};
  return { method: message.method, params };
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
  const parsed = parseToolCallParams(params);
  if ("errorResult" in parsed) return parsed.errorResult;
  const { name, args } = parsed;
  if (name !== "web_search") {
    throw new RpcError(-32602, `Unknown tool: ${name}`);
  }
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

async function handleWebSearchRpcRequest(
  message: JsonRpcMessage,
  signal: AbortSignal,
): Promise<unknown> {
  const { method, params } = parseRpcEnvelope(message);

  if (method === "initialize") {
    return {
      protocolVersion: negotiateProtocolVersion(params),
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

const MEMORY_TOOLS = [
  {
    name: "memory_list",
    title: "List memories and instructions",
    description:
      "Return the authenticated user's custom instructions, saved memories, revision, and last update timestamp.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "memory_search",
    title: "Search memories",
    description:
      "Filter the authenticated user's saved memories by case-insensitive substring match.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Case-insensitive substring to search for in memories",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "memory_add",
    title: "Add memories",
    description:
      "Append one or more memories to the authenticated user's sync profile.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Single memory entry to add",
        },
        memories: {
          type: "array",
          items: { type: "string" },
          description: "List of memory entries to add",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "memory_delete",
    title: "Delete memories",
    description:
      "Remove saved memories matching the given text(s) (case-insensitive exact match).",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Single memory entry to remove",
        },
        memories: {
          type: "array",
          items: { type: "string" },
          description: "List of memory entries to remove",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "instructions_get",
    title: "Get instructions",
    description:
      "Return the authenticated user's custom instructions and current profile revision.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "instructions_set",
    title: "Set instructions",
    description:
      "Update the authenticated user's custom instructions in their sync profile.",
    inputSchema: {
      type: "object",
      properties: {
        instructions: {
          type: "string",
          description: "New custom instructions text",
        },
      },
      required: ["instructions"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
    },
  },
] as const;

interface MemoryMcpAuth {
  userId: string;
  canWrite: boolean;
  rateKey: string;
  rpm: number;
}

async function resolveMemoryMcpAuth(c: Context): Promise<MemoryMcpAuth | null> {
  const providerUser = await resolveProviderBearerUser(c);
  if (providerUser) {
    return {
      userId: providerUser.user.id,
      canWrite: providerUser.canWrite,
      rateKey: providerUser.user.id,
      rpm: 0,
    };
  }
  const auth = await authenticate(c);
  if (auth?.localUserId) {
    if (auth.id.startsWith("local:")) {
      const token = presentedKey(c);
      const provider = token ? await resolveProviderJwtUser(c, token) : null;
      if (!provider) return null;
      return {
        userId: provider.user.id,
        canWrite: provider.canWrite,
        rateKey: auth.id,
        rpm: auth.rpm ?? 0,
      };
    }
    if (dbm.getUserRowById(auth.localUserId)?.status !== "active") {
      return null;
    }
    return {
      userId: auth.localUserId,
      canWrite: auth.id.startsWith("oidc:") ? auth.scope === "admin" : true,
      rateKey: auth.id,
      rpm: auth.rpm ?? 0,
    };
  }
  return null;
}

function handleMemoryToolCall(
  params: Record<string, unknown>,
  auth: MemoryMcpAuth,
): unknown {
  const parsed = parseToolCallParams(params);
  if ("errorResult" in parsed) return parsed.errorResult;
  const { name, args } = parsed;

  try {
    if (name === "memory_list") {
      const profile = getUserSyncProfile(auth.userId);
      return toolJson({
        instructions: profile.instructions,
        memories: profile.memories,
        revision: profile.revision,
        updated_at: profile.updated_at,
      });
    }

    if (name === "memory_search") {
      if (typeof args.query !== "string") {
        return toolError("query is required and must be a string.");
      }
      const profile = getUserSyncProfile(auth.userId);
      const q = args.query.trim().toLowerCase();
      const matches = q
        ? profile.memories.filter((entry) => entry.toLowerCase().includes(q))
        : profile.memories;
      return toolJson({
        query: args.query,
        matches,
        total: matches.length,
        revision: profile.revision,
      });
    }

    if (name === "memory_add") {
      if (!auth.canWrite) {
        return toolError("account_sync write scope required");
      }
      const entries: unknown[] = [];
      if (args.text !== undefined) {
        if (typeof args.text !== "string") {
          return toolError("text must be a string.");
        }
        entries.push(args.text);
      }
      if (args.memories !== undefined) {
        if (!Array.isArray(args.memories)) {
          return toolError("memories must be an array of strings.");
        }
        entries.push(...args.memories);
      }
      if (entries.length === 0) {
        return toolError("Provide text or memories to add.");
      }
      const result = appendUserMemories(auth.userId, entries);
      return toolJson({
        added: result.added,
        total: result.profile.memories.length,
        revision: result.profile.revision,
      });
    }

    if (name === "memory_delete") {
      if (!auth.canWrite) {
        return toolError("account_sync write scope required");
      }
      const targets: string[] = [];
      if (args.text !== undefined) {
        if (typeof args.text !== "string") {
          return toolError("text must be a string.");
        }
        const trimmed = args.text.trim();
        if (trimmed) targets.push(trimmed.toLowerCase());
      }
      if (args.memories !== undefined) {
        if (!Array.isArray(args.memories)) {
          return toolError("memories must be an array of strings.");
        }
        for (const item of args.memories) {
          if (typeof item !== "string") {
            return toolError("memories must be an array of strings.");
          }
          const trimmed = item.trim();
          if (trimmed) targets.push(trimmed.toLowerCase());
        }
      }
      if (targets.length === 0) {
        return toolError("Provide text or memories to delete.");
      }
      const current = getUserSyncProfile(auth.userId);
      const targetSet = new Set(targets);
      const removed: string[] = [];
      const remaining: string[] = [];
      for (const entry of current.memories) {
        if (targetSet.has(entry.trim().toLowerCase())) {
          removed.push(entry);
        } else {
          remaining.push(entry);
        }
      }
      if (removed.length === 0) {
        return toolJson({
          removed,
          total: current.memories.length,
          revision: current.revision,
        });
      }
      const saved = saveUserSyncProfile(auth.userId, {
        instructions: current.instructions,
        connectors: current.connectors,
        skills: current.skills,
        memories: remaining,
        auto_capture: current.auto_capture,
      });
      return toolJson({
        removed,
        total: saved.memories.length,
        revision: saved.revision,
      });
    }

    if (name === "instructions_get") {
      const profile = getUserSyncProfile(auth.userId);
      return toolJson({
        instructions: profile.instructions,
        revision: profile.revision,
      });
    }

    if (name === "instructions_set") {
      if (!auth.canWrite) {
        return toolError("account_sync write scope required");
      }
      if (typeof args.instructions !== "string") {
        return toolError("instructions is required and must be a string.");
      }
      const current = getUserSyncProfile(auth.userId);
      if (args.instructions === current.instructions) {
        return toolJson({
          instructions: current.instructions,
          revision: current.revision,
        });
      }
      const saved = saveUserSyncProfile(auth.userId, {
        instructions: args.instructions,
        connectors: current.connectors,
        skills: current.skills,
        memories: current.memories,
        auto_capture: current.auto_capture,
      });
      return toolJson({
        instructions: saved.instructions,
        revision: saved.revision,
      });
    }
  } catch (error) {
    if (error instanceof SyncProfileError) {
      return toolError(error.message);
    }
    throw error;
  }

  throw new RpcError(-32602, `Unknown tool: ${name}`);
}

async function handleMemoryRpcRequest(
  message: JsonRpcMessage,
  auth: MemoryMcpAuth,
): Promise<unknown> {
  const { method, params } = parseRpcEnvelope(message);

  if (method === "initialize") {
    return {
      protocolVersion: negotiateProtocolVersion(params),
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: MEMORY_MCP_SERVER_NAME,
        version: config.version,
      },
      instructions:
        "Read and update your Relay account memories and custom instructions.",
    };
  }

  if (method === "ping") return {};

  if (method === "tools/list") {
    return { tools: getChatSyncEnabled() ? MEMORY_TOOLS : [] };
  }

  if (method === "tools/call") {
    if (!getChatSyncEnabled()) {
      return toolError(
        "Chat sync is disabled (enable in Settings → Experimental)",
      );
    }
    return handleMemoryToolCall(params, auth);
  }

  throw new RpcError(-32601, `Method not found: ${method}`);
}

const WEB_SEARCH_MCP_PATHS = [
  WEB_SEARCH_MCP_PATH,
  `${WEB_SEARCH_MCP_PATH}/:token`,
] as const;

async function handleCustomWebSearch(c: Context, query: string) {
  const outcome = await executeWebSearch(
    query,
    { name: "web_search", type: "web_search_20250305", maxUses: 1 },
    c.req.raw.signal,
  );
  c.header("cache-control", "no-store");
  if (outcome.error) {
    const status =
      outcome.error === "invalid_input" || outcome.error === "query_too_long"
        ? 400
        : outcome.error === "too_many_requests" ||
            outcome.error === "max_uses_exceeded"
          ? 429
          : 502;
    return c.json({ error: outcome.error, results: [] }, status);
  }
  const results = outcome.results
    .filter((result) => typeof result.url === "string" && result.url)
    .slice(0, 10)
    .map((result) => ({
      title: result.title || result.url,
      url: result.url,
      snippet: (result.snippet ?? "").slice(0, 600),
    }));
  return c.json({ results });
}

const MCP_TOKEN_DEFAULT_RPM = 120;

function mcpTokenRpm(): number {
  const raw = Number((process.env.WEB_SEARCH_MCP_RPM || "").trim());
  return Number.isFinite(raw) && raw > 0 ? raw : MCP_TOKEN_DEFAULT_RPM;
}

async function resolveWebSearchMcpAuth(
  c: Context,
): Promise<{ rateKey: string; rpm: number } | null> {
  const pathToken = c.req.param("token") || "";
  if (pathToken) {
    const expected = getWebSearchMcpToken();
    if (expected && timingSafeEqualString(pathToken, expected)) {
      const tokenId = new Bun.CryptoHasher("sha256")
        .update(pathToken)
        .digest("hex")
        .slice(0, 16);
      return { rateKey: `url-token:${tokenId}`, rpm: mcpTokenRpm() };
    }
  }
  const auth = await authenticate(c);
  if (!auth) return null;
  return { rateKey: auth.id, rpm: auth.rpm ?? 0 };
}

function registerMcpEndpoint<TAuth extends { rateKey: string; rpm: number }>(
  paths: readonly string[],
  options: {
    rateLimitPrefix: string;
    resolveAuth: (c: Context) => Promise<TAuth | null>;
    handleRequest: (
      message: JsonRpcMessage,
      c: Context,
      auth: TAuth,
    ) => Promise<unknown>;
    handleNonRpc?: (
      rawMessage: Record<string, unknown>,
      c: Context,
    ) => Promise<Response | null>;
  },
): void {
  for (const path of paths) {
    mcp.post(path, async (c) => {
      c.header("cache-control", "no-store");
      const auth = await options.resolveAuth(c);
      if (!auth) {
        c.header("www-authenticate", 'Bearer realm="relay"');
        return c.json(rpcError(null, -32001, "Unauthorized"), 401);
      }
      const rate = await checkRateLimitShared(
        `${options.rateLimitPrefix}:${auth.rateKey}`,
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
        return c.json(rpcError(null, -32700, "Parse error"), 400);
      }
      if (Array.isArray(parsed) || !parsed || typeof parsed !== "object") {
        return c.json(rpcError(null, -32600, "Invalid Request"), 400);
      }
      const rawMessage = parsed as Record<string, unknown>;
      if (
        !Object.prototype.hasOwnProperty.call(rawMessage, "jsonrpc") &&
        options.handleNonRpc
      ) {
        const res = await options.handleNonRpc(rawMessage, c);
        if (res) return res;
      }
      const message = parsed as JsonRpcMessage;
      const hasId =
        Object.prototype.hasOwnProperty.call(message, "id") &&
        message.id !== undefined;
      const id: JsonRpcId = hasId ? (message.id as JsonRpcId) : null;

      // JSON-RPC notifications and responses are accepted with no body.
      if (!hasId) {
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
        const result = await options.handleRequest(message, c, auth);
        return c.json(rpcResult(id, result));
      } catch (error) {
        if (error instanceof RpcError) {
          return c.json(rpcError(id, error.code, error.message), 200);
        }
        throw error;
      }
    });

    const methodNotAllowed = () =>
      new Response("Method Not Allowed", {
        status: 405,
        headers: { allow: "POST", "cache-control": "no-store" },
      });

    mcp.get(path, methodNotAllowed);
    mcp.delete(path, methodNotAllowed);
  }
}

registerMcpEndpoint(WEB_SEARCH_MCP_PATHS, {
  rateLimitPrefix: "mcp:web-search",
  resolveAuth: resolveWebSearchMcpAuth,
  handleRequest: (message, c) =>
    handleWebSearchRpcRequest(message, c.req.raw.signal),
  handleNonRpc: async (rawMessage, c) =>
    typeof rawMessage.q === "string"
      ? handleCustomWebSearch(c, rawMessage.q)
      : null,
});

registerMcpEndpoint([MEMORY_MCP_PATH], {
  rateLimitPrefix: "mcp:memory",
  resolveAuth: resolveMemoryMcpAuth,
  handleRequest: (message, _c, auth) => handleMemoryRpcRequest(message, auth),
});
