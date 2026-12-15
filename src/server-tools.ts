type Dict = Record<string, any>;

export interface WebSearchToolConfig {
  name: string;
  type: string;
  maxUses: number;
  allowedDomains?: string[];
  blockedDomains?: string[];
}

export interface WebSearchResult {
  title: string;
  url: string;
  page_age?: string | number;
  snippet?: string;
}

export type WebSearchErrorCode =
  | "invalid_input"
  | "query_too_long"
  | "unavailable"
  | "too_many_requests"
  | "max_uses_exceeded";

export interface WebSearchOutcome {
  results: WebSearchResult[];
  error?: WebSearchErrorCode;
}

const DEFAULT_MAX_USES = 5;
const MAX_USES_CAP = 20;
const MAX_QUERY_LENGTH = 2000;
const SEARCH_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESULTS = 5;

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : fallback;
}

function domainList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value
    .filter((item): item is string => typeof item === "string" && item.trim() !== "")
    .map((item) => item.trim());
  return list.length ? list : undefined;
}

function isWebSearchTool(tool: Dict): boolean {
  if (!tool || typeof tool !== "object") return false;
  if (typeof tool.type === "string" && tool.type.startsWith("web_search")) return true;
  if (
    tool.name === "web_search" &&
    tool.type !== "custom" &&
    (tool.input_schema === undefined || tool.input_schema === null)
  ) {
    return true;
  }
  return false;
}

export function extractWebSearchTools(body: Dict): WebSearchToolConfig[] {
  const tools = body?.tools;
  if (!Array.isArray(tools)) return [];
  const out: WebSearchToolConfig[] = [];
  for (const tool of tools) {
    if (!isWebSearchTool(tool)) continue;
    const name =
      typeof tool.name === "string" && tool.name.trim() ? tool.name.trim() : "web_search";
    const rawMax = Number(tool.max_uses);
    const maxUsesRaw =
      Number.isFinite(rawMax) && rawMax > 0
        ? Math.floor(rawMax)
        : envInt("WEB_SEARCH_MAX_USES", DEFAULT_MAX_USES);
    const maxUses = Math.max(1, Math.min(MAX_USES_CAP, Math.floor(maxUsesRaw)));
    const config: WebSearchToolConfig = {
      name,
      type: typeof tool.type === "string" ? tool.type : "web_search",
      maxUses,
    };
    const allowed = domainList(tool.allowed_domains);
    const blocked = domainList(tool.blocked_domains);
    if (allowed) config.allowedDomains = allowed;
    if (blocked) config.blockedDomains = blocked;
    out.push(config);
  }
  return out;
}

export function hasWebSearchTools(body: Dict): boolean {
  return extractWebSearchTools(body).length > 0;
}

export function openAIFunctionName(tool: WebSearchToolConfig): string {
  const raw = typeof tool.name === "string" ? tool.name.trim() : "";
  if (!raw) return "web_search";
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(raw)) return raw;
  const sanitized = raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return sanitized || "web_search";
}

/**
 * Names of client-declared tools in an Anthropic request body. Client tools
 * are those with an object `input_schema` or `type: "custom"`.
 */
export function collectClientToolNames(body: Dict): Set<string> {
  const names = new Set<string>();
  const tools = body?.tools;
  if (!Array.isArray(tools)) return names;
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    const isClient =
      (tool.input_schema !== null && typeof tool.input_schema === "object") ||
      tool.type === "custom";
    if (!isClient) continue;
    if (typeof tool.name === "string" && tool.name) names.add(tool.name);
  }
  return names;
}

/**
 * Allocate a unique OpenAI function name for a server tool, avoiding client
 * tool names and earlier server allocations. Collisions get a `__relay_`
 * prefix, then `_2`, `_3`, … suffixes until unique.
 */
export function allocateServerFunctionName(
  tool: WebSearchToolConfig,
  taken: Set<string>,
): string {
  const base = openAIFunctionName(tool);
  let name = base;
  if (taken.has(name)) name = `__relay_${base}`;
  if (taken.has(name)) {
    let suffix = 2;
    while (taken.has(`${name}_${suffix}`)) suffix += 1;
    name = `${name}_${suffix}`;
  }
  taken.add(name);
  return name;
}

export function toOpenAIFunctionTool(
  tool: WebSearchToolConfig,
  functionName?: string,
): Dict {
  let description = "Search the web for up-to-date information.";
  if (tool.allowedDomains?.length) {
    description += ` Only search these domains: ${tool.allowedDomains.join(", ")}.`;
  }
  if (tool.blockedDomains?.length) {
    description += ` Never search these domains: ${tool.blockedDomains.join(", ")}.`;
  }
  return {
    type: "function",
    function: {
      name: functionName ?? openAIFunctionName(tool),
      description,
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query" },
        },
        required: ["query"],
      },
    },
  };
}

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
}

