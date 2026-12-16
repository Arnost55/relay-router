import { describe, expect, test } from "bun:test";
import {
  anthropicSseToOpenAIChunks,
  anthropicToOpenAIChat,
  createOpenAIStreamState,
  openaiToAnthropicRequest,
} from "../src/openai-translate";

describe("openaiToAnthropicRequest", () => {
  test("joins system and developer messages into a single system string", () => {
    const out = openaiToAnthropicRequest({
      model: "gpt-4o",
      messages: [
        { role: "system", content: "you are terse" },
        { role: "developer", content: [{ type: "text", text: "be careful" }] },
        { role: "user", content: "hi" },
      ],
    });

    expect(out.model).toBe("gpt-4o");
    expect(out.system).toBe("you are terse\nbe careful");
    expect(out.messages).toEqual([{ role: "user", content: [{ type: "text", text: "hi" }] }]);
  });

  test("maps tool_calls to tool_use and tool role to tool_result", () => {
    const out = openaiToAnthropicRequest({
      model: "gpt-4o",
      messages: [
        {
          role: "assistant",
          content: "calling",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "get_weather", arguments: '{"city":"Paris"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: '{"temp":21}' },
        { role: "assistant", content: "it is 21C" },
      ],
    });

    expect(out.messages[0]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "calling" },
        { type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Paris" } },
      ],
    });
    expect(out.messages[1]).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "call_1", content: '{"temp":21}' }],
    });
    expect(out.messages[2]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "it is 21C" }],
    });
  });

  test("tolerates malformed tool arguments without throwing", () => {
    const out = openaiToAnthropicRequest({
      model: "m",
      messages: [
        {
          role: "assistant",
          tool_calls: [{ id: "c1", function: { name: "nope", arguments: "{not json" } }],
        },
      ],
    });
    expect(out.messages[0].content[0]).toEqual({
      type: "tool_use",
      id: "c1",
      name: "nope",
      input: {},
    });
  });

  test("maps tools and every tool_choice shape", () => {
    const tools = [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "look up weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      },
    ];

    const auto = openaiToAnthropicRequest({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools,
      tool_choice: "auto",
    });
    expect(auto.tools).toEqual([
      {
        name: "get_weather",
        description: "look up weather",
        input_schema: { type: "object", properties: { city: { type: "string" } } },
      },
    ]);
    expect(auto.tool_choice).toEqual({ type: "auto" });

    const required = openaiToAnthropicRequest({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools,
      tool_choice: "required",
    });
    expect(required.tool_choice).toEqual({ type: "any" });

    const none = openaiToAnthropicRequest({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools,
      tool_choice: "none",
    });
    expect(none.tool_choice).toEqual({ type: "none" });

    const forced = openaiToAnthropicRequest({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools,
      tool_choice: { type: "function", function: { name: "get_weather" } },
    });
    expect(forced.tool_choice).toEqual({ type: "tool", name: "get_weather" });
  });

  test("converts data: image parts to base64 image blocks", () => {
    const out = openaiToAnthropicRequest({
      model: "m",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "what is this?" },
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,QUJD" },
            },
          ],
        },
      ],
    });
    expect(out.messages[0].content).toEqual([
      { type: "text", text: "what is this?" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
    ]);
  });

  test("passes sampling params, stop sequences, and stream through", () => {
    const out = openaiToAnthropicRequest({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 64,
      temperature: 0.2,
      top_p: 0.9,
      stop: ["END"],
      stream: true,
      presence_penalty: 0.5,
      logprobs: true,
    });

    expect(out.max_tokens).toBe(64);
    expect(out.temperature).toBe(0.2);
    expect(out.top_p).toBe(0.9);
    expect(out.stop_sequences).toEqual(["END"]);
    expect(out.stream).toBe(true);
    expect(out.presence_penalty).toBeUndefined();
    expect(out.logprobs).toBeUndefined();
  });

  test("accepts a single string stop value", () => {
    const out = openaiToAnthropicRequest({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      stop: "STOP",
    });
    expect(out.stop_sequences).toEqual(["STOP"]);
  });

  test("maps assistant reasoning_content to a thinking block", () => {
    const out = openaiToAnthropicRequest({
      model: "m",
      messages: [
        { role: "user", content: "2+2?" },
        {
          role: "assistant",
          content: "4",
          reasoning_content: "two plus two is four",
        },
        { role: "user", content: "times 3?" },
      ],
    });
    expect(out.messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "two plus two is four", signature: "" },
        { type: "text", text: "4" },
      ],
    });

    const legacyField = openaiToAnthropicRequest({
      model: "m",
      messages: [{ role: "assistant", content: "ok", reasoning: "legacy thought" }],
    });
    expect(legacyField.messages[0]).toEqual({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "legacy thought", signature: "" },
        { type: "text", text: "ok" },
      ],
    });

    const encrypted =
      "rt1.prd1.F/7Ox6U2SHposu8V5bvhAyVQbFvBkRW5RhT+SWqDt6yxllxQbZoQ3BHMfgYOMpDiAvkX7f3JJWq/YZsNuNBa/C7u+IxBQEHmGoYAcK8983tWq2KfmzpY+9ku/8bQSI/2hwb/c+LtZvm+wdE=";
    const hidden = openaiToAnthropicRequest({
      model: "m",
      messages: [
        { role: "assistant", content: "ok", reasoning: encrypted },
      ],
    });
    expect(hidden.messages[0]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
    });

    const summarized = openaiToAnthropicRequest({
      model: "m",
      messages: [
        {
          role: "assistant",
          content: "ok",
          reasoning: encrypted,
          reasoning_details: [
            { type: "reasoning.encrypted", data: encrypted },
            { type: "reasoning.summary", summary: "Visible summary" },
          ],
        },
      ],
    });
    expect(summarized.messages[0]).toEqual({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Visible summary", signature: "" },
        { type: "text", text: "ok" },
      ],
    });
  });
});

