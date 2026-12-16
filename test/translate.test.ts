import { describe, expect, test } from "bun:test";
import {
  anthropicToOpenAI,
  mapStopReason,
  openAIToAnthropic,
} from "../src/translate";

describe("anthropicToOpenAI", () => {
  test("maps system array, tool_use, tool_result is_error, and parallel flag", () => {
    const out = anthropicToOpenAI({
      model: "claude-sonnet-mock",
      system: [
        { type: "text", text: "sysA" },
        { type: "text", text: "sysB" },
      ],
      messages: [
        {
          role: "assistant",
          content: [
            { type: "text", text: "calling" },
            { type: "tool_use", id: "t1", name: "get", input: { a: 1 } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: "boom", is_error: true },
            { type: "text", text: "continue" },
          ],
        },
      ],
      tools: [{ name: "get", input_schema: { type: "object" } }],
      tool_choice: { type: "tool", name: "get", disable_parallel_tool_use: true },
    });

    expect(out.messages[0]).toEqual({ role: "system", content: "sysA\nsysB" });
    const assistant = out.messages[1];
    expect(assistant.tool_calls[0].function.name).toBe("get");
    expect(assistant.tool_calls[0].function.arguments).toBe('{"a":1}');
    const toolMessage = out.messages.find((m: any) => m.role === "tool");
    expect(toolMessage.content).toBe("Error: boom");
    expect(toolMessage.tool_call_id).toBe("t1");
    expect(out.parallel_tool_calls).toBe(false);
    expect(out.tool_choice).toEqual({ type: "function", function: { name: "get" } });
  });

  test("converts web_search server tools, keeps client tools, and strips other server-side tools", () => {
    const out = anthropicToOpenAI({
      model: "glm-4.6",
      messages: [{ role: "user", content: "search" }],
      tools: [
        { type: "web_search_20250305", name: "web_search", max_uses: 5 },
        { type: "bash_20250124", name: "bash" },
        { name: "get", input_schema: { type: "object" } },
      ],
      tool_choice: { type: "auto", disable_parallel_tool_use: true },
    });
    expect(out.tools).toHaveLength(2);
    expect(out.tools.map((tool: any) => tool.function.name)).toEqual([
      "get",
      "web_search",
    ]);
    expect(out.parallel_tool_calls).toBe(false);
  });

  test("translates text documents to text and PDFs to file parts", () => {
    const textDoc = anthropicToOpenAI({
      model: "x",
      messages: [
        {
          role: "user",
          content: [
            { type: "document", title: "Notes", source: { type: "text", data: "hello doc" } },
          ],
        },
      ],
    });
    expect(String(textDoc.messages[0].content)).toContain("hello doc");

    const pdf = anthropicToOpenAI({
      model: "x",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "document",
              source: {
                type: "base64",
                media_type: "application/pdf",
                data: "QUJD",
              },
            },
          ],
        },
      ],
    });
    const part = pdf.messages[0].content[0];
    expect(part.type).toBe("file");
    expect(part.file.file_data).toBe("data:application/pdf;base64,QUJD");
    expect(part.file.filename).toBe("document.pdf");
  });

  test("avoids client/server tool-name collisions without duplicating functions", () => {
    const out = anthropicToOpenAI(
      {
        model: "x",
        messages: [{ role: "user", content: "hi" }],
        tools: [
          { name: "web_search", input_schema: { type: "object" } },
          { type: "web_search_20250305", name: "web_search" },
        ],
        tool_choice: { type: "tool", name: "web_search" },
      },
      { serverTools: true },
    );
    expect(out.tools.map((tool: any) => tool.function.name)).toEqual([
      "web_search",
      "__relay_web_search",
    ]);
    // A client tool with the same name wins tool_choice resolution.
    expect(out.tool_choice).toEqual({
      type: "function",
      function: { name: "web_search" },
    });
  });

  test("replays server tool blocks in assistant history as readable text", () => {
    const out = anthropicToOpenAI(
      {
        model: "x",
        messages: [
          { role: "user", content: "search something" },
          {
            role: "assistant",
            content: [
              { type: "text", text: "Let me look that up." },
              {
                type: "server_tool_use",
                id: "srvtoolu_1",
                name: "web_search",
                input: { query: "bun" },
              },
              {
                type: "web_search_tool_result",
                tool_use_id: "srvtoolu_1",
                content: [
                  {
                    type: "web_search_result",
                    title: "Bun",
                    url: "https://bun.sh",
                  },
                ],
              },
            ],
          },
          { role: "user", content: "thanks, summarize" },
        ],
      },
      { serverTools: true },
    );
    const assistant = out.messages.find((message: any) => message.role === "assistant");
    expect(assistant).toBeDefined();
    expect(assistant.tool_calls).toBeUndefined();
    expect(String(assistant.content)).toContain("Let me look that up.");
    expect(String(assistant.content)).toContain("Web search results:");
    expect(String(assistant.content)).toContain("Bun");
    expect(String(assistant.content)).toContain("https://bun.sh");
    expect(out.messages[out.messages.length - 1]).toEqual({
      role: "user",
      content: "thanks, summarize",
    });

    const errorOut = anthropicToOpenAI({
      model: "x",
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "web_search_tool_result",
              tool_use_id: "srvtoolu_2",
              content: {
                type: "web_search_tool_result_error",
                error_code: "unavailable",
              },
            },
          ],
        },
        { role: "user", content: "continue" },
      ],
    });
    expect(errorOut.messages[0]).toEqual({
      role: "assistant",
      content: "Web search error: unavailable",
    });
  });

  test("only sends reasoning_effort for known reasoning families", () => {
    const on = anthropicToOpenAI({
      model: "deepseek-r1",
      thinking: { type: "enabled", budget_tokens: 4096 },
      messages: [],
    });
    expect(on.reasoning_effort).toBe("medium");

    const off = anthropicToOpenAI({
      model: "glm-4.6",
      thinking: { type: "enabled", budget_tokens: 4096 },
      messages: [],
    });
    expect(off.reasoning_effort).toBeUndefined();

    const beam = anthropicToOpenAI({
      model: "Beam-1.0-501B-A23B",
      thinking: { type: "adaptive" },
      messages: [],
    });
    expect(beam.reasoning_effort).toBe("high");

    const aliased = anthropicToOpenAI(
      {
        model: "claude-opus--deadbeef",
        thinking: { type: "adaptive" },
        messages: [],
      },
      { upstreamModel: "reflection/beam-contributor" },
    );
    expect(aliased.reasoning_effort).toBe("high");
  });

  test("replays assistant thinking blocks as reasoning_content on prior turns", () => {
    const out = anthropicToOpenAI({
      model: "Beam-1.0-501B-A23B",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "first thought", signature: "sig-1" },
            { type: "thinking", thinking: "second thought", signature: "sig-2" },
            { type: "text", text: "answer" },
            {
              type: "tool_use",
              id: "t1",
              name: "get",
              input: { a: 1 },
            },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }],
        },
      ],
    });
    const assistant = out.messages[1];
    expect(assistant).toMatchObject({
      role: "assistant",
      content: "answer",
      reasoning_content: "first thought\n\nsecond thought",
    });
    expect(assistant.tool_calls[0].function.name).toBe("get");

    const reasoningOnly = anthropicToOpenAI({
      model: "Beam-1.0-501B-A23B",
      messages: [
        {
          role: "assistant",
          content: [{ type: "thinking", thinking: "only thought", signature: "s" }],
        },
      ],
    });
    expect(reasoningOnly.messages[0]).toEqual({
      role: "assistant",
      content: "",
      reasoning_content: "only thought",
    });
  });
});

