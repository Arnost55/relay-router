import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  allocateServerFunctionName,
  collectClientToolNames,
  executeWebSearch,
  extractWebSearchTools,
  getWebSearchConfig,
  hasWebSearchTools,
  newServerToolUseId,
  resetWebSearchCache,
  resolveWebSearchProvider,
  saveWebSearchConfig,
  serverToolUseBlock,
  toOpenAIFunctionTool,
  webSearchResultBlock,
  webSearchToolMessageContent,
  type WebSearchToolConfig,
} from "../src/server-tools";
import { anthropicToOpenAI } from "../src/translate";
import { executeMessages } from "../src/core";
import * as store from "../src/store";
import { getCatalog, invalidateCatalog } from "../src/catalog";

const WEB_SEARCH_TOOL = {
  type: "web_search_20250305",
  name: "web_search",
  max_uses: 5,
};

const ENV_KEYS = [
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
for (const key of ENV_KEYS) originalEnv[key] = process.env[key];

let upstreamRequests: any[] = [];
let upstreamHandler: (body: any, index: number) => Response | Promise<Response> = () =>
  Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });

let searchRequests: { body: any; authorization: string | null }[] = [];
let searchHandler: (body: any) => Response | Promise<Response> = () =>
  Response.json({ results: [] });

let upstreamServer: ReturnType<typeof Bun.serve>;
let searchServer: ReturnType<typeof Bun.serve>;
let providerId = "";

function setCustomSearchEnv() {
  process.env.WEB_SEARCH_PROVIDER = "custom";
  process.env.WEB_SEARCH_ENDPOINT = `http://127.0.0.1:${searchServer.port}/search`;
  process.env.WEB_SEARCH_API_KEY = "test-search-key";
  delete process.env.BRAVE_SEARCH_API_KEY;
  delete process.env.TAVILY_API_KEY;
  delete process.env.WEB_SEARCH_MAX_USES;
  delete process.env.SEARXNG_URL;
  delete process.env.WEB_SEARCH_SEARXNG_URL;
  delete process.env.WEB_SEARCH_BUILTIN_ENDPOINT;
  delete process.env.WEB_SEARCH_BUILTIN_FALLBACK_ENDPOINT;
}

function clearSearchEnv() {
  for (const key of [
    "WEB_SEARCH_PROVIDER",
    "WEB_SEARCH_ENDPOINT",
    "WEB_SEARCH_API_KEY",
    "BRAVE_SEARCH_API_KEY",
    "TAVILY_API_KEY",
    "SEARXNG_URL",
    "WEB_SEARCH_SEARXNG_URL",
    "WEB_SEARCH_BUILTIN_ENDPOINT",
    "WEB_SEARCH_BUILTIN_FALLBACK_ENDPOINT",
  ]) {
    delete process.env[key];
  }
  // Auto would now fall back to the keyless builtin provider (network).
  // Disable search explicitly so offline tests keep observing "unavailable".
  process.env.WEB_SEARCH_PROVIDER = "none";
}

function completionResponse(options: {
  content?: string | null;
  toolCalls?: any[];
  finishReason?: string;
  reasoningContent?: string;
  usage?: { prompt_tokens: number; completion_tokens: number };
  omitUsage?: boolean;
}): Response {
  const finish =
    options.finishReason ?? (options.toolCalls?.length ? "tool_calls" : "stop");
  const payload: any = {
    choices: [
      {
        message: {
          role: "assistant",
          content: options.content ?? null,
          ...(options.toolCalls ? { tool_calls: options.toolCalls } : {}),
          ...(options.reasoningContent
            ? { reasoning_content: options.reasoningContent }
            : {}),
        },
        finish_reason: finish,
      },
    ],
  };
  if (!options.omitUsage) {
    payload.usage = options.usage ?? { prompt_tokens: 10, completion_tokens: 2 };
  }
  return Response.json(payload);
}

function toolCall(id: string, name: string, args: Record<string, unknown>) {
  return {
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}

function sseResponse(frames: unknown[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const frame of frames) {
          const text = typeof frame === "string" ? frame : `data: ${JSON.stringify(frame)}\n\n`;
          controller.enqueue(encoder.encode(text));
        }
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function collectSse(res: Response): Promise<{ event: string; data: any }[]> {
  const text = await res.text();
  const events: { event: string; data: any }[] = [];
  for (const block of text.split("\n\n")) {
    let event = "";
    let data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (!data) continue;
    events.push({ event, data: JSON.parse(data) });
  }
  return events;
}

beforeAll(async () => {
  upstreamServer = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [{ id: "gpt-server-tools", name: "GPT Server Tools" }],
        });
      }
      if (url.pathname === "/v1/chat/completions") {
        const body = await req.json();
        upstreamRequests.push(body);
        return upstreamHandler(body, upstreamRequests.length - 1);
      }
      return new Response("not found", { status: 404 });
    },
  });

  searchServer = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/search") return new Response("not found", { status: 404 });
      const body = await req.json();
      searchRequests.push({
        body,
        authorization: req.headers.get("authorization"),
      });
      return searchHandler(body);
    },
  });

  setCustomSearchEnv();

  const provider = store.createProvider({
    name: "ServerToolsMock",
    type: "openai",
    base_url: `http://127.0.0.1:${upstreamServer.port}/v1`,
    api_key: "mock",
    enabled: true,
  });
  providerId = provider.id;
  invalidateCatalog();
  await getCatalog(true);
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  if (providerId) {
    try {
      store.deleteProvider(providerId);
    } catch {
      /* ignore */
    }
  }
  invalidateCatalog();
  try {
    upstreamServer.stop(true);
  } catch {
    /* ignore */
  }
  try {
    searchServer.stop(true);
  } catch {
    /* ignore */
  }
});

