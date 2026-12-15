import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  decodeDuckDuckGoUrl,
  decodeHtmlEntities,
  executeWebSearch,
  parseDuckDuckGoHtml,
  parseDuckDuckGoLite,
  resetWebSearchCache,
  resolveWebSearchProvider,
  type WebSearchToolConfig,
} from "../src/server-tools";

const SEARCH_ENV_KEYS = [
  "WEB_SEARCH_PROVIDER",
  "WEB_SEARCH_ENDPOINT",
  "WEB_SEARCH_API_KEY",
  "BRAVE_SEARCH_API_KEY",
  "TAVILY_API_KEY",
  "WEB_SEARCH_MAX_USES",
  "SEARXNG_URL",
  "WEB_SEARCH_SEARXNG_URL",
  "WEB_SEARCH_BUILTIN_ENDPOINT",
  "WEB_SEARCH_BUILTIN_FALLBACK_ENDPOINT",
];

const originalEnv: Record<string, string | undefined> = {};
for (const key of SEARCH_ENV_KEYS) originalEnv[key] = process.env[key];

function clearSearchEnv() {
  for (const key of SEARCH_ENV_KEYS) delete process.env[key];
}

function restoreOriginalEnv() {
  for (const key of SEARCH_ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
}

const OPEN_CONFIG: WebSearchToolConfig = {
  name: "web_search",
  type: "web_search_20250305",
  maxUses: 5,
};

// ---------------------------------------------------------------------------
// Offline fixtures
// ---------------------------------------------------------------------------

const DDG_HTML_FIXTURE = `
<html><body>
<div class="results">
  <div class="result results_links results_links_deep web-result result--ad">
    <h2 class="result__title">
      <a rel="nofollow" class="result__a" href="https://duckduckgo.com/y.js?ad_domain=ads.example&amp;u3=xyz">Sponsored Ad</a>
    </h2>
    <a class="result__snippet" href="https://duckduckgo.com/y.js?ad_domain=ads.example">Buy now &amp; save big</a>
  </div>
  <div class="result results_links results_links_deep web-result">
    <h2 class="result__title">
      <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fbun.sh%2F&amp;rut=abc123">Bun &#8212; A fast <b>JavaScript</b> runtime</a>
    </h2>
    <div class="result__extras"><span>extras</span></div>
    <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fbun.sh%2F&amp;rut=abc123">Bundle, install &amp; run <b>Bun</b> quickly.</a>
  </div>
  <div class="result results_links results_links_deep web-result">
    <h2 class="result__title">
      <a class="result__a" href="https://example.com/path?a=1&amp;b=2">Example &quot;Docs&quot; &#39;x&#39; &#x27;y&#x27;</a>
    </h2>
    <div class="result__snippet">Numeric entities &#65; &#x42; &amp; spaces&nbsp;here</div>
  </div>
  <div class="result results_links results_links_deep web-result">
    <h2 class="result__title">
      <a class="result__a" href="javascript:alert(1)">Bad protocol</a>
    </h2>
    <a class="result__snippet">should be skipped</a>
  </div>
  <div class="result results_links results_links_deep web-result">
    <h2 class="result__title">
      <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.org%2Fguide%3Fx%3D1%26y%3D2&amp;rut=z">Sub &amp; page</a>
    </h2>
    <a class="result__snippet" href="https://docs.example.org/guide">Guide snippet with &lt;b&gt;literal&lt;/b&gt;</a>
  </div>
</div>
</body></html>
`;

const DDG_LITE_FIXTURE = `
<html><body>
<table>
  <tr class="result-sponsored">
    <td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fads.example%2Flanding&amp;rut=x" class='result-link'>Sponsored lite</a></td>
    <td class='result-snippet'>Ad lite snippet</td>
  </tr>
  <tr>
    <td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fbun.sh%2Fdocs&amp;rut=y" class='result-link'><b>Bun</b> Docs</a></td>
    <td class='result-snippet'>Read the <b>Bun</b> documentation &amp; guides.</td>
  </tr>
  <tr>
    <td><a rel='nofollow' href='https://example.org/page' class="result-link">Example Org</a></td>
    <td class="result-snippet">Org snippet here.</td>
  </tr>
  <tr>
    <td><a href="mailto:someone@example.com" class='result-link'>Mail link</a></td>
    <td class='result-snippet'>should be skipped</td>
  </tr>
</table>
</body></html>
`;

const EMPTY_HTML = "<html><body><p>No results found.</p></body></html>";

// ---------------------------------------------------------------------------
// Mock servers
// ---------------------------------------------------------------------------

interface RecordedRequest {
  url: URL;
  headers: Headers;
}

let primaryRequests: RecordedRequest[] = [];
let primaryHandler: (req: Request) => Response | Promise<Response> = () =>
  new Response(DDG_HTML_FIXTURE, { headers: { "content-type": "text/html" } });

let fallbackRequests: RecordedRequest[] = [];
let fallbackHandler: (req: Request) => Response | Promise<Response> = () =>
  new Response(DDG_LITE_FIXTURE, { headers: { "content-type": "text/html" } });

let searxngRequests: RecordedRequest[] = [];
let searxngHandler: (req: Request) => Response | Promise<Response> = () =>
  Response.json({ results: [] });

let primaryServer: ReturnType<typeof Bun.serve>;
let fallbackServer: ReturnType<typeof Bun.serve>;
let searxngServer: ReturnType<typeof Bun.serve>;
let deadBaseUrl = "";

beforeAll(async () => {
  primaryServer = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      primaryRequests.push({ url, headers: req.headers });
      return primaryHandler(req);
    },
  });
  fallbackServer = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      fallbackRequests.push({ url, headers: req.headers });
      return fallbackHandler(req);
    },
  });
  searxngServer = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      searxngRequests.push({ url, headers: req.headers });
      if (url.pathname !== "/search") {
        return new Response("not found", { status: 404 });
      }
      return searxngHandler(req);
    },
  });
  // Reserve a port, then close it so connections are refused deterministically.
  const tempServer = Bun.serve({ port: 0, fetch: () => new Response("x") });
  deadBaseUrl = `http://127.0.0.1:${tempServer.port}`;
  tempServer.stop(true);
});