describe("anthropicToOpenAIChat", () => {
  test("maps text blocks, usage, and finish_reason", () => {
    const out = anthropicToOpenAIChat(
      {
        id: "msg_1",
        content: [{ type: "text", text: "hello" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 7, output_tokens: 3 },
      },
      "gpt-4o",
    );

    expect(out.id).toBe("msg_1");
    expect(out.object).toBe("chat.completion");
    expect(typeof out.created).toBe("number");
    expect(out.model).toBe("gpt-4o");
    expect(out.choices).toEqual([
      {
        index: 0,
        message: { role: "assistant", content: "hello" },
        finish_reason: "stop",
      },
    ]);
    expect(out.usage).toEqual({ prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });
  });

  test("maps tool_use blocks to tool_calls with JSON string arguments", () => {
    const out = anthropicToOpenAIChat(
      {
        id: "msg_2",
        content: [
          { type: "text", text: "checking" },
          { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Paris" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 1, output_tokens: 2 },
      },
      "m",
    );

    const message = out.choices[0].message;
    expect(message.content).toBe("checking");
    expect(message.tool_calls).toEqual([
      {
        id: "toolu_1",
        type: "function",
        function: { name: "get_weather", arguments: '{"city":"Paris"}' },
      },
    ]);
    expect(out.choices[0].finish_reason).toBe("tool_calls");
  });

  test("maps remaining finish reasons", () => {
    expect(
      anthropicToOpenAIChat({ content: [], stop_reason: "max_tokens" }, "m").choices[0]
        .finish_reason,
    ).toBe("length");
    expect(
      anthropicToOpenAIChat({ content: [], stop_reason: "refusal" }, "m").choices[0]
        .finish_reason,
    ).toBe("content_filter");
    expect(
      anthropicToOpenAIChat({ content: [], stop_reason: "tool_use" }, "m").choices[0]
        .finish_reason,
    ).toBe("tool_calls");
  });

  test("tolerates an empty message", () => {
    const out = anthropicToOpenAIChat({}, "m");
    expect(out.choices[0].message).toEqual({ role: "assistant", content: "" });
    expect(out.usage).toEqual({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
  });

  test("maps thinking blocks to reasoning_content", () => {
    const out = anthropicToOpenAIChat(
      {
        id: "msg_3",
        content: [
          { type: "thinking", thinking: "step one", signature: "s" },
          { type: "thinking", thinking: "step two", signature: "s" },
          { type: "text", text: "answer" },
        ],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 2 },
      },
      "m",
    );
    expect(out.choices[0].message).toEqual({
      role: "assistant",
      content: "answer",
      reasoning_content: "step one\n\nstep two",
    });
  });
});

describe("anthropicSseToOpenAIChunks", () => {
  const parse = (frame: string) => JSON.parse(frame.replace(/^data: /, "").trim());

  test("emits a role delta, text deltas, and a finish chunk", () => {
    const state = createOpenAIStreamState("m");

    const start = anthropicSseToOpenAIChunks(
      "message_start",
      {
        type: "message_start",
        message: { id: "msg_1", usage: { input_tokens: 5, output_tokens: 0 } },
      },
      state,
    );
    expect(start).toHaveLength(1);
    expect(parse(start[0]!)).toMatchObject({
      id: "msg_1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    });

    expect(
      anthropicSseToOpenAIChunks(
        "content_block_start",
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        state,
      ),
    ).toEqual([]);

    const delta = anthropicSseToOpenAIChunks(
      "content_block_delta",
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
      state,
    );
    expect(parse(delta[0]!).choices[0].delta).toEqual({ content: "hi" });

    const finish = anthropicSseToOpenAIChunks(
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 2 },
      },
      state,
    );
    const chunk = parse(finish[0]!);
    expect(chunk.choices[0].finish_reason).toBe("stop");
    expect(chunk.usage).toEqual({ prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });
  });

  test("streams thinking_delta as reasoning_content deltas", () => {
    const state = createOpenAIStreamState("m");
    anthropicSseToOpenAIChunks(
      "message_start",
      { type: "message_start", message: { id: "msg_t", usage: { input_tokens: 1 } } },
      state,
    );
    const start = anthropicSseToOpenAIChunks(
      "content_block_start",
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      },
      state,
    );
    expect(start).toEqual([]);
    const thought = anthropicSseToOpenAIChunks(
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "let me think" },
      },
      state,
    );
    expect(parse(thought[0]!).choices[0].delta).toEqual({
      reasoning_content: "let me think",
    });
    const sig = anthropicSseToOpenAIChunks(
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "sig" },
      },
      state,
    );
    expect(sig).toEqual([]);
  });

  test("streams tool_use as tool_calls deltas", () => {
    const state = createOpenAIStreamState("m");
    anthropicSseToOpenAIChunks(
      "message_start",
      { type: "message_start", message: { id: "msg_2", usage: { input_tokens: 1 } } },
      state,
    );

    const open = anthropicSseToOpenAIChunks(
      "content_block_start",
      {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "toolu_1", name: "get_weather", input: {} },
      },
      state,
    );
    expect(parse(open[0]!).choices[0].delta.tool_calls[0]).toMatchObject({
      index: 0,
      id: "toolu_1",
      type: "function",
      function: { name: "get_weather", arguments: "" },
    });

    const args = anthropicSseToOpenAIChunks(
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"city":' },
      },
      state,
    );
    expect(parse(args[0]!).choices[0].delta.tool_calls[0]).toEqual({
      index: 0,
      function: { arguments: '{"city":' },
    });

    expect(
      anthropicSseToOpenAIChunks(
        "content_block_stop",
        { type: "content_block_stop", index: 1 },
        state,
      ),
    ).toEqual([]);

    const finish = anthropicSseToOpenAIChunks(
      "message_delta",
      { type: "message_delta", delta: { stop_reason: "tool_use" } },
      state,
    );
    expect(parse(finish[0]!).choices[0].finish_reason).toBe("tool_calls");
  });

  test("surfaces error events as an OpenAI error frame", () => {
    const state = createOpenAIStreamState("m");
    const frames = anthropicSseToOpenAIChunks(
      "error",
      { type: "error", error: { type: "overloaded_error", message: "busy" } },
      state,
    );
    expect(frames).toHaveLength(1);
    expect(parse(frames[0]!)).toEqual({
      error: { message: "busy", type: "overloaded_error", code: "overloaded_error" },
    });
    expect(state.done).toBe(true);
  });
});
