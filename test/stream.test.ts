import { describe, expect, test } from "bun:test";
import { transformOpenAIStream, type Usage } from "../src/stream";

function streamFrom(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

interface SseEvent {
  event: string;
  data: any;
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<SseEvent[]> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();

  const events: SseEvent[] = [];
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

function frame(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
}

describe("transformOpenAIStream", () => {
  test("text stream produces valid Anthropic event order and usage", async () => {
    const usage: Usage = { input: 7, output: 0 };
    const stream = transformOpenAIStream(
      streamFrom([
        frame({ choices: [{ delta: { role: "assistant" } }] }),
        frame({ choices: [{ delta: { content: "Hello" } }] }),
        frame({ choices: [{ delta: { content: " world" } }] }),
        frame({
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }),
        "data: [DONE]\n\n",
      ]),
      "glm-4.6",
      usage,
    );

    const events = await collect(stream);
    const names = events.map((e) => e.event);
    expect(names[0]).toBe("message_start");
    expect(events[0].data.message.usage.input_tokens).toBe(7);
    expect(
      events
        .filter((e) => e.event === "content_block_delta")
        .map((e) => e.data.delta.text)
        .join(""),
    ).toBe("Hello world");
    expect(names).toContain("content_block_start");
    expect(names).toContain("content_block_stop");
    expect(names[names.length - 1]).toBe("message_stop");
    const delta = events.find((e) => e.event === "message_delta");
    expect(delta?.data.delta.stop_reason).toBe("end_turn");
    expect(delta?.data.usage.output_tokens).toBe(2);
    expect(usage.output).toBe(2);
  });

  test("reasoning deltas become a thinking block before text", async () => {
    const stream = transformOpenAIStream(
      streamFrom([
        frame({ choices: [{ delta: { reasoning_content: "Let me " } }] }),
        frame({ choices: [{ delta: { reasoning_content: "think." } }] }),
        frame({ choices: [{ delta: { content: "Answer" } }] }),
        frame({ choices: [{ delta: {}, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
      ]),
      "deepseek-r1",
      { input: 0, output: 0 },
    );

    const events = await collect(stream);
    const start = events.find(
      (e) => e.event === "content_block_start" && e.data.content_block.type === "thinking",
    );
    expect(start?.data.index).toBe(0);
    const thinking = events
      .filter(
        (e) =>
          e.event === "content_block_delta" && e.data.delta.type === "thinking_delta",
      )
      .map((e) => e.data.delta.thinking)
      .join("");
    expect(thinking).toBe("Let me think.");

    const textStart = events.find(
      (e) => e.event === "content_block_start" && e.data.content_block.type === "text",
    );
    expect(textStart?.data.index).toBe(1);

    // thinking block must be closed before the text block starts
    const thinkingStop = events.findIndex(
      (e) => e.event === "content_block_stop" && e.data.index === 0,
    );
    const textStartIdx = events.findIndex(
      (e) => e.event === "content_block_start" && e.data.index === 1,
    );
    expect(thinkingStop).toBeGreaterThan(-1);
    expect(thinkingStop).toBeLessThan(textStartIdx);
  });

  test("encrypted reasoning deltas are suppressed while summaries stream", async () => {
    const encrypted =
      "rt1.prd1.F/7Ox6U2SHposu8V5bvhAyVQbFvBkRW5RhT+SWqDt6yxllxQbZoQ3BHMfgYOMpDiAvkX7f3JJWq/YZsNuNBa/C7u+IxBQEHmGoYAcK8983tWq2KfmzpY+9ku/8bQSI/2hwb/c+LtZvm+wdE=";
    const hidden = transformOpenAIStream(
      streamFrom([
        frame({ choices: [{ delta: { reasoning: encrypted } }] }),
        frame({ choices: [{ delta: { content: "Answer" } }] }),
        frame({ choices: [{ delta: {}, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
      ]),
      "m",
      { input: 0, output: 0 },
    );
    const hiddenEvents = await collect(hidden);
    expect(
      hiddenEvents.some(
        (e) =>
          e.event === "content_block_start" &&
          e.data.content_block.type === "thinking",
      ),
    ).toBe(false);
    expect(
      hiddenEvents
        .filter((e) => e.event === "content_block_delta" && e.data.delta.type === "text_delta")
        .map((e) => e.data.delta.text)
        .join(""),
    ).toBe("Answer");

    const summarized = transformOpenAIStream(
      streamFrom([
        frame({
          choices: [
            {
              delta: {
                reasoning: encrypted,
                reasoning_details: [
                  { type: "reasoning.encrypted", data: encrypted },
                  { type: "reasoning.summary", summary: "Summary" },
                ],
              },
            },
          ],
        }),
        frame({ choices: [{ delta: { content: "Answer" } }] }),
        frame({ choices: [{ delta: {}, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
      ]),
      "m",
      { input: 0, output: 0 },
    );
    const summarizedEvents = await collect(summarized);
    expect(
      summarizedEvents
        .filter(
          (e) =>
            e.event === "content_block_delta" &&
            e.data.delta.type === "thinking_delta",
        )
        .map((e) => e.data.delta.thinking)
        .join(""),
    ).toBe("Summary");
  });

  test("tool calls with a split name stream valid tool_use blocks", async () => {
    const stream = transformOpenAIStream(
      streamFrom([
        frame({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: "call_1", function: { name: "get_", arguments: "" } },
                ],
              },
            },
          ],
        }),
        frame({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, function: { name: "weather", arguments: '{"city":' } },
                ],
              },
            },
          ],
        }),
        frame({
          choices: [
            { delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] } },
          ],
        }),
        frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
        "data: [DONE]\n\n",
      ]),
      "glm-4.6",
      { input: 0, output: 0 },
    );

    const events = await collect(stream);
    const start = events.find(
      (e) => e.event === "content_block_start" && e.data.content_block.type === "tool_use",
    );
    expect(start?.data.content_block.name).toBe("get_weather");
    expect(start?.data.content_block.id).toBe("call_1");
    const args = events
      .filter(
        (e) =>
          e.event === "content_block_delta" && e.data.delta.type === "input_json_delta",
      )
      .map((e) => e.data.delta.partial_json)
      .join("");
    expect(args).toBe('{"city":"Paris"}');
    const delta = events.find((e) => e.event === "message_delta");
    expect(delta?.data.delta.stop_reason).toBe("tool_use");
  });

  test("mid-stream errors terminate with error and no message_stop", async () => {
    const encoder = new TextEncoder();
    let step = 0;
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (step === 0) {
          controller.enqueue(
            encoder.encode(frame({ choices: [{ delta: { content: "partial" } }] })),
          );
          step++;
        } else {
          controller.error(new Error("upstream exploded"));
        }
      },
    });

    const events = await collect(
      transformOpenAIStream(upstream, "glm-4.6", { input: 1, output: 0 }),
    );
    const names = events.map((e) => e.event);
    expect(names).toContain("error");
    expect(names).not.toContain("message_stop");
    expect(names).not.toContain("message_delta");
  });
});
