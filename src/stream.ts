import { mapStopReason } from "./translate";

export interface Usage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheCreation?: number;
  serverToolUse?: {
    web_search_requests: number;
    web_fetch_requests: number;
  };
}

/** Mutable flag shared with the logging wrapper to avoid re-decoding chunks. */
export interface StreamOutcome {
  errored: boolean;
}

const encoder = new TextEncoder();

function sseFrame(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

interface ToolBuffer {
  blockIndex: number | null;
  id: string | null;
  name: string;
  started: boolean;
  pendingArgs: string[];
  pendingBytes: number;
}

/**
 * Transform an OpenAI Chat Completions SSE stream into Anthropic Messages SSE
 * events. Handles text deltas, reasoning (`thinking_delta`), and tool-call
 * argument streaming (`input_json_delta`, including names split across chunks).
 */
export function transformOpenAIStream(
  upstream: ReadableStream<Uint8Array>,
  modelSlug: string,
  usage: Usage,
  outcome?: StreamOutcome,
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  const decoder = new TextDecoder();
  const messageId = `msg_${crypto.randomUUID().replace(/-/g, "")}`;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let buffer = "";
      let started = false;
      let nextIndex = 0;
      let finishReason: string | null = null;
      let sawDone = false;
      let errored = false;

      let textIndex = -1;
      let textOpen = false;
      let thinkingIndex = -1;
      let thinkingOpen = false;
      let toolCount = 0;

      const toolBuffers = new Map<number, ToolBuffer>();
      let anonOrder = -1;
      let lastAnonTool: { order: number; id: string | null } | null = null;

      const emit = (event: string, data: unknown) => {
        try {
          controller.enqueue(sseFrame(event, data));
        } catch {
          /* stream was cancelled */
        }
      };

      const ensureStart = () => {
        if (started) return;
        started = true;
        emit("message_start", {
          type: "message_start",
          message: {
            id: messageId,
            type: "message",
            role: "assistant",
            model: modelSlug,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: usage.input, output_tokens: 0 },
          },
        });
      };

      const closeThinking = () => {
        if (!thinkingOpen) return;
        emit("content_block_stop", {
          type: "content_block_stop",
          index: thinkingIndex,
        });
        thinkingOpen = false;
      };

      const closeText = () => {
        if (!textOpen) return;
        emit("content_block_stop", {
          type: "content_block_stop",
          index: textIndex,
        });
        textOpen = false;
      };

      const openText = () => {
        if (textOpen) return;
        closeThinking();
        textIndex = nextIndex++;
        emit("content_block_start", {
          type: "content_block_start",
          index: textIndex,
          content_block: { type: "text", text: "" },
        });
        textOpen = true;
      };

      const openThinking = () => {
        if (thinkingOpen) return;
        // Only surface reasoning before visible output; late reasoning is
        // dropped to keep content-block ordering sequential.
        if (textOpen || toolCount > 0) return;
        thinkingIndex = nextIndex++;
        emit("content_block_start", {
          type: "content_block_start",
          index: thinkingIndex,
          content_block: { type: "thinking", thinking: "" },
        });
        thinkingOpen = true;
      };

      const startTool = (buf: ToolBuffer) => {
        if (buf.started) return;
        closeThinking();
        closeText();
        const index = nextIndex++;
        buf.blockIndex = index;
        buf.started = true;
        toolCount += 1;
        emit("content_block_start", {
          type: "content_block_start",
          index,
          content_block: {
            type: "tool_use",
            id: buf.id || `toolu_${crypto.randomUUID().replace(/-/g, "")}`,
            name: buf.name || "tool",
            input: {},
          },
        });
        for (const part of buf.pendingArgs) {
          emit("content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: part },
          });
        }
        buf.pendingArgs = [];
        buf.pendingBytes = 0;
      };

      const resolveToolOrder = (call: any, id: string | null): number => {
        if (typeof call?.index === "number") return call.index;
        if (id) {
          if (lastAnonTool && lastAnonTool.id === id) return lastAnonTool.order;
          anonOrder -= 1;
          lastAnonTool = { order: anonOrder, id };
          return anonOrder;
        }
        if (lastAnonTool) return lastAnonTool.order;
        anonOrder -= 1;
        lastAnonTool = { order: anonOrder, id: null };
        return anonOrder;
      };

      const handleToolCall = (call: any) => {
        const id = typeof call?.id === "string" && call.id ? call.id : null;
        const name =
          typeof call?.function?.name === "string" ? call.function.name : "";
        const args =
          typeof call?.function?.arguments === "string"
            ? call.function.arguments
            : "";
        if (!id && !name && !args) return;

        const order = resolveToolOrder(call, id);
        let buf = toolBuffers.get(order);
        if (!buf) {
          buf = {
            blockIndex: null,
            id: null,
            name: "",
            started: false,
            pendingArgs: [],
            pendingBytes: 0,
          };
          toolBuffers.set(order, buf);
        }

        if (id && !buf.id) buf.id = id;
        if (name) {
          if (!buf.name) buf.name = name;
          else if (buf.name !== name && !buf.name.endsWith(name)) buf.name += name;
        }

        if (args) {
          if (buf.started) {
            emit("content_block_delta", {
              type: "content_block_delta",
              index: buf.blockIndex!,
              delta: { type: "input_json_delta", partial_json: args },
            });
          } else {
            buf.pendingArgs.push(args);
            buf.pendingBytes += args.length;
          }
        }

        // Start once we have a name and an argument chunk, so a tool name split
        // across chunks is assembled first. Cap the buffer if a name never
        // arrives so a malicious/huge stream cannot grow unbounded.
        if (!buf.started && buf.name && buf.pendingArgs.length > 0) {
          startTool(buf);
        } else if (!buf.started && buf.pendingBytes >= 65536) {
          startTool(buf);
        }
      };

      const handleChunk = (chunk: any) => {
        if (!chunk || typeof chunk !== "object") return;

        if (chunk.usage) {
          if (typeof chunk.usage.prompt_tokens === "number") {
            usage.input = chunk.usage.prompt_tokens;
          }
          if (typeof chunk.usage.completion_tokens === "number") {
            usage.output = chunk.usage.completion_tokens;
          }
        }

        const choice = chunk.choices?.[0];
        if (!choice) return;
        const delta = choice.delta ?? {};

        ensureStart();

        const reasoning =
          typeof delta.reasoning_content === "string"
            ? delta.reasoning_content
            : typeof delta.reasoning === "string"
              ? delta.reasoning
              : "";
        if (reasoning) {
          openThinking();
          if (thinkingOpen) {
            emit("content_block_delta", {
              type: "content_block_delta",
              index: thinkingIndex,
              delta: { type: "thinking_delta", thinking: reasoning },
            });
          }
        }

        if (typeof delta.content === "string" && delta.content.length > 0) {
          openText();
          emit("content_block_delta", {
            type: "content_block_delta",
            index: textIndex,
            delta: { type: "text_delta", text: delta.content },
          });
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const call of delta.tool_calls) handleToolCall(call);
        }

        if (choice.finish_reason) finishReason = choice.finish_reason;
      };

      const processEvent = (raw: string) => {
        for (const line of raw.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const data = trimmed.slice(5).trim();
          if (data === "[DONE]") {
            sawDone = true;
            return;
          }
          try {
            handleChunk(JSON.parse(data));
          } catch {
            // Ignore malformed keep-alive / vendor noise.
          }
        }
      };

      const drain = () => {
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          processEvent(raw);
        }
      };

      try {
        while (!sawDone) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer = (buffer + decoder.decode(value, { stream: true })).replace(
            /\r\n/g,
            "\n",
          );
          drain();
        }
        buffer = (buffer + decoder.decode()).replace(/\r\n/g, "\n");
        if (buffer.trim()) processEvent(buffer);
      } catch (err) {
        errored = true;
        if (outcome) outcome.errored = true;
        emit("error", {
          type: "error",
          error: {
            type: "api_error",
            message: err instanceof Error ? err.message : String(err),
          },
        });
      } finally {
        try {
          if (!errored) {
            ensureStart();

            // Any tool call that never received a name still needs a block.
            for (const buf of toolBuffers.values()) {
              if (!buf.started && (buf.id || buf.name || buf.pendingArgs.length)) {
                startTool(buf);
              }
            }

            const openIndices: number[] = [];
            if (thinkingOpen) openIndices.push(thinkingIndex);
            if (textOpen) openIndices.push(textIndex);
            for (const buf of toolBuffers.values()) {
              if (buf.started && buf.blockIndex !== null) {
                openIndices.push(buf.blockIndex);
              }
            }
            openIndices.sort((a, b) => a - b);
            for (const index of openIndices) {
              emit("content_block_stop", { type: "content_block_stop", index });
            }

            emit("message_delta", {
              type: "message_delta",
              delta: {
                stop_reason: mapStopReason(finishReason, toolCount > 0),
                stop_sequence: null,
              },
              usage: { output_tokens: usage.output },
            });
            emit("message_stop", { type: "message_stop" });
          }
        } finally {
          try {
            reader.releaseLock();
          } catch {
            /* already released */
          }
          try {
            controller.close();
          } catch {
            /* already closed or cancelled */
          }
        }
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/**
 * Pass an Anthropic SSE stream through untouched while sniffing `usage` fields
 * so we can log token counts without buffering the whole response.
 */
export function passthroughAnthropicStream(
  upstream: ReadableStream<Uint8Array>,
  usage: Usage,
  outcome?: StreamOutcome,
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  const decoder = new TextDecoder();

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let buffer = "";

      const process = (raw: string) => {
        // Only message_start/message_delta carry usage; skip parsing deltas.
        if (!raw.includes('"usage"')) return;
        for (const line of raw.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          try {
            const obj = JSON.parse(trimmed.slice(5).trim());
            const u = obj?.message?.usage ?? obj?.usage;
            if (typeof u?.input_tokens === "number") usage.input = u.input_tokens;
            if (typeof u?.output_tokens === "number") usage.output = u.output_tokens;
            if (typeof u?.cache_read_input_tokens === "number") {
              usage.cacheRead = u.cache_read_input_tokens;
            }
            if (typeof u?.cache_creation_input_tokens === "number") {
              usage.cacheCreation = u.cache_creation_input_tokens;
            }
          } catch {
            /* ignore */
          }
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          try {
            controller.enqueue(value);
          } catch {
            /* stream was cancelled */
          }
          buffer = (buffer + decoder.decode(value, { stream: true })).replace(
            /\r\n/g,
            "\n",
          );
          let idx: number;
          while ((idx = buffer.indexOf("\n\n")) >= 0) {
            process(buffer.slice(0, idx));
            buffer = buffer.slice(idx + 2);
          }
        }
        buffer = (buffer + decoder.decode()).replace(/\r\n/g, "\n");
        if (buffer.trim()) process(buffer);
      } catch (err) {
        if (outcome) outcome.errored = true;
        try {
          controller.enqueue(
            sseFrame("error", {
              type: "error",
              error: {
                type: "api_error",
                message: err instanceof Error ? err.message : String(err),
              },
            }),
          );
        } catch {
          /* stream was cancelled */
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          /* ignore */
        }
        try {
          controller.close();
        } catch {
          /* already closed or cancelled */
        }
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}