beforeEach(() => {
  resetWebSearchCache();
  upstreamRequests = [];
  searchRequests = [];
  searchHandler = () =>
    Response.json({
      results: [
        {
          title: "Default result",
          url: "https://example.com/default",
          description: "default snippet",
        },
      ],
    });
  upstreamHandler = () =>
    completionResponse({ content: "ok", usage: { prompt_tokens: 1, completion_tokens: 1 } });
  setCustomSearchEnv();
});

describe("server tool helpers", () => {
  test("extracts web_search tools and converts them to valid OpenAI functions", () => {
    const body = {
      tools: [
        {
          type: "web_search_20250305",
          name: "web_search",
          max_uses: 3,
          allowed_domains: ["example.com"],
          blocked_domains: ["blocked.com"],
        },
        { type: "web_fetch_20250124", name: "web_fetch" },
        { name: "get", input_schema: { type: "object" } },
      ],
    };
    expect(hasWebSearchTools(body)).toBe(true);
    const tools = extractWebSearchTools(body);
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      name: "web_search",
      type: "web_search_20250305",
      maxUses: 3,
      allowedDomains: ["example.com"],
      blockedDomains: ["blocked.com"],
    });

    const fn = toOpenAIFunctionTool(tools[0]!);
    expect(fn.type).toBe("function");
    expect(fn.function.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(fn.function.name).toBe("web_search");
    expect(fn.function.parameters).toEqual({
      type: "object",
      properties: { query: { type: "string", description: "Search query" } },
      required: ["query"],
    });
    expect(fn.function.description).toContain("example.com");
    expect(fn.function.description).toContain("blocked.com");

    const plain = extractWebSearchTools({ tools: [{ name: "web_search" }] });
    expect(plain).toHaveLength(1);
    expect(plain[0]!.name).toBe("web_search");

    expect(hasWebSearchTools({ tools: [{ type: "bash_20250124", name: "bash" }] })).toBe(false);

    process.env.WEB_SEARCH_MAX_USES = "7";
    expect(extractWebSearchTools({ tools: [{ name: "web_search" }] })[0]!.maxUses).toBe(7);
    if (originalEnv.WEB_SEARCH_MAX_USES === undefined) {
      delete process.env.WEB_SEARCH_MAX_USES;
    } else {
      process.env.WEB_SEARCH_MAX_USES = originalEnv.WEB_SEARCH_MAX_USES;
    }
  });

  test("allocates collision-free server function names and collects client tool names", () => {
    const body = {
      tools: [
        { name: "web_search", input_schema: { type: "object" } },
        { name: "custom_tool", type: "custom" },
        { type: "web_search_20250305", name: "web_search" },
        { type: "web_fetch_20250124", name: "web_fetch" },
      ],
    };
    expect([...collectClientToolNames(body)].sort()).toEqual([
      "custom_tool",
      "web_search",
    ]);
    const taken = collectClientToolNames(body);
    const configs = extractWebSearchTools(body);
    const first = allocateServerFunctionName(configs[0]!, taken);
    const secondConfig = { ...configs[0]!, name: "web_search" };
    const second = allocateServerFunctionName(secondConfig, taken);
    expect(first).toBe("__relay_web_search");
    expect(second).toBe("__relay_web_search_2");
    expect(new Set([...collectClientToolNames(body), first, second]).size).toBe(4);

    const tool = toOpenAIFunctionTool(configs[0]!, first);
    expect(tool.function.name).toBe("__relay_web_search");
  });

  test("builds Anthropic server tool blocks and OpenAI tool message content", () => {
    const id = newServerToolUseId();
    expect(id).toMatch(/^srvtoolu_[0-9a-f]{32}$/);
    expect(serverToolUseBlock(id, "web_search", { query: "q" })).toEqual({
      type: "server_tool_use",
      id,
      name: "web_search",
      input: { query: "q" },
    });

    const success = webSearchResultBlock("srvtoolu_1", [
      { title: "T", url: "https://example.com", page_age: "1 day", snippet: "s" },
    ]);
    expect(success).toEqual({
      type: "web_search_tool_result",
      tool_use_id: "srvtoolu_1",
      content: [
        { type: "web_search_result", title: "T", url: "https://example.com", page_age: "1 day" },
      ],
    });

    const error = webSearchResultBlock("srvtoolu_1", {
      results: [],
      error: "unavailable",
    });
    expect(error).toEqual({
      type: "web_search_tool_result",
      tool_use_id: "srvtoolu_1",
      content: { type: "web_search_tool_result_error", error_code: "unavailable" },
    });

    const message = JSON.parse(
      webSearchToolMessageContent("q", {
        results: [{ title: "T", url: "https://example.com", snippet: "s" }],
      }),
    );
    expect(message).toEqual({
      query: "q",
      results: [{ title: "T", url: "https://example.com", snippet: "s" }],
    });
  });
});