function normalizeDomain(domain: string): string {
  return domain
    .trim()
    .toLowerCase()
    .replace(/\.+$/, "")
    .replace(/^www\./, "")
    .replace(/^\.+/, "");
}

function hostMatches(host: string, domain: string): boolean {
  const h = normalizeHost(host);
  const d = normalizeDomain(domain);
  if (!d) return false;
  return h === d || h.endsWith("." + d);
}

function filterResults(
  results: WebSearchResult[],
  config: WebSearchToolConfig,
): WebSearchResult[] {
  const allowed = (config.allowedDomains ?? []).filter(Boolean);
  const blocked = (config.blockedDomains ?? []).filter(Boolean);
  if (!allowed.length && !blocked.length) return results;
  return results.filter((result) => {
    let host: string;
    try {
      host = new URL(result.url).hostname;
    } catch {
      return false;
    }
    if (blocked.some((domain) => hostMatches(host, domain))) return false;
    if (allowed.length && !allowed.some((domain) => hostMatches(host, domain))) {
      return false;
    }
    return true;
  });
}

function mapSearchItems(items: unknown[]): WebSearchResult[] {
  const out: WebSearchResult[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const row = item as Dict;
    const url =
      typeof row.url === "string"
        ? row.url
        : typeof row.link === "string"
          ? row.link
          : "";
    if (!url) continue;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      continue;
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      continue;
    }
    const title =
      typeof row.title === "string" && row.title.trim() ? row.title : url;
    const result: WebSearchResult = { title, url };
    const pageAge = row.page_age ?? row.age;
    const snippet = row.snippet ?? row.description ?? row.content;
    if (pageAge !== undefined && pageAge !== null && pageAge !== "") {
      result.page_age = pageAge;
    }
    if (typeof snippet === "string" && snippet) result.snippet = snippet;
    out.push(result);
  }
  return out;
}

function searchSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
  if (signal && typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, timeout]);
  }
  return timeout;
}

async function safeFetch(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Response | null> {
  try {
    return await fetch(url, {
      ...init,
      signal: searchSignal(signal),
    });
  } catch {
    return null;
  }
}

function resolveProvider():
  | "brave"
  | "tavily"
  | "custom"
  | "none" {
  const configured = (process.env.WEB_SEARCH_PROVIDER || "auto").trim().toLowerCase();
  const endpoint = (process.env.WEB_SEARCH_ENDPOINT || "").trim();
  const braveKey = (process.env.BRAVE_SEARCH_API_KEY || "").trim();
  const tavilyKey = (process.env.TAVILY_API_KEY || "").trim();

  const auto = (): "brave" | "tavily" | "custom" | "none" => {
    if (endpoint) return "custom";
    if (braveKey) return "brave";
    if (tavilyKey) return "tavily";
    return "none";
  };

  switch (configured) {
    case "auto":
      return auto();
    case "brave":
      return braveKey ? "brave" : "none";
    case "tavily":
      return tavilyKey ? "tavily" : "none";
    case "custom":
      return endpoint ? "custom" : "none";
    case "none":
      return "none";
    default:
      return auto();
  }
}

async function fetchCustom(
  query: string,
  maxResults: number,
  signal?: AbortSignal,
): Promise<WebSearchOutcome> {
  const endpoint = (process.env.WEB_SEARCH_ENDPOINT || "").trim();
  if (!endpoint) return { results: [], error: "unavailable" };
  const apiKey = (process.env.WEB_SEARCH_API_KEY || "").trim();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const res = await safeFetch(
    endpoint,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ query, max_results: maxResults }),
    },
    signal,
  );
  if (!res) return { results: [], error: "unavailable" };
  if (res.status === 429) return { results: [], error: "too_many_requests" };
  if (!res.ok) return { results: [], error: "unavailable" };
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    return { results: [], error: "unavailable" };
  }
  let items: unknown[] | null = null;
  if (Array.isArray(json)) items = json;
  else if (json && typeof json === "object") {
    const obj = json as Dict;
    if (Array.isArray(obj.results)) items = obj.results;
    else if (Array.isArray(obj.web?.results)) items = obj.web.results;
  }
  if (!items) return { results: [], error: "unavailable" };
  return { results: mapSearchItems(items) };
}

