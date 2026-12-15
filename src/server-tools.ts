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
  const tools = body?.tools;
  if (!Array.isArray(tools)) return false;
  for (const tool of tools) {
    if (isWebSearchTool(tool)) return true;
  }
  return false;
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

export type WebSearchProvider =
  | "builtin"
  | "searxng"
  | "brave"
  | "tavily"
  | "custom"
  | "none";

function searxngBaseUrl(): string {
  const raw = (process.env.SEARXNG_URL || process.env.WEB_SEARCH_SEARXNG_URL || "").trim();
  return raw.replace(/\/+$/, "");
}

export function resolveWebSearchProvider(): WebSearchProvider {
  const configured = (process.env.WEB_SEARCH_PROVIDER || "auto").trim().toLowerCase();
  const endpoint = (process.env.WEB_SEARCH_ENDPOINT || "").trim();
  const braveKey = (process.env.BRAVE_SEARCH_API_KEY || "").trim();
  const tavilyKey = (process.env.TAVILY_API_KEY || "").trim();
  const searxngUrl = searxngBaseUrl();

  const auto = (): WebSearchProvider => {
    if (endpoint) return "custom";
    if (searxngUrl) return "searxng";
    if (braveKey) return "brave";
    if (tavilyKey) return "tavily";
    return "builtin";
  };

  switch (configured) {
    case "auto":
      return auto();
    case "builtin":
    case "duckduckgo":
      return "builtin";
    case "searxng":
      return searxngUrl ? "searxng" : "none";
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

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const BUILTIN_DEFAULT_ENDPOINT = "https://html.duckduckgo.com/html/";
const BUILTIN_DEFAULT_FALLBACK_ENDPOINT = "https://lite.duckduckgo.com/lite/";

const HTML_NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  nbsp: " ",
};

export function decodeHtmlEntities(text: string): string {
  if (!text) return "";
  return text.replace(
    /&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g,
    (match, body: string) => {
      if (body[0] === "#") {
        const isHex = body[1] === "x" || body[1] === "X";
        const code = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      const named = HTML_NAMED_ENTITIES[body.toLowerCase()];
      return named !== undefined ? named : match;
    },
  );
}

function stripHtmlTags(text: string): string {
  return text.replace(/<[^>]*>/g, "");
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function cleanText(html: string): string {
  return normalizeWhitespace(decodeHtmlEntities(stripHtmlTags(html)));
}

const attrRegexCache = new Map<string, RegExp>();

function attrRegex(name: string): RegExp {
  let re = attrRegexCache.get(name);
  if (!re) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    re = new RegExp(
      `\\b${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
      "i",
    );
    attrRegexCache.set(name, re);
  }
  return re;
}

function attrValue(attrs: string, name: string): string | undefined {
  const match = attrs.match(attrRegex(name));
  if (!match) return undefined;
  return match[1] ?? match[2] ?? match[3] ?? "";
}

function hasClassToken(attrs: string, token: string): boolean {
  const cls = attrValue(attrs, "class");
  if (!cls) return false;
  return cls.split(/\s+/).some((part) => part === token);
}

function hasClassContaining(attrs: string, fragment: string): boolean {
  const cls = attrValue(attrs, "class");
  if (!cls) return false;
  return cls.toLowerCase().includes(fragment.toLowerCase());
}

export function decodeDuckDuckGoUrl(href: string): string | null {
  let raw = decodeHtmlEntities(href || "").trim();
  if (!raw) return null;
  if (raw.startsWith("//")) raw = `https:${raw}`;
  let candidate = raw;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    const isDuckDuckGo = host === "duckduckgo.com" || host.endsWith(".duckduckgo.com");
    if (isDuckDuckGo) {
      if (parsed.pathname.startsWith("/y.js")) return null;
      if (parsed.pathname === "/l" || parsed.pathname.startsWith("/l/")) {
        const uddg = parsed.searchParams.get("uddg");
        if (!uddg) return null;
        candidate = uddg.trim();
        if (candidate.startsWith("//")) candidate = `https:${candidate}`;
      } else {
        // Internal DuckDuckGo pages (settings, ads, etc.) are not results.
        return null;
      }
    }
  } catch {
    return null;
  }
  try {
    const finalUrl = new URL(candidate);
    if (finalUrl.protocol !== "http:" && finalUrl.protocol !== "https:") return null;
    return finalUrl.toString();
  } catch {
    return null;
  }
}

interface AnchorMatch {
  start: number;
  end: number;
  attrs: string;
  inner: string;
}

const ANCHOR_RE = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;

function collectAnchors(html: string, className: string): AnchorMatch[] {
  const out: AnchorMatch[] = [];
  ANCHOR_RE.lastIndex = 0;
  for (const match of html.matchAll(ANCHOR_RE)) {
    const attrs = match[1] ?? "";
    if (!hasClassToken(attrs, className)) continue;
    const start = match.index ?? 0;
    out.push({
      start,
      end: start + match[0].length,
      attrs,
      inner: match[2] ?? "",
    });
  }
  return out;
}

const closeTagRegexCache = new Map<string, RegExp>();

function closeTagRegex(tag: string): RegExp {
  const key = tag.toLowerCase();
  let re = closeTagRegexCache.get(key);
  if (!re) {
    re = new RegExp(`</${key}\\s*>`, "gi");
    closeTagRegexCache.set(key, re);
  }
  return re;
}

function extractElementByClass(region: string, className: string): string | undefined {
  const openRe = /<([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g;
  for (const match of region.matchAll(openRe)) {
    const tag = match[1] ?? "";
    const attrs = match[2] ?? "";
    if (!hasClassToken(attrs, className)) continue;
    const contentStart = (match.index ?? 0) + match[0].length;
    const closeRe = closeTagRegex(tag);
    closeRe.lastIndex = contentStart;
    const closeMatch = closeRe.exec(region);
    closeRe.lastIndex = 0;
    const innerEnd = closeMatch ? closeMatch.index : region.length;
    const text = cleanText(region.slice(contentStart, innerEnd));
    if (text) return text;
  }
  return undefined;
}

function dedupeResults(results: WebSearchResult[]): WebSearchResult[] {
  const seen = new Set<string>();
  const out: WebSearchResult[] = [];
  for (const result of results) {
    if (seen.has(result.url)) continue;
    seen.add(result.url);
    out.push(result);
  }
  return out;
}

function isResultBlockClass(classValue: string): boolean {
  const tokens = classValue.split(/\s+/).filter(Boolean);
  return tokens.some(
    (token) =>
      token === "result" ||
      token === "web-result" ||
      token.startsWith("results_links") ||
      token.includes("result--ad") ||
      token.includes("result-sponsored"),
  );
}

function isAdBlock(block: string, classValue: string): boolean {
  if (/result--ad|result-sponsored/i.test(classValue)) return true;
  if (/class\s*=\s*["'][^"']*(result--ad|result-sponsored)/i.test(block)) return true;
  if (/duckduckgo\.com\/y\.js/i.test(block)) return true;
  return false;
}

export function parseDuckDuckGoHtml(html: string): WebSearchResult[] {
  if (typeof html !== "string" || !html) return [];
  const results: WebSearchResult[] = [];

  interface Block {
    start: number;
    classValue: string;
  }
  const blocks: Block[] = [];
  for (const match of html.matchAll(/<div\b([^>]*)>/gi)) {
    const attrs = match[1] ?? "";
    const classValue = attrValue(attrs, "class") ?? "";
    if (!isResultBlockClass(classValue)) continue;
    blocks.push({ start: match.index ?? 0, classValue });
  }

  if (blocks.length) {
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i]!;
      const end = i + 1 < blocks.length ? blocks[i + 1]!.start : html.length;
      const chunk = html.slice(block.start, end);
      if (isAdBlock(chunk, block.classValue)) continue;
      const anchors = collectAnchors(chunk, "result__a");
      if (!anchors.length) continue;
      const anchor = anchors[0]!;
      const url = decodeDuckDuckGoUrl(attrValue(anchor.attrs, "href") ?? "");
      if (!url) continue;
      const title = cleanText(anchor.inner) || url;
      const snippet = extractElementByClass(chunk.slice(anchor.end), "result__snippet");
      const item: WebSearchResult = { title, url };
      if (snippet) item.snippet = snippet;
      results.push(item);
    }
  }

  if (results.length) return dedupeResults(results);

  // Fallback: scan result__a anchors directly for markup without result blocks.
  const anchors = collectAnchors(html, "result__a");
  for (let i = 0; i < anchors.length; i += 1) {
    const anchor = anchors[i]!;
    const regionEnd = i + 1 < anchors.length ? anchors[i + 1]!.start : html.length;
    const preceding = html.slice(Math.max(0, anchor.start - 200), anchor.start);
    if (/result--ad|result-sponsored/i.test(preceding)) continue;
    const url = decodeDuckDuckGoUrl(attrValue(anchor.attrs, "href") ?? "");
    if (!url) continue;
    const title = cleanText(anchor.inner) || url;
    const snippet = extractElementByClass(html.slice(anchor.end, regionEnd), "result__snippet");
    const item: WebSearchResult = { title, url };
    if (snippet) item.snippet = snippet;
    results.push(item);
  }
  return dedupeResults(results);
}

export function parseDuckDuckGoLite(html: string): WebSearchResult[] {
  if (typeof html !== "string" || !html) return [];
  const results: WebSearchResult[] = [];
  const anchors = collectAnchors(html, "result-link");
  for (let i = 0; i < anchors.length; i += 1) {
    const anchor = anchors[i]!;
    const regionEnd = i + 1 < anchors.length ? anchors[i + 1]!.start : html.length;
    const before =
      i > 0 ? html.slice(anchors[i - 1]!.end, anchor.start) : html.slice(0, anchor.start);
    if (/class\s*=\s*["'][^"']*(result-sponsored|result--ad)/i.test(before)) continue;
    if (hasClassContaining(anchor.attrs, "result-sponsored")) continue;
    const url = decodeDuckDuckGoUrl(attrValue(anchor.attrs, "href") ?? "");
    if (!url) continue;
    const title = cleanText(anchor.inner) || url;
    const snippet = extractElementByClass(html.slice(anchor.end, regionEnd), "result-snippet");
    const item: WebSearchResult = { title, url };
    if (snippet) item.snippet = snippet;
    results.push(item);
  }
  return dedupeResults(results);
}

function searchEndpointWithQuery(endpoint: string, query: string): string {
  try {
    const url = new URL(endpoint);
    url.searchParams.set("q", query);
    return url.toString();
  } catch {
    const separator = endpoint.includes("?") ? "&" : "?";
    return `${endpoint}${separator}q=${encodeURIComponent(query)}`;
  }
}

async function fetchBuiltin(
  query: string,
  _maxResults: number,
  signal?: AbortSignal,
): Promise<WebSearchOutcome> {
  const primaryEndpoint =
    (process.env.WEB_SEARCH_BUILTIN_ENDPOINT || "").trim() || BUILTIN_DEFAULT_ENDPOINT;
  const fallbackEndpoint =
    (process.env.WEB_SEARCH_BUILTIN_FALLBACK_ENDPOINT || "").trim() ||
    BUILTIN_DEFAULT_FALLBACK_ENDPOINT;
  const headers = {
    "user-agent": BROWSER_USER_AGENT,
    accept: "text/html,application/xhtml+xml",
    "accept-language": "en-US,en;q=0.9",
  };

  const fetchPage = async (endpoint: string): Promise<Response | null> => {
    return safeFetch(
      searchEndpointWithQuery(endpoint, query),
      { method: "GET", headers },
      signal,
    );
  };

  const parse = (html: string, preferLite: boolean): WebSearchResult[] => {
    const first = preferLite ? parseDuckDuckGoLite(html) : parseDuckDuckGoHtml(html);
    if (first.length) return first;
    return preferLite ? parseDuckDuckGoHtml(html) : parseDuckDuckGoLite(html);
  };

  // Primary (DuckDuckGo HTML).
  const primaryRes = await fetchPage(primaryEndpoint);
  if (primaryRes) {
    if (primaryRes.status === 429) return { results: [], error: "too_many_requests" };
    if (primaryRes.ok) {
      let html: string | null = null;
      try {
        html = await primaryRes.text();
      } catch {
        html = null;
      }
      if (html !== null) {
        const results = parse(html, false);
        if (results.length) return { results };
      }
    }
  }

  // Fallback (DuckDuckGo Lite).
  const fallbackRes = await fetchPage(fallbackEndpoint);
  if (!fallbackRes) return { results: [], error: "unavailable" };
  if (fallbackRes.status === 429) return { results: [], error: "too_many_requests" };
  if (!fallbackRes.ok) return { results: [], error: "unavailable" };
  let fallbackHtml: string;
  try {
    fallbackHtml = await fallbackRes.text();
  } catch {
    return { results: [], error: "unavailable" };
  }
  return { results: parse(fallbackHtml, true) };
}

async function fetchSearxng(
  query: string,
  _maxResults: number,
  signal?: AbortSignal,
): Promise<WebSearchOutcome> {
  const base = searxngBaseUrl();
  if (!base) return { results: [], error: "unavailable" };
  const url = `${base}/search?q=${encodeURIComponent(query)}&format=json&categories=general`;
  const res = await safeFetch(
    url,
    {
      method: "GET",
      headers: {
        accept: "application/json",
        "user-agent": BROWSER_USER_AGENT,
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
  const items = (json as Dict)?.results;
  if (!Array.isArray(items)) return { results: [], error: "unavailable" };
  return { results: mapSearchItems(items) };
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

const WEB_SEARCH_CACHE_MAX = 200;
const DEFAULT_WEB_SEARCH_CACHE_TTL_MS = 300_000;

interface SearchCacheEntry {
  expires: number;
  outcome: WebSearchOutcome;
}

const searchCache = new Map<string, SearchCacheEntry>();

/** Clear cached web-search results (tests, or configuration changes). */
export function resetWebSearchCache(): void {
  searchCache.clear();
}

function webSearchCacheTtlMs(): number {
  const raw = process.env.WEB_SEARCH_CACHE_TTL_MS;
  if (raw === undefined || raw === "") return DEFAULT_WEB_SEARCH_CACHE_TTL_MS;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function normalizeSearchQuery(query: string): string {
  return query.trim().replace(/\s+/g, " ");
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
  const provider = resolveWebSearchProvider();
  if (provider === "none") return { results: [], error: "unavailable" };

  const ttlMs = webSearchCacheTtlMs();
  const cacheKey =
    ttlMs > 0
      ? `${provider}\0${normalizeSearchQuery(query)}`
      : "";
  if (cacheKey) {
    const cached = searchCache.get(cacheKey);
    if (cached) {
      if (Date.now() < cached.expires) {
        // Refresh LRU order.
        searchCache.delete(cacheKey);
        searchCache.set(cacheKey, cached);
        return { results: filterResults(cached.outcome.results, config) };
      }
      searchCache.delete(cacheKey);
    }
  }

  let outcome: WebSearchOutcome;
  if (provider === "custom") {
    outcome = await fetchCustom(query, DEFAULT_MAX_RESULTS, signal);
  } else if (provider === "brave") {
    outcome = await fetchBrave(query, DEFAULT_MAX_RESULTS, signal);
  } else if (provider === "tavily") {
    outcome = await fetchTavily(query, DEFAULT_MAX_RESULTS, signal);
  } else if (provider === "searxng") {
    outcome = await fetchSearxng(query, DEFAULT_MAX_RESULTS, signal);
  } else {
    outcome = await fetchBuiltin(query, DEFAULT_MAX_RESULTS, signal);
  }
  if (outcome.error) return outcome;

  // Cache successful (including empty) results, not transient provider errors.
  if (cacheKey) {
    searchCache.delete(cacheKey);
    searchCache.set(cacheKey, {
      expires: Date.now() + ttlMs,
      outcome,
    });
    while (searchCache.size > WEB_SEARCH_CACHE_MAX) {
      const oldest = searchCache.keys().next().value;
      if (oldest === undefined) break;
      searchCache.delete(oldest);
    }
  }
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