describe("executeWebSearch", () => {
  test("custom provider sends query and maps/filters results", async () => {
    searchHandler = () =>
      Response.json({
        results: [
          {
            title: "Allowed",
            url: "https://www.example.com/a",
            description: "desc-a",
            page_age: "2 days",
          },
          {
            title: "Blocked",
            url: "https://blocked.example.com/b",
            content: "desc-b",
          },
          {
            title: "Subdomain",
            url: "https://docs.example.com/c",
            snippet: "snip-c",
            age: 5,
          },
          { title: "Other", url: "https://other.org/d" },
        ],
      });
    const config: WebSearchToolConfig = {
      name: "web_search",
      type: "web_search_20250305",
      maxUses: 5,
      allowedDomains: ["example.com"],
      blockedDomains: ["blocked.example.com"],
    };
    const out = await executeWebSearch("hello world", config);
    expect(searchRequests).toHaveLength(1);
    expect(searchRequests[0]!.body).toEqual({
      query: "hello world",
      max_results: 5,
    });
    expect(searchRequests[0]!.authorization).toBe("Bearer test-search-key");
    expect(out.error).toBeUndefined();
    expect(out.results).toEqual([
      {
        title: "Allowed",
        url: "https://www.example.com/a",
        page_age: "2 days",
        snippet: "desc-a",
      },
      {
        title: "Subdomain",
        url: "https://docs.example.com/c",
        page_age: 5,
        snippet: "snip-c",
      },
    ]);
  });

  test("accepts top-level arrays and web.results envelopes", async () => {
    const config: WebSearchToolConfig = {
      name: "web_search",
      type: "web_search_20250305",
      maxUses: 5,
    };
    searchHandler = () =>
      Response.json([{ title: "Array", url: "https://a.example", description: "d" }]);
    const arrayOut = await executeWebSearch("q", config);
    expect(arrayOut.results[0]).toMatchObject({ title: "Array", url: "https://a.example" });

    resetWebSearchCache();
    searchHandler = () =>
      Response.json({ web: { results: [{ title: "Web", url: "https://w.example" }] } });
    const webOut = await executeWebSearch("q", config);
    expect(webOut.results[0]).toMatchObject({ title: "Web", url: "https://w.example" });
  });

  test("validates queries and maps provider failures", async () => {
    const config: WebSearchToolConfig = {
      name: "web_search",
      type: "web_search_20250305",
      maxUses: 5,
    };
    expect((await executeWebSearch("   ", config)).error).toBe("invalid_input");
    expect((await executeWebSearch("x".repeat(2001), config)).error).toBe("query_too_long");

    searchHandler = () => new Response("slow down", { status: 429 });
    expect((await executeWebSearch("q", config)).error).toBe("too_many_requests");

    resetWebSearchCache();
    searchHandler = () => new Response("boom", { status: 500 });
    expect((await executeWebSearch("q", config)).error).toBe("unavailable");

    resetWebSearchCache();
    clearSearchEnv();
    expect((await executeWebSearch("q", config)).error).toBe("unavailable");
    setCustomSearchEnv();
  });

  test("hardens domain matching and result URL filtering", async () => {
    const config: WebSearchToolConfig = {
      name: "web_search",
      type: "web_search_20250305",
      maxUses: 5,
      allowedDomains: ["example.com"],
      blockedDomains: ["blocked.com"],
    };
    searchHandler = () =>
      Response.json({
        results: [
          { title: "Blocked dot", url: "https://blocked.com./x" },
          { title: "Allowed dot", url: "https://example.com./ok" },
          { title: "Good", url: "https://sub.example.com/good" },
        ],
      });
    const filtered = await executeWebSearch("q", config);
    expect(filtered.results.map((result) => result.title)).toEqual([
      "Allowed dot",
      "Good",
    ]);

    const openConfig: WebSearchToolConfig = {
      name: "web_search",
      type: "web_search_20250305",
      maxUses: 5,
    };
    resetWebSearchCache();
    searchHandler = () =>
      Response.json({
        results: [
          { title: "JS", url: "javascript:alert(1)" },
          { title: "Data", url: "data:text/html,hi" },
          { title: "Relative", url: "/not-absolute" },
          { title: "Https", url: "https://example.com/good" },
        ],
      });
    const safe = await executeWebSearch("q", openConfig);
    expect(safe.results.map((result) => result.title)).toEqual(["Https"]);
  });

  test("aborts quickly when the client signal is already aborted", async () => {
    const config: WebSearchToolConfig = {
      name: "web_search",
      type: "web_search_20250305",
      maxUses: 5,
    };
    const controller = new AbortController();
    controller.abort();
    const out = await executeWebSearch("q", config, controller.signal);
    expect(out.error).toBe("unavailable");
    expect(searchRequests).toHaveLength(0);
  });
});

describe("translate integration", () => {
  test("converts web_search when enabled and keeps client tools / strips other server tools", () => {
    const out = anthropicToOpenAI(
      {
        model: "x",
        messages: [{ role: "user", content: "hi" }],
        tools: [
          { type: "web_search_20250305", name: "web_search", max_uses: 2 },
          { type: "bash_20250124", name: "bash" },
          { name: "get", input_schema: { type: "object" } },
        ],
        tool_choice: { type: "tool", name: "web_search" },
      },
      { serverTools: true },
    );
    expect(out.tools.map((tool: any) => tool.function.name)).toEqual([
      "get",
      "web_search",
    ]);
    expect(out.tool_choice).toEqual({
      type: "function",
      function: { name: "web_search" },
    });

    const onlyServer = anthropicToOpenAI(
      {
        model: "x",
        messages: [],
        tools: [{ type: "bash_20250124", name: "bash" }],
      },
      { serverTools: true },
    );
    expect(onlyServer.tools).toBeUndefined();

    const withSafeguards = anthropicToOpenAI(
      {
        model: "x",
        messages: [{ role: "user", content: "hi" }],
        safeguards: { type: "auto", unknown: { nested: true } },
        unknown_field: 42,
      },
      { serverTools: true },
    );
    expect((withSafeguards as any).safeguards).toBeUndefined();
    expect((withSafeguards as any).unknown_field).toBeUndefined();
    expect(withSafeguards.messages).toEqual([{ role: "user", content: "hi" }]);
  });
});