async function fetchBrave(
  query: string,
  maxResults: number,
  signal?: AbortSignal,
): Promise<WebSearchOutcome> {
  const apiKey = (process.env.BRAVE_SEARCH_API_KEY || "").trim();
  if (!apiKey) return { results: [], error: "unavailable" };
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${maxResults}`;
  const res = await safeFetch(
    url,
    {
      method: "GET",
      headers: {
        accept: "application/json",
        "x-subscription-token": apiKey,
      },
    },
    signal,
  );
  if (!res) return { results: [], error: "unavailable" };
  if (res.status === 429) return { results: [], error: "too_many_requests" };
  if (!res.ok) return { results: [], error: "unavailable" };
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    return { results: [], error: "unavailable" };
  }
  const items = (json as Dict)?.web?.results;
  if (!Array.isArray(items)) return { results: [], error: "unavailable" };
  return { results: mapSearchItems(items) };
}

async function fetchTavily(
  query: string,
  maxResults: number,
  signal?: AbortSignal,
): Promise<WebSearchOutcome> {
  const apiKey = (process.env.TAVILY_API_KEY || "").trim();
  if (!apiKey) return { results: [], error: "unavailable" };
  const res = await safeFetch(
    "https://api.tavily.com/search",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ query, max_results: maxResults }),
    },
    signal,
  );
  if (!res) return { results: [], error: "unavailable" };
  if (res.status === 429) return { results: [], error: "too_many_requests" };
  if (!res.ok) return { results: [], error: "unavailable" };
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    return { results: [], error: "unavailable" };
  }
  const items = (json as Dict)?.results;
  if (!Array.isArray(items)) return { results: [], error: "unavailable" };
  return { results: mapSearchItems(items) };
}

export async function executeWebSearch(
  query: string,
  config: WebSearchToolConfig,
  signal?: AbortSignal,
): Promise<WebSearchOutcome> {
  if (typeof query !== "string" || query.trim() === "") {
    return { results: [], error: "invalid_input" };
  }
  if (query.length > MAX_QUERY_LENGTH) {
    return { results: [], error: "query_too_long" };
  }
  if (signal?.aborted) return { results: [], error: "unavailable" };
  const provider = resolveProvider();
  if (provider === "none") return { results: [], error: "unavailable" };
  let outcome: WebSearchOutcome;
  if (provider === "custom") {
    outcome = await fetchCustom(query, DEFAULT_MAX_RESULTS, signal);
  } else if (provider === "brave") {
    outcome = await fetchBrave(query, DEFAULT_MAX_RESULTS, signal);
  } else {
    outcome = await fetchTavily(query, DEFAULT_MAX_RESULTS, signal);
  }
  if (outcome.error) return outcome;
  return { results: filterResults(outcome.results, config) };
}

export function newServerToolUseId(): string {
  return `srvtoolu_${crypto.randomUUID().replace(/-/g, "")}`;
}

export function serverToolUseBlock(
  id: string | undefined,
  name: string,
  input: Dict,
): Dict {
  const blockId = typeof id === "string" && id ? id : newServerToolUseId();
  return { type: "server_tool_use", id: blockId, name, input };
}

export function webSearchResultBlock(
  toolUseId: string,
  resultsOrError: WebSearchOutcome | WebSearchResult[] | WebSearchErrorCode,
): Dict {
  const error =
    typeof resultsOrError === "string"
      ? resultsOrError
      : Array.isArray(resultsOrError)
        ? undefined
        : resultsOrError?.error;
  const results: WebSearchResult[] =
    Array.isArray(resultsOrError)
      ? resultsOrError
      : resultsOrError && typeof resultsOrError === "object"
        ? (resultsOrError.results ?? [])
        : [];
  if (error) {
    return {
      type: "web_search_tool_result",
      tool_use_id: toolUseId,
      content: {
        type: "web_search_tool_result_error",
        error_code: error,
      },
    };
  }
  return {
    type: "web_search_tool_result",
    tool_use_id: toolUseId,
    content: results.map((result) => ({
      type: "web_search_result",
      title: result.title,
      url: result.url,
      ...(result.page_age !== undefined && result.page_age !== ""
        ? { page_age: result.page_age }
        : {}),
    })),
  };
}

export function webSearchToolMessageContent(
  query: string,
  outcome: WebSearchOutcome,
): string {
  if (outcome.error) {
    return JSON.stringify({ query, error: outcome.error });
  }
  return JSON.stringify({
    query,
    results: outcome.results.map((result) => ({
      title: result.title,
      url: result.url,
      ...(result.page_age !== undefined ? { page_age: result.page_age } : {}),
      ...(result.snippet ? { snippet: result.snippet } : {}),
    })),
  });
}
