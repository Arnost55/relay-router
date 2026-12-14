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

  test("keeps client tools and strips server-side tools before OpenAI translation", () => {
    const out = anthropicToOpenAI({
      model: "glm-4.6",
      messages: [{ role: "user", content: "search" }],
      tools: [
        { type: "web_search_20250305", name: "web_search", max_uses: 5 },
        { name: "get", input_schema: { type: "object" } },
      ],
      tool_choice: { type: "auto", disable_parallel_tool_use: true },
    });
    expect(out.tools).toHaveLength(1);
    expect(out.tools[0].function.name).toBe("get");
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

describe("mapStopReason", () => {
  test("maps finish reasons", () => {
    expect(mapStopReason("stop")).toBe("end_turn");
    expect(mapStopReason("length")).toBe("max_tokens");
    expect(mapStopReason("tool_calls")).toBe("tool_use");
    expect(mapStopReason("content_filter")).toBe("refusal");
    expect(mapStopReason("stop", true)).toBe("tool_use");
  });
});