afterAll(() => {
  restoreOriginalEnv();
  for (const server of [primaryServer, fallbackServer, searxngServer]) {
    try {
      server.stop(true);
    } catch {
      /* ignore */
    }
  }
});

beforeEach(() => {
  resetWebSearchCache();
  clearSearchEnv();
  primaryRequests = [];
  fallbackRequests = [];
  searxngRequests = [];
  primaryHandler = () =>
    new Response(DDG_HTML_FIXTURE, { headers: { "content-type": "text/html" } });
  fallbackHandler = () =>
    new Response(DDG_LITE_FIXTURE, { headers: { "content-type": "text/html" } });
  searxngHandler = () => Response.json({ results: [] });
});

afterEach(() => {
  clearSearchEnv();
});

function setBuiltinEnv(path = "/html/", fallbackPath = "/lite/") {
  process.env.WEB_SEARCH_PROVIDER = "builtin";
  process.env.WEB_SEARCH_BUILTIN_ENDPOINT = `http://127.0.0.1:${primaryServer.port}${path}`;
  process.env.WEB_SEARCH_BUILTIN_FALLBACK_ENDPOINT = `http://127.0.0.1:${fallbackServer.port}${fallbackPath}`;
}

// ---------------------------------------------------------------------------
// Parser tests
// ---------------------------------------------------------------------------