describe("openAIToAnthropic", () => {
  test("surfaces reasoning_content as a thinking block", () => {
    const out = openAIToAnthropic(
      {
        choices: [
          {
            finish_reason: "stop",
            message: { content: "hi", reasoning_content: "let me think" },
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 2 },
      },
      "m",
    );
    expect(out.content[0]).toEqual({
      type: "thinking",
      thinking: "let me think",
      signature: "",
    });
    expect(out.content[1]).toEqual({ type: "text", text: "hi" });
    expect(out.usage).toEqual({ input_tokens: 1, output_tokens: 2 });
  });
});

describe("encrypted reasoning and summaries", () => {
  const encrypted =
    "rt1.prd1.F/7Ox6U2SHposu8V5bvhAyVQbFvBkRW5RhT+SWqDt6yxllxQbZoQ3BHMfgYOMpDiAvkX7f3JJWq/YZsNuNBa/C7u+IxBQEHmGoYAcK8983tWq2KfmzpY+9ku/8bQSI/2hwb/c+LtZvm+wdE=";

  test("hides encrypted reasoning blobs from thinking blocks", () => {
    const out = openAIToAnthropic(
      {
        choices: [
          {
            finish_reason: "stop",
            message: { content: "hi", reasoning: encrypted },
          },
        ],
      },
      "m",
    );
    expect(out.content).toEqual([{ type: "text", text: "hi" }]);
  });

  test("prefers visible reasoning_details summaries over encrypted payloads", () => {
    const summaryOut = openAIToAnthropic(
      {
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: "hi",
              reasoning: encrypted,
              reasoning_details: [
                { type: "reasoning.encrypted", data: encrypted },
                { type: "reasoning.summary", summary: "Short summary" },
              ],
            },
          },
        ],
      },
      "m",
    );
    expect(summaryOut.content[0]).toEqual({
      type: "thinking",
      thinking: "Short summary",
      signature: "",
    });
    expect(summaryOut.content[1]).toEqual({ type: "text", text: "hi" });

    const textOut = openAIToAnthropic(
      {
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: "hi",
              reasoning_details: [
                { type: "reasoning.encrypted", data: encrypted },
                { type: "reasoning.text", text: "Visible thought" },
              ],
            },
          },
        ],
      },
      "m",
    );
    expect(textOut.content[0]).toEqual({
      type: "thinking",
      thinking: "Visible thought",
      signature: "",
    });

    const plain = openAIToAnthropic(
      {
        choices: [
          {
            finish_reason: "stop",
            message: { content: "hi", reasoning: "Plain reasoning" },
          },
        ],
      },
      "m",
    );
    expect(plain.content[0]).toEqual({
      type: "thinking",
      thinking: "Plain reasoning",
      signature: "",
    });
  });
});

describe("mapStopReason", () => {
  test("maps finish reasons", () => {
    expect(mapStopReason("stop")).toBe("end_turn");
    expect(mapStopReason("length")).toBe("max_tokens");
    expect(mapStopReason("tool_calls")).toBe("tool_use");
    expect(mapStopReason("content_filter")).toBe("refusal");
    expect(mapStopReason("stop", true)).toBe("tool_use");
  });
});