describe("OpenAI-compatible server tool execution loop", () => {
  test("non-streaming executes web_search and aggregates usage", async () => {
    upstreamHandler = (_body, index) => {
      if (index === 0) {
        return completionResponse({
          toolCalls: [toolCall("call_search_1", "web_search", { query: "bun runtime" })],
          finishReason: "tool_calls",
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        });
      }
      return completionResponse({
        content: "Bun is a fast runtime.",
        finishReason: "stop",
        usage: { prompt_tokens: 20, completion_tokens: 5 },
      });
    };
    const res = await executeMessages(
      {
        model: "gpt-server-tools",
        max_tokens: 100,
        messages: [{ role: "user", content: "search bun" }],
        tools: [WEB_SEARCH_TOOL],
      },
      { path: "/v1/messages" },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.content[0]).toMatchObject({
      type: "server_tool_use",
      name: "web_search",
      input: { query: "bun runtime" },
    });
    expect(json.content[0].id).toMatch(/^srvtoolu_[0-9a-f]{32}$/);
    expect(json.content[1]).toEqual({
      type: "web_search_tool_result",
      tool_use_id: json.content[0].id,
      content: [
        {
          type: "web_search_result",
          title: "Default result",
          url: "https://example.com/default",
        },
      ],
    });
    expect(json.content[2]).toMatchObject({ type: "text", text: "Bun is a fast runtime." });
    expect(json.usage.server_tool_use).toEqual({
      web_search_requests: 1,
      web_fetch_requests: 0,
    });
    expect(json.usage.input_tokens).toBe(30);
    expect(json.usage.output_tokens).toBe(7);

    expect(upstreamRequests).toHaveLength(2);
    expect(
      upstreamRequests[0].tools.some((tool: any) => tool.function?.name === "web_search"),
    ).toBe(true);
    const second = upstreamRequests[1];
    const assistant = second.messages.find(
      (message: any) => message.role === "assistant" && Array.isArray(message.tool_calls),
    );
    expect(assistant.tool_calls[0].id).toBe("call_search_1");
    expect(assistant.tool_calls[0].function.name).toBe("web_search");
    const toolMessage = second.messages.find((message: any) => message.role === "tool");
    expect(toolMessage.tool_call_id).toBe("call_search_1");
    const payload = JSON.parse(toolMessage.content);
    expect(payload.query).toBe("bun runtime");
    expect(payload.results[0]).toMatchObject({
      title: "Default result",
      url: "https://example.com/default",
    });
  });

  test("streaming streams server tool blocks before final text", async () => {
    searchHandler = () =>
      Response.json({
        results: [
          {
            title: "Stream result",
            url: "https://example.com/stream",
            description: "stream snippet",
            page_age: "1 day",
          },
        ],
      });
    upstreamHandler = (_body, index) => {
      if (index === 0) {
        return sseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_stream_1",
                      type: "function",
                      function: { name: "web_search", arguments: "" },
                    },
                  ],
                },
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, function: { arguments: '{"query":"stream search"}' } },
                  ],
                },
              },
            ],
          },
          {
            choices: [{ delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 12, completion_tokens: 3 },
          },
          "data: [DONE]\n\n",
        ]);
      }
      return sseResponse([
        { choices: [{ delta: { content: "Here is " } }] },
        { choices: [{ delta: { content: "the answer." } }] },
        {
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 25, completion_tokens: 4 },
        },
        "data: [DONE]\n\n",
      ]);
    };

    const res = await executeMessages(
      {
        model: "gpt-server-tools",
        max_tokens: 100,
        stream: true,
        messages: [{ role: "user", content: "search stream" }],
        tools: [WEB_SEARCH_TOOL],
      },
      { path: "/v1/messages" },
    );
    expect(res.status).toBe(200);
    const events = await collectSse(res);
    const names = events.map((event) => event.event);
    expect(names.filter((name) => name === "message_start")).toHaveLength(1);
    expect(names[names.length - 1]).toBe("message_stop");

    const starts = events.filter((event) => event.event === "content_block_start");
    expect(starts.map((event) => event.data.content_block.type)).toEqual([
      "server_tool_use",
      "web_search_tool_result",
      "text",
    ]);
    expect(starts.map((event) => event.data.index)).toEqual([0, 1, 2]);

    const serverUse = starts[0]!.data;
    expect(serverUse.content_block.name).toBe("web_search");
    expect(serverUse.content_block.id).toMatch(/^srvtoolu_[0-9a-f]{32}$/);
    const useDelta = events.find(
      (event) =>
        event.event === "content_block_delta" && event.data.index === serverUse.index,
    );
    expect(JSON.parse(useDelta!.data.delta.partial_json)).toEqual({
      query: "stream search",
    });

    const resultStart = starts[1]!.data;
    expect(resultStart.content_block.tool_use_id).toBe(serverUse.content_block.id);
    expect(resultStart.content_block.content).toEqual([
      {
        type: "web_search_result",
        title: "Stream result",
        url: "https://example.com/stream",
        page_age: "1 day",
      },
    ]);
    const text = events
      .filter(
        (event) =>
          event.event === "content_block_delta" &&
          event.data.delta.type === "text_delta",
      )
      .map((event) => event.data.delta.text)
      .join("");
    expect(text).toBe("Here is the answer.");

    const messageDelta = events.find((event) => event.event === "message_delta");
    expect(messageDelta!.data.delta.stop_reason).toBe("end_turn");
    expect(messageDelta!.data.usage.server_tool_use).toEqual({
      web_search_requests: 1,
      web_fetch_requests: 0,
    });

    expect(upstreamRequests).toHaveLength(2);
    expect(upstreamRequests[1].stream).toBe(true);
    const toolMessage = upstreamRequests[1].messages.find(
      (message: any) => message.role === "tool",
    );
    expect(toolMessage.tool_call_id).toBe("call_stream_1");
  });

  test("enforces max_uses and reports max_uses_exceeded", async () => {
    upstreamHandler = (_body, index) => {
      if (index === 0) {
        return completionResponse({
          toolCalls: [toolCall("call_1", "web_search", { query: "first" })],
          finishReason: "tool_calls",
          usage: { prompt_tokens: 5, completion_tokens: 1 },
        });
      }
      if (index === 1) {
        return completionResponse({
          toolCalls: [toolCall("call_2", "web_search", { query: "second" })],
          finishReason: "tool_calls",
          usage: { prompt_tokens: 6, completion_tokens: 1 },
        });
      }
      return completionResponse({
        content: "finished",
        finishReason: "stop",
        usage: { prompt_tokens: 7, completion_tokens: 1 },
      });
    };

    const res = await executeMessages(
      {
        model: "gpt-server-tools",
        max_tokens: 50,
        messages: [{ role: "user", content: "two searches" }],
        tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }],
      },
      { path: "/v1/messages" },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    const results = json.content.filter(
      (block: any) => block.type === "web_search_tool_result",
    );
    expect(results).toHaveLength(2);
    expect(results[0].content[0].type).toBe("web_search_result");
    expect(results[1].content).toEqual({
      type: "web_search_tool_result_error",
      error_code: "max_uses_exceeded",
    });
    expect(json.content[json.content.length - 1]).toMatchObject({
      type: "text",
      text: "finished",
    });
    expect(json.usage.server_tool_use.web_search_requests).toBe(1);
    expect(searchRequests).toHaveLength(1);
    expect(upstreamRequests).toHaveLength(3);
  });

  test("reports unavailable when no search backend is configured", async () => {
    clearSearchEnv();
    upstreamHandler = (_body, index) => {
      if (index === 0) {
        return completionResponse({
          toolCalls: [toolCall("call_1", "web_search", { query: "anything" })],
          finishReason: "tool_calls",
          usage: { prompt_tokens: 4, completion_tokens: 1 },
        });
      }
      return completionResponse({
        content: "No backend answer",
        finishReason: "stop",
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      });
    };

    const res = await executeMessages(
      {
        model: "gpt-server-tools",
        max_tokens: 50,
        messages: [{ role: "user", content: "search" }],
        tools: [WEB_SEARCH_TOOL],
      },
      { path: "/v1/messages" },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    const resultBlock = json.content.find(
      (block: any) => block.type === "web_search_tool_result",
    );
    expect(resultBlock.content).toEqual({
      type: "web_search_tool_result_error",
      error_code: "unavailable",
    });
    expect(json.content[json.content.length - 1]).toMatchObject({
      type: "text",
      text: "No backend answer",
    });
    expect(upstreamRequests).toHaveLength(2);
    setCustomSearchEnv();
  });

  test("client tool calls still work after server search translation", async () => {
    upstreamHandler = (_body, index) => {
      if (index === 0) {
        return completionResponse({
          toolCalls: [toolCall("call_search", "web_search", { query: "paris" })],
          finishReason: "tool_calls",
          usage: { prompt_tokens: 8, completion_tokens: 2 },
        });
      }
      return completionResponse({
        toolCalls: [
          {
            id: "call_client_9",
            type: "function",
            function: { name: "get_weather", arguments: '{"city":"Paris"}' },
          },
        ],
        finishReason: "tool_calls",
        usage: { prompt_tokens: 9, completion_tokens: 3 },
      });
    };

    const res = await executeMessages(
      {
        model: "gpt-server-tools",
        max_tokens: 80,
        messages: [{ role: "user", content: "search then weather" }],
        tools: [
          WEB_SEARCH_TOOL,
          {
            name: "get_weather",
            description: "Weather",
            input_schema: {
              type: "object",
              properties: { city: { type: "string" } },
            },
          },
        ],
      },
      { path: "/v1/messages" },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.stop_reason).toBe("tool_use");
    expect(json.content[0].type).toBe("server_tool_use");
    expect(json.content[1].type).toBe("web_search_tool_result");
    expect(json.content[2]).toEqual({
      type: "tool_use",
      id: "call_client_9",
      name: "get_weather",
      input: { city: "Paris" },
    });
    expect(upstreamRequests).toHaveLength(2);
    expect(
      upstreamRequests[0].tools.map((tool: any) => tool.function.name),
    ).toEqual(["get_weather", "web_search"]);
  });
});