describe("duckduckgo html parser helpers", () => {
  test("decodes named, decimal and hex HTML entities", () => {
    expect(decodeHtmlEntities("A &amp; B &quot;C&quot; &#x27;d&#39; &lt;e&gt; &nbsp;f")).toBe(
      `A & B "C" 'd' <e>  f`,
    );
    expect(decodeHtmlEntities("&#65; &#x42; &#X43; &unknown; &amp;amp;")).toBe(
      "A B C &unknown; &amp;",
    );
    expect(decodeHtmlEntities("")).toBe("");
  });

  test("decodes DuckDuckGo redirect links and rejects unsafe targets", () => {
    expect(
      decodeDuckDuckGoUrl(
        "//duckduckgo.com/l/?uddg=https%3A%2F%2Fbun.sh%2F&amp;rut=abc",
      ),
    ).toBe("https://bun.sh/");
    expect(
      decodeDuckDuckGoUrl(
        "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.org%2Fguide%3Fx%3D1%26y%3D2&rut=z",
      ),
    ).toBe("https://docs.example.org/guide?x=1&y=2");
    expect(decodeDuckDuckGoUrl("https://example.com/path?a=1&amp;b=2")).toBe(
      "https://example.com/path?a=1&b=2",
    );
    expect(decodeDuckDuckGoUrl("http://example.com/plain")).toBe(
      "http://example.com/plain",
    );
    expect(decodeDuckDuckGoUrl("//example.com/proto-relative")).toBe(
      "https://example.com/proto-relative",
    );
    expect(decodeDuckDuckGoUrl("https://duckduckgo.com/y.js?ad_domain=ads.example")).toBeNull();
    expect(decodeDuckDuckGoUrl("javascript:alert(1)")).toBeNull();
    expect(decodeDuckDuckGoUrl("mailto:someone@example.com")).toBeNull();
    expect(decodeDuckDuckGoUrl("data:text/html,hi")).toBeNull();
    expect(decodeDuckDuckGoUrl("/relative/path")).toBeNull();
    expect(decodeDuckDuckGoUrl("")).toBeNull();
    expect(decodeDuckDuckGoUrl("//duckduckgo.com/l/?rut=missing-uddg")).toBeNull();
  });

  test("parses html.duckduckgo.com result blocks, skipping ads and unsafe links", () => {
    const results = parseDuckDuckGoHtml(DDG_HTML_FIXTURE);
    expect(results).toEqual([
      {
        title: "Bun — A fast JavaScript runtime",
        url: "https://bun.sh/",
        snippet: "Bundle, install & run Bun quickly.",
      },
      {
        title: "Example \"Docs\" 'x' 'y'",
        url: "https://example.com/path?a=1&b=2",
        snippet: "Numeric entities A B & spaces here",
      },
      {
        title: "Sub & page",
        url: "https://docs.example.org/guide?x=1&y=2",
        snippet: "Guide snippet with <b>literal</b>",
      },
    ]);
    // The sponsored block title must never appear.
    expect(results.some((r) => r.title.includes("Sponsored"))).toBe(false);
    expect(results.some((r) => r.url.includes("ads.example"))).toBe(false);
  });

  test("parses result anchors without result wrapper divs", () => {
    const html = `
      <h2><a class="result__a" href="https://example.net/one">One</a></h2>
      <p><a class="result__snippet" href="https://example.net/one">Snippet one</a></p>
      <h2><a class="result__a" href="https://example.net/two">Two</a></h2>
    `;
    expect(parseDuckDuckGoHtml(html)).toEqual([
      { title: "One", url: "https://example.net/one", snippet: "Snippet one" },
      { title: "Two", url: "https://example.net/two" },
    ]);
    expect(parseDuckDuckGoHtml("")).toEqual([]);
  });

  test("parses lite.duckduckgo.com rows and skips sponsored rows", () => {
    const results = parseDuckDuckGoLite(DDG_LITE_FIXTURE);
    expect(results).toEqual([
      {
        title: "Bun Docs",
        url: "https://bun.sh/docs",
        snippet: "Read the Bun documentation & guides.",
      },
      {
        title: "Example Org",
        url: "https://example.org/page",
        snippet: "Org snippet here.",
      },
    ]);
    expect(results.some((r) => r.title.includes("Sponsored"))).toBe(false);
    expect(results.some((r) => r.url.startsWith("mailto:"))).toBe(false);
    expect(parseDuckDuckGoLite("")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Provider selection
// ---------------------------------------------------------------------------

describe("resolveWebSearchProvider", () => {
  test("auto precedence is custom > searxng > brave > tavily > builtin", () => {
    expect(resolveWebSearchProvider()).toBe("builtin");

    process.env.TAVILY_API_KEY = "tvly";
    expect(resolveWebSearchProvider()).toBe("tavily");

    process.env.BRAVE_SEARCH_API_KEY = "brave";
    expect(resolveWebSearchProvider()).toBe("brave");

    process.env.SEARXNG_URL = "http://searx.local";
    expect(resolveWebSearchProvider()).toBe("searxng");

    process.env.WEB_SEARCH_ENDPOINT = "http://custom.local/search";
    expect(resolveWebSearchProvider()).toBe("custom");

    process.env.WEB_SEARCH_PROVIDER = "auto";
    expect(resolveWebSearchProvider()).toBe("custom");
  });

  test("WEB_SEARCH_SEARXNG_URL is honoured and SEARXNG_URL takes priority", () => {
    process.env.WEB_SEARCH_PROVIDER = "auto";
    process.env.WEB_SEARCH_SEARXNG_URL = "http://searx-fallback.local";
    expect(resolveWebSearchProvider()).toBe("searxng");

    process.env.SEARXNG_URL = "http://searx-primary.local";
    expect(resolveWebSearchProvider()).toBe("searxng");

    process.env.WEB_SEARCH_PROVIDER = "searxng";
    expect(resolveWebSearchProvider()).toBe("searxng");

    delete process.env.SEARXNG_URL;
    delete process.env.WEB_SEARCH_SEARXNG_URL;
    expect(resolveWebSearchProvider()).toBe("none");
  });

  test("explicit providers require their config and aliases/sentinels work", () => {
    process.env.WEB_SEARCH_PROVIDER = "none";
    process.env.BRAVE_SEARCH_API_KEY = "brave";
    process.env.TAVILY_API_KEY = "tvly";
    process.env.SEARXNG_URL = "http://searx.local";
    process.env.WEB_SEARCH_ENDPOINT = "http://custom.local/search";
    expect(resolveWebSearchProvider()).toBe("none");

    process.env.WEB_SEARCH_PROVIDER = "builtin";
    expect(resolveWebSearchProvider()).toBe("builtin");

    process.env.WEB_SEARCH_PROVIDER = "duckduckgo";
    expect(resolveWebSearchProvider()).toBe("builtin");

    process.env.WEB_SEARCH_PROVIDER = "brave";
    delete process.env.BRAVE_SEARCH_API_KEY;
    expect(resolveWebSearchProvider()).toBe("none");

    process.env.WEB_SEARCH_PROVIDER = "tavily";
    delete process.env.TAVILY_API_KEY;
    expect(resolveWebSearchProvider()).toBe("none");

    process.env.WEB_SEARCH_PROVIDER = "searxng";
    delete process.env.SEARXNG_URL;
    expect(resolveWebSearchProvider()).toBe("none");

    process.env.WEB_SEARCH_PROVIDER = "custom";
    delete process.env.WEB_SEARCH_ENDPOINT;
    expect(resolveWebSearchProvider()).toBe("none");

    process.env.WEB_SEARCH_PROVIDER = "unknown-value";
    process.env.WEB_SEARCH_ENDPOINT = "http://custom.local/search";
    expect(resolveWebSearchProvider()).toBe("custom");
  });
});

// ---------------------------------------------------------------------------
// Builtin provider end-to-end (local mock servers)
// ---------------------------------------------------------------------------

describe("builtin DuckDuckGo provider", () => {
  test("uses the primary HTML endpoint, sends query and browser-like headers", async () => {
    setBuiltinEnv();
    const out = await executeWebSearch("bun runtime", OPEN_CONFIG);
    expect(out.error).toBeUndefined();
    expect(out.results.map((r) => r.url)).toEqual([
      "https://bun.sh/",
      "https://example.com/path?a=1&b=2",
      "https://docs.example.org/guide?x=1&y=2",
    ]);
    expect(primaryRequests).toHaveLength(1);
    expect(fallbackRequests).toHaveLength(0);
    expect(primaryRequests[0]!.url.pathname).toBe("/html/");
    expect(primaryRequests[0]!.url.searchParams.get("q")).toBe("bun runtime");
    const headers = primaryRequests[0]!.headers;
    expect(headers.get("accept")).toContain("text/html");
    expect(headers.get("accept-language")).toContain("en-US");
    expect(headers.get("user-agent")).toContain("Mozilla/5.0");
  });

  test("applies allowed/blocked domain filtering to builtin results", async () => {
    setBuiltinEnv();
    const config: WebSearchToolConfig = {
      ...OPEN_CONFIG,
      allowedDomains: ["example.com", "docs.example.org"],
      blockedDomains: ["example.com"],
    };
    const out = await executeWebSearch("q", config);
    expect(out.error).toBeUndefined();
    expect(out.results.map((r) => r.url)).toEqual([
      "https://docs.example.org/guide?x=1&y=2",
    ]);
  });

  test("falls back to the lite endpoint when the primary returns no results", async () => {
    setBuiltinEnv();
    primaryHandler = () => new Response(EMPTY_HTML, { headers: { "content-type": "text/html" } });
    const out = await executeWebSearch("bun docs", OPEN_CONFIG);
    expect(out.error).toBeUndefined();
    expect(primaryRequests).toHaveLength(1);
    expect(fallbackRequests).toHaveLength(1);
    expect(fallbackRequests[0]!.url.pathname).toBe("/lite/");
    expect(fallbackRequests[0]!.url.searchParams.get("q")).toBe("bun docs");
    expect(out.results).toEqual([
      {
        title: "Bun Docs",
        url: "https://bun.sh/docs",
        snippet: "Read the Bun documentation & guides.",
      },
      {
        title: "Example Org",
        url: "https://example.org/page",
        snippet: "Org snippet here.",
      },
    ]);
  });

  test("falls back when the primary returns a non-ok status or network error", async () => {
    setBuiltinEnv();
    primaryHandler = () => new Response("boom", { status: 500 });
    const out = await executeWebSearch("bun docs", OPEN_CONFIG);
    expect(out.error).toBeUndefined();
    expect(primaryRequests).toHaveLength(1);
    expect(fallbackRequests).toHaveLength(1);
    expect(out.results.map((r) => r.url)).toEqual([
      "https://bun.sh/docs",
      "https://example.org/page",
    ]);

    // Network failure on primary (closed port) still falls back.
    resetWebSearchCache();
    primaryRequests = [];
    fallbackRequests = [];
    process.env.WEB_SEARCH_BUILTIN_ENDPOINT = `${deadBaseUrl}/html/`;
    const out2 = await executeWebSearch("bun docs", OPEN_CONFIG);
    expect(out2.error).toBeUndefined();
    expect(fallbackRequests).toHaveLength(1);
    expect(out2.results[0]!.url).toBe("https://bun.sh/docs");
  });

  test("maps primary 429 to too_many_requests without retrying the fallback", async () => {
    setBuiltinEnv();
    primaryHandler = () => new Response("slow down", { status: 429 });
    const out = await executeWebSearch("q", OPEN_CONFIG);
    expect(out.error).toBe("too_many_requests");
    expect(out.results).toEqual([]);
    expect(primaryRequests).toHaveLength(1);
    expect(fallbackRequests).toHaveLength(0);
  });

  test("maps fallback 429 to too_many_requests", async () => {
    setBuiltinEnv();
    primaryHandler = () => new Response(EMPTY_HTML, { headers: { "content-type": "text/html" } });
    fallbackHandler = () => new Response("slow down", { status: 429 });
    const out = await executeWebSearch("q", OPEN_CONFIG);
    expect(out.error).toBe("too_many_requests");
    expect(primaryRequests).toHaveLength(1);
    expect(fallbackRequests).toHaveLength(1);
  });

  test("returns unavailable when both endpoints fail", async () => {
    setBuiltinEnv();
    primaryHandler = () => new Response("boom", { status: 500 });
    fallbackHandler = () => new Response("boom", { status: 503 });
    const out = await executeWebSearch("q", OPEN_CONFIG);
    expect(out.error).toBe("unavailable");
    expect(primaryRequests).toHaveLength(1);
    expect(fallbackRequests).toHaveLength(1);

    // Both network failures.
    resetWebSearchCache();
    primaryRequests = [];
    fallbackRequests = [];
    process.env.WEB_SEARCH_BUILTIN_ENDPOINT = `${deadBaseUrl}/html/`;
    process.env.WEB_SEARCH_BUILTIN_FALLBACK_ENDPOINT = `${deadBaseUrl}/lite/`;
    const out2 = await executeWebSearch("q", OPEN_CONFIG);
    expect(out2.error).toBe("unavailable");
  });

  test("auto provider resolves to builtin when no keys or endpoints are configured", async () => {
    clearSearchEnv();
    process.env.WEB_SEARCH_BUILTIN_ENDPOINT = `http://127.0.0.1:${primaryServer.port}/html/`;
    process.env.WEB_SEARCH_BUILTIN_FALLBACK_ENDPOINT = `http://127.0.0.1:${fallbackServer.port}/lite/`;
    expect(resolveWebSearchProvider()).toBe("builtin");
    const out = await executeWebSearch("bun", OPEN_CONFIG);
    expect(out.error).toBeUndefined();
    expect(primaryRequests).toHaveLength(1);
    expect(out.results[0]!.url).toBe("https://bun.sh/");
  });

  test("duckduckgo alias selects the builtin provider", async () => {
    setBuiltinEnv();
    process.env.WEB_SEARCH_PROVIDER = "duckduckgo";
    const out = await executeWebSearch("bun", OPEN_CONFIG);
    expect(out.error).toBeUndefined();
    expect(primaryRequests).toHaveLength(1);
  });

  test("handles an endpoint that already contains query parameters", async () => {
    setBuiltinEnv("/html/?kl=us-en");
    const out = await executeWebSearch("bun runtime", OPEN_CONFIG);
    expect(out.error).toBeUndefined();
    expect(primaryRequests).toHaveLength(1);
    expect(primaryRequests[0]!.url.searchParams.get("kl")).toBe("us-en");
    expect(primaryRequests[0]!.url.searchParams.get("q")).toBe("bun runtime");
  });

  test("pre-aborted client signal returns unavailable without requests", async () => {
    setBuiltinEnv();
    const controller = new AbortController();
    controller.abort();
    const out = await executeWebSearch("q", OPEN_CONFIG, controller.signal);
    expect(out.error).toBe("unavailable");
    expect(primaryRequests).toHaveLength(0);
    expect(fallbackRequests).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// SearXNG provider end-to-end (local mock server)
// ---------------------------------------------------------------------------

describe("searxng provider", () => {
  test("requests search JSON and maps/filters results", async () => {
    process.env.WEB_SEARCH_PROVIDER = "searxng";
    process.env.SEARXNG_URL = `http://127.0.0.1:${searxngServer.port}/`;
    searxngHandler = () =>
      Response.json({
        results: [
          {
            title: "Searx allowed",
            url: "https://www.example.com/a",
            content: "content-a",
            age: "2 days",
          },
          {
            title: "Searx blocked",
            url: "https://blocked.example.com/b",
            description: "content-b",
          },
          {
            title: "Searx other",
            url: "https://other.org/c",
            page_age: "1 hour",
          },
          { title: "Bad protocol", url: "javascript:alert(1)" },
        ],
      });
    const config: WebSearchToolConfig = {
      ...OPEN_CONFIG,
      allowedDomains: ["example.com"],
      blockedDomains: ["blocked.example.com"],
    };
    const out = await executeWebSearch("bun search", config);
    expect(out.error).toBeUndefined();
    expect(searxngRequests).toHaveLength(1);
    const request = searxngRequests[0]!;
    expect(request.url.pathname).toBe("/search");
    expect(request.url.searchParams.get("q")).toBe("bun search");
    expect(request.url.searchParams.get("format")).toBe("json");
    expect(request.url.searchParams.get("categories")).toBe("general");
    expect(request.headers.get("accept")).toBe("application/json");
    expect(request.headers.get("user-agent")).toContain("Mozilla/5.0");
    expect(out.results).toEqual([
      {
        title: "Searx allowed",
        url: "https://www.example.com/a",
        page_age: "2 days",
        snippet: "content-a",
      },
    ]);
  });

  test("auto selects searxng from SEARXNG_URL / WEB_SEARCH_SEARXNG_URL", async () => {
    process.env.WEB_SEARCH_PROVIDER = "auto";
    process.env.WEB_SEARCH_SEARXNG_URL = `http://127.0.0.1:${searxngServer.port}`;
    searxngHandler = () =>
      Response.json({
        results: [{ title: "Fallback env", url: "https://example.net/x", content: "c" }],
      });
    const out = await executeWebSearch("q", OPEN_CONFIG);
    expect(out.error).toBeUndefined();
    expect(out.results).toEqual([
      { title: "Fallback env", url: "https://example.net/x", snippet: "c" },
    ]);
    expect(searxngRequests).toHaveLength(1);
  });

  test("maps 429, server errors and unparseable payloads", async () => {
    process.env.WEB_SEARCH_PROVIDER = "searxng";
    process.env.SEARXNG_URL = `http://127.0.0.1:${searxngServer.port}`;

    searxngHandler = () => new Response("slow down", { status: 429 });
    expect((await executeWebSearch("q", OPEN_CONFIG)).error).toBe("too_many_requests");

    resetWebSearchCache();
    searxngHandler = () => new Response("boom", { status: 500 });
    expect((await executeWebSearch("q", OPEN_CONFIG)).error).toBe("unavailable");

    resetWebSearchCache();
    searxngHandler = () => new Response("not json", { headers: { "content-type": "text/plain" } });
    expect((await executeWebSearch("q", OPEN_CONFIG)).error).toBe("unavailable");

    resetWebSearchCache();
    searxngHandler = () => Response.json({ results: "not-an-array" });
    expect((await executeWebSearch("q", OPEN_CONFIG)).error).toBe("unavailable");
  });
});