describe("server tool hardening", () => {
  test("client/server tool-name collisions get a unique server function name", async () => {
    const clientTool = {
      name: "web_search",
      description: "Client search",
      input_schema: { type: "object", properties: { q: { type: "string" } } },
    };
    upstreamHandler = (_body, index) => {
      if (index === 0) {
        return completionResponse({
          toolCalls: [
            toolCall("call_server_1", "__relay_web_search", { query: "server query" }),
          ],
          finishReason: "tool_calls",
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        });
      }
      return completionResponse({
        toolCalls: [toolCall("call_client_1", "web_search", { q: "client query" })],
        finishReason: "tool_calls",
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      });
    };

    const res = await executeMessages(
      {
        model: "gpt-server-tools",
        max_tokens: 80,
        messages: [{ role: "user", content: "search both" }],
        tools: [WEB_SEARCH_TOOL, clientTool],
      },
      { path: "/v1/messages" },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.content[0]).toMatchObject({
      type: "server_tool_use",
      name: "web_search",
      input: { query: "server query" },
    });
    expect(json.content[1].type).toBe("web_search_tool_result");
    expect(json.content[2]).toEqual({
      type: "tool_use",
      id: "call_client_1",
      name: "web_search",
      input: { q: "client query" },
    });

    const names = upstreamRequests[0].tools.map((tool: any) => tool.function.name);
    expect(names).toEqual(["web_search", "__relay_web_search"]);
    expect(new Set(names).size).toBe(names.length);
    const assistant = upstreamRequests[1].messages.find(
      (message: any) => message.role === "assistant" && Array.isArray(message.tool_calls),
    );
    expect(assistant.tool_calls[0].function.name).toBe("__relay_web_search");
    expect(searchRequests).toHaveLength(1);
    expect(searchRequests[0]!.body.query).toBe("server query");
  });

  test("streaming tool calls without index accumulate continuation and parallel deltas", async () => {
    upstreamHandler = (_body, index) => {
      if (index === 0) {
        return sseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      id: "call_a",
                      type: "function",
                      function: { name: "web_search", arguments: '{"query":"alpha"}' },
                    },
                  ],
                },
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { function: { name: "web_search", arguments: "" } },
                  ],
                },
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      id: "call_b",
                      type: "function",
                      function: { name: "web_search", arguments: '{"query":"beta"}' },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
          "data: [DONE]\n\n",
        ]);
      }
      return sseResponse([
        { choices: [{ delta: { content: "done" } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
        "data: [DONE]\n\n",
      ]);
    };

    const res = await executeMessages(
      {
        model: "gpt-server-tools",
        max_tokens: 80,
        stream: true,
        messages: [{ role: "user", content: "search two" }],
        tools: [WEB_SEARCH_TOOL],
      },
      { path: "/v1/messages" },
    );
    expect(res.status).toBe(200);
    const events = await collectSse(res);
    const starts = events.filter((event) => event.event === "content_block_start");
    const serverStarts = starts.filter(
      (event) => event.data.content_block.type === "server_tool_use",
    );
    expect(serverStarts).toHaveLength(2);
    expect(serverStarts.map((event) => event.data.content_block.name)).toEqual([
      "web_search",
      "web_search",
    ]);
    const queries = searchRequests.map((request) => request.body.query).sort();
    expect(queries).toEqual(["alpha", "beta"]);
    expect(upstreamRequests).toHaveLength(2);
    const assistant = upstreamRequests[1].messages.find(
      (message: any) => message.role === "assistant" && Array.isArray(message.tool_calls),
    );
    expect(assistant.tool_calls).toHaveLength(2);
    expect(
      assistant.tool_calls.every(
        (call: any) => call.function.name === "web_search",
      ),
    ).toBe(true);
  });

  test("streaming error objects emit an Anthropic error event and no message_stop", async () => {
    upstreamHandler = (_body, index) => {
      if (index === 0) {
        return sseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_stream_err",
                      type: "function",
                      function: { name: "web_search", arguments: '{"query":"q"}' },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
          "data: [DONE]\n\n",
        ]);
      }
      return sseResponse([
        { choices: [{ delta: { content: "partial" } }] },
        { error: { message: "boom" } },
      ]);
    };

    const res = await executeMessages(
      {
        model: "gpt-server-tools",
        max_tokens: 80,
        stream: true,
        messages: [{ role: "user", content: "stream error" }],
        tools: [WEB_SEARCH_TOOL],
      },
      { path: "/v1/messages" },
    );
    expect(res.status).toBe(200);
    const events = await collectSse(res);
    const errorEvent = events.find((event) => event.event === "error");
    expect(errorEvent).toBeDefined();
    expect(errorEvent!.data.error.message).toBe("boom");
    expect(events.some((event) => event.event === "message_stop")).toBe(false);

    const logs = store.queryLogs({ model: "gpt-server-tools", limit: 10 });
    const streamLog = logs.find((log) => log.stream === 1);
    expect(streamLog).toBeDefined();
    expect(streamLog!.ok).toBe(0);
  });

  test("non-stream JSON error object after a search returns 502 without retrying", async () => {
    upstreamHandler = (_body, index) => {
      if (index === 0) {
        return completionResponse({
          toolCalls: [toolCall("call_1", "web_search", { query: "q" })],
          finishReason: "tool_calls",
          usage: { prompt_tokens: 5, completion_tokens: 1 },
        });
      }
      return Response.json({ error: { message: "boom" } });
    };

    const res = await executeMessages(
      {
        model: "gpt-server-tools",
        max_tokens: 80,
        messages: [{ role: "user", content: "json error" }],
        tools: [WEB_SEARCH_TOOL],
      },
      { path: "/v1/messages" },
    );
    expect(res.status).toBe(502);
    const json = (await res.json()) as any;
    expect(json.error.message).toBe("boom");
    expect(searchRequests).toHaveLength(1);
    expect(upstreamRequests).toHaveLength(2);
  });

  test("a failed turn after a search is not retried or sent to a fallback", async () => {
    upstreamHandler = (_body, index) => {
      if (index === 0) {
        return completionResponse({
          toolCalls: [toolCall("call_1", "web_search", { query: "q" })],
          finishReason: "tool_calls",
          usage: { prompt_tokens: 5, completion_tokens: 1 },
        });
      }
      return new Response("server exploded", { status: 500 });
    };

    const res = await executeMessages(
      {
        model: "gpt-server-tools",
        max_tokens: 80,
        messages: [{ role: "user", content: "retry guard" }],
        tools: [WEB_SEARCH_TOOL],
      },
      { path: "/v1/messages" },
    );
    expect(res.status).toBe(502);
    const json = (await res.json()) as any;
    expect(json.error.type).toBe("api_error");
    expect(searchRequests).toHaveLength(1);
    expect(upstreamRequests).toHaveLength(2);
  });

  test("usage keeps the estimate when upstream turns omit usage metadata", async () => {
    upstreamHandler = (_body, index) => {
      if (index === 0) {
        return completionResponse({
          toolCalls: [toolCall("call_1", "web_search", { query: "q" })],
          finishReason: "tool_calls",
          omitUsage: true,
        });
      }
      return completionResponse({
        content: "answer",
        finishReason: "stop",
        omitUsage: true,
      });
    };

    const jsonRes = await executeMessages(
      {
        model: "gpt-server-tools",
        max_tokens: 80,
        messages: [{ role: "user", content: "no usage json" }],
        tools: [WEB_SEARCH_TOOL],
      },
      { path: "/v1/messages" },
    );
    expect(jsonRes.status).toBe(200);
    const jsonBody = (await jsonRes.json()) as any;
    expect(jsonBody.usage.input_tokens).toBeGreaterThan(0);

    resetWebSearchCache();
    upstreamHandler = (_body, index) => {
      if (index === 0) {
        return sseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_no_usage",
                      type: "function",
                      function: { name: "web_search", arguments: '{"query":"q"}' },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
          "data: [DONE]\n\n",
        ]);
      }
      return sseResponse([
        { choices: [{ delta: { content: "answer" } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
        "data: [DONE]\n\n",
      ]);
    };
    const streamRes = await executeMessages(
      {
        model: "gpt-server-tools",
        max_tokens: 80,
        stream: true,
        messages: [{ role: "user", content: "no usage stream" }],
        tools: [WEB_SEARCH_TOOL],
      },
      { path: "/v1/messages" },
    );
    expect(streamRes.status).toBe(200);
    const events = await collectSse(streamRes);
    const delta = events.find((event) => event.event === "message_delta");
    expect(delta!.data.usage.input_tokens).toBeGreaterThan(0);
  });

  test("server-tool requests bypass the response cache", async () => {
    const { config } = await import("../src/config");
    const previousTtl = (config as any).responseCacheTtlMs;
    (config as any).responseCacheTtlMs = 60_000;
    try {
      upstreamHandler = (_body, index) => {
        if (index % 2 === 0) {
          return completionResponse({
            toolCalls: [toolCall(`call_${index}`, "web_search", { query: "q" })],
            finishReason: "tool_calls",
            usage: { prompt_tokens: 5, completion_tokens: 1 },
          });
        }
        return completionResponse({
          content: "fresh",
          finishReason: "stop",
          usage: { prompt_tokens: 5, completion_tokens: 1 },
        });
      };
      const request = () =>
        executeMessages(
          {
            model: "gpt-server-tools",
            max_tokens: 80,
            messages: [{ role: "user", content: "cache me" }],
            tools: [WEB_SEARCH_TOOL],
          },
          { path: "/v1/messages" },
        );
      const first = await request();
      expect(first.status).toBe(200);
      expect(first.headers.get("x-router-cache")).toBeNull();
      resetWebSearchCache();
      const second = await request();
      expect(second.status).toBe(200);
      expect(second.headers.get("x-router-cache")).toBeNull();
      expect(searchRequests).toHaveLength(2);
      expect(upstreamRequests).toHaveLength(4);
    } finally {
      (config as any).responseCacheTtlMs = previousTtl;
    }
  });

  test("thinking is ordered first in JSON and suppressed after server blocks in streams", async () => {
    let jsonTurn = 0;
    upstreamHandler = () => {
      if (jsonTurn === 0) {
        jsonTurn += 1;
        return completionResponse({
          toolCalls: [toolCall("call_1", "web_search", { query: "q" })],
          finishReason: "tool_calls",
          usage: { prompt_tokens: 5, completion_tokens: 1 },
        });
      }
      return completionResponse({
        content: "answer",
        reasoningContent: "after search",
        finishReason: "stop",
        usage: { prompt_tokens: 5, completion_tokens: 1 },
      });
    };
    const jsonRes = await executeMessages(
      {
        model: "gpt-server-tools",
        max_tokens: 80,
        messages: [{ role: "user", content: "think json" }],
        tools: [WEB_SEARCH_TOOL],
      },
      { path: "/v1/messages" },
    );
    const jsonBody = (await jsonRes.json()) as any;
    expect(jsonBody.content[0]).toMatchObject({
      type: "thinking",
      thinking: "after search",
    });
    expect(jsonBody.content[1].type).toBe("server_tool_use");
    expect(jsonBody.content[2].type).toBe("web_search_tool_result");
    expect(jsonBody.content[3]).toMatchObject({ type: "text", text: "answer" });

    let streamTurn = 0;
    upstreamHandler = () => {
      if (streamTurn === 0) {
        streamTurn += 1;
        return sseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_think",
                      type: "function",
                      function: { name: "web_search", arguments: '{"query":"q"}' },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
          "data: [DONE]\n\n",
        ]);
      }
      return sseResponse([
        { choices: [{ delta: { reasoning_content: "late thought" } }] },
        { choices: [{ delta: { content: "answer" } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
        "data: [DONE]\n\n",
      ]);
    };
    const streamRes = await executeMessages(
      {
        model: "gpt-server-tools",
        max_tokens: 80,
        stream: true,
        messages: [{ role: "user", content: "think stream" }],
        tools: [WEB_SEARCH_TOOL],
      },
      { path: "/v1/messages" },
    );
    const events = await collectSse(streamRes);
    const starts = events.filter((event) => event.event === "content_block_start");
    expect(starts.map((event) => event.data.content_block.type)).toEqual([
      "server_tool_use",
      "web_search_tool_result",
      "text",
    ]);
  });

  test("server tool loops echo reasoning_content back to the upstream", async () => {
    let jsonTurn = 0;
    upstreamHandler = () => {
      if (jsonTurn === 0) {
        jsonTurn += 1;
        return completionResponse({
          reasoningContent: "search plan",
          toolCalls: [toolCall("call_r1", "web_search", { query: "q" })],
          finishReason: "tool_calls",
          usage: { prompt_tokens: 5, completion_tokens: 1 },
        });
      }
      return completionResponse({
        content: "json done",
        reasoningContent: "final thought",
        finishReason: "stop",
        usage: { prompt_tokens: 5, completion_tokens: 1 },
      });
    };
    const jsonRes = await executeMessages(
      {
        model: "gpt-server-tools",
        max_tokens: 80,
        messages: [{ role: "user", content: "reason json" }],
        tools: [WEB_SEARCH_TOOL],
      },
      { path: "/v1/messages" },
    );
    expect(jsonRes.status).toBe(200);
    expect(upstreamRequests).toHaveLength(2);
    const jsonAssistant = (upstreamRequests[1]!.messages as any[]).find(
      (message) => message.role === "assistant",
    );
    expect(jsonAssistant.reasoning_content).toBe("search plan");

    upstreamRequests = [];
    let streamTurn = 0;
    upstreamHandler = () => {
      if (streamTurn === 0) {
        streamTurn += 1;
        return sseResponse([
          { choices: [{ delta: { reasoning_content: "stream plan" } }] },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_r2",
                      type: "function",
                      function: { name: "web_search", arguments: '{"query":"q"}' },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
          "data: [DONE]\n\n",
        ]);
      }
      return sseResponse([
        { choices: [{ delta: { content: "stream done" } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
        "data: [DONE]\n\n",
      ]);
    };
    const streamRes = await executeMessages(
      {
        model: "gpt-server-tools",
        max_tokens: 80,
        stream: true,
        messages: [{ role: "user", content: "reason stream" }],
        tools: [WEB_SEARCH_TOOL],
      },
      { path: "/v1/messages" },
    );
    expect(streamRes.status).toBe(200);
    await collectSse(streamRes);
    expect(upstreamRequests).toHaveLength(2);
    const streamAssistant = (upstreamRequests[1]!.messages as any[]).find(
      (message) => message.role === "assistant",
    );
    expect(streamAssistant.reasoning_content).toBe("stream plan");
  });
});

describe("web search settings storage", () => {
  afterAll(() => {
    // Restore/clear the stored web-search settings so other tests see env defaults.
    store.setSetting("web_search_config", {});
    resetWebSearchCache();
  });

  test("settings config overrides env and takes precedence in provider resolution", async () => {
    saveWebSearchConfig({
      provider: "custom",
      endpoint: `http://127.0.0.1:${searchServer.port}/search`,
      apiKey: "settings-search-key",
      maxUses: 3,
      cacheTtlMs: 0,
    });
    // Env points elsewhere; settings must win.
    process.env.WEB_SEARCH_PROVIDER = "none";
    process.env.WEB_SEARCH_ENDPOINT = "http://127.0.0.1:1/other";

    const cfg = getWebSearchConfig();
    expect(cfg.provider).toBe("custom");
    expect(cfg.endpoint).toBe(`http://127.0.0.1:${searchServer.port}/search`);
    expect(cfg.maxUses).toBe(3);
    expect(cfg.hasApiKey).toBe(true);
    expect(resolveWebSearchProvider()).toBe("custom");

    searchRequests = [];
    const outcome = await executeWebSearch("settings path query", {
      name: "web_search",
      type: "web_search_20250305",
      maxUses: 5,
    });
    expect(outcome.error).toBeUndefined();
    expect(outcome.results.length).toBeGreaterThan(0);
    expect(searchRequests).toHaveLength(1);
    expect(searchRequests[0]!.authorization).toBe("Bearer settings-search-key");

    // max_uses falls back to the stored maxUses when the tool omits it.
    const tools = extractWebSearchTools({
      tools: [{ type: "web_search_20250305", name: "web_search" }],
    });
    expect(tools[0]!.maxUses).toBe(3);
  });
});
