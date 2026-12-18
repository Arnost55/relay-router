import { config } from "./config";
import { extractOpenAIReasoningText, mapStopReason } from "./translate";
import type { CapturedToolUseBlock } from "./account-sync";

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

/** Per-stream byte ceiling; stops a hostile/runaway upstream from buffering forever. */
export const MAX_STREAM_BYTES = 32 * 1024 * 1024;

/** Default residual SSE buffer ceiling (bytes) before the stream is aborted. */
export const MAX_SSE_BUFFER_BYTES = 16 * 1024 * 1024;

/** Error message used when an upstream closes without a terminal SSE marker. */
export const SSE_TRUNCATED_MESSAGE = "upstream stream ended unexpectedly";

/** Residual SSE buffer ceiling (bytes) before the stream is aborted. */
export function maxSseBufferBytes(): number {
  const value = config.maxSseBufferBytes;
  return Number.isFinite(value) && value > 0 ? value : MAX_SSE_BUFFER_BYTES;
}

/** Upstream idle read timeout in ms; 0 disables the timeout. */
export function streamIdleTimeoutMs(): number {
  const value = config.streamIdleTimeoutMs;
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** An Anthropic-shaped SSE error event. */
export function sseErrorFrame(
  message: string,
  type = "api_error",
): Uint8Array {
  return encoder.encode(
    `event: error\ndata: ${JSON.stringify({
      type: "error",
      error: { type, message },
    })}\n\n`,
  );
}

export interface IdleReadResult<T> {
  done: boolean;
  value?: T;
}

/**
 * Minimal structural reader surface shared by DOM and node:stream/web readers.
 */
export interface IdleStreamReader<T> {
  read(): Promise<IdleReadResult<T>>;
  cancel(reason?: any): Promise<void>;
}

/**
 * Read from a stream reader, failing if no chunk arrives within `timeoutMs`.
 * The timer is armed only while waiting on the upstream read (not while the
 * consumer is applying backpressure) and resets on every received chunk,
 * including keep-alive/comment bytes. On timeout the reader is cancelled.
 */
export async function readWithIdleTimeout<T>(
  reader: IdleStreamReader<T>,
  timeoutMs?: number,
): Promise<IdleReadResult<T>> {
  const ms = timeoutMs ?? streamIdleTimeoutMs();
  if (!(ms > 0)) return reader.read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`upstream stream idle timeout after ${ms}ms`));
        }, ms);
      }),
    ]);
  } catch (err) {
    if (timedOut) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface BackpressureControl {
  readonly cancelled: boolean;
  waitForCapacity(): Promise<void>;
  onPull(): void;
  cancel(): void;
}

/**
 * Flow control for a ReadableStream pumped from `start()`. `waitForCapacity`
 * resolves as soon as the consumer has room (the stream's `pull()` callback)
 * or the stream is cancelled, so a slow client never causes unbounded reads.
 */
export function createBackpressure(
  controller: ReadableStreamDefaultController<Uint8Array>,
): BackpressureControl {
  let pending: (() => void) | null = null;
  let cancelled = false;
  return {
    get cancelled() {
      return cancelled;
    },
    waitForCapacity() {
      if (cancelled) return Promise.resolve();
      let desired: number | null = null;
      try {
        desired = controller.desiredSize;
      } catch {
        desired = 0;
      }
      if (desired !== null && desired > 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        pending = resolve;
      });
    },
    onPull() {
      if (!pending) return;
      const resolve = pending;
      pending = null;
      resolve();
    },
    cancel() {
      cancelled = true;
      if (pending) {
        const resolve = pending;
        pending = null;
        resolve();
      }
    },
  };
}

export interface ChunkNormalizer {
  /** Normalize CRLF for one decoded chunk without copying prior chunks. */
  push(chunk: string): string;
  /** Flush a trailing CR held across chunks at end of stream. */
  flush(): string;
}

export function createSseNormalizer(): ChunkNormalizer {
  let pendingCR = false;
  return {
    push(chunk: string): string {
      if (!chunk) return chunk;
      let text = pendingCR ? "\r" + chunk : chunk;
      pendingCR = false;
      if (text.endsWith("\r")) {
        pendingCR = true;
        text = text.slice(0, -1);
      }
      return text.replace(/\r\n/g, "\n");
    },
    flush(): string {
      if (!pendingCR) return "";
      pendingCR = false;
      return "\r";
    },
  };
}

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
  argChunks?: string[];
}

function parseToolInputJson(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* ignore malformed tool JSON */
  }
  return null;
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
  onToolUseBlocks?: (blocks: CapturedToolUseBlock[]) => void,
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  const decoder = new TextDecoder();
  const messageId = `msg_${crypto.randomUUID().replace(/-/g, "")}`;
  let bpRef: BackpressureControl | null = null;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const bp = createBackpressure(controller);
      bpRef = bp;
      void (async () => {
      const normalizer = createSseNormalizer();
      const bufferCap = maxSseBufferBytes();
      const idleTimeoutMs = streamIdleTimeoutMs();
      let buffer = "";
      let emittedBytes = 0;
      let capExceeded = false;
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

      const emitRaw = (frame: Uint8Array) => {
        try {
          controller.enqueue(frame);
        } catch {
          /* stream was cancelled */
        }
      };

      const emit = (event: string, data: unknown) => {
        if (capExceeded) return;
        const frame = sseFrame(event, data);
        if (emittedBytes + frame.byteLength > MAX_STREAM_BYTES) {
          capExceeded = true;
          throw new Error(
            `stream exceeded maximum size of ${MAX_STREAM_BYTES} bytes`,
          );
        }
        emittedBytes += frame.byteLength;
        emitRaw(frame);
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
        buf.id = buf.id || `toolu_${crypto.randomUUID().replace(/-/g, "")}`;
        emit("content_block_start", {
          type: "content_block_start",
          index,
          content_block: {
            type: "tool_use",
            id: buf.id,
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
          if (onToolUseBlocks) {
            if (!buf.argChunks) buf.argChunks = [];
            buf.argChunks.push(args);
          }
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

        const reasoning = extractOpenAIReasoningText(delta, true);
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
          } catch (err) {
            // Surface the byte-cap error; ignore malformed keep-alive/vendor noise.
            if (capExceeded) throw err;
          }
        }
      };

      const drain = () => {
        let start = 0;
        let idx: number;
        while ((idx = buffer.indexOf("\n\n", start)) >= 0) {
          processEvent(buffer.slice(start, idx));
          start = idx + 2;
        }
        if (start > 0) buffer = buffer.slice(start);
      };

      try {
        while (!sawDone && !bp.cancelled) {
          const { done, value } = await readWithIdleTimeout(reader, idleTimeoutMs);
          if (done) break;
          if (value && value.byteLength > 0) {
            const normalized = normalizer.push(decoder.decode(value, { stream: true }));
            if (normalized) {
              buffer += normalized;
              drain();
              if (buffer.length > bufferCap) {
                throw new Error(
                  `SSE buffer exceeded maximum size of ${bufferCap} bytes`,
                );
              }
            }
          }
          await bp.waitForCapacity();
        }
        if (!bp.cancelled) {
          const tail = decoder.decode();
          if (tail) {
            buffer += normalizer.push(tail);
          }
          const trailing = normalizer.flush();
          if (trailing) buffer += trailing;
          if (buffer.length > bufferCap) {
            throw new Error(
              `SSE buffer exceeded maximum size of ${bufferCap} bytes`,
            );
          }
          if (buffer.trim()) processEvent(buffer);
          // Clean EOF without finish_reason or [DONE] is a silent truncation.
          if (!errored && !sawDone && finishReason === null) {
            throw new Error(SSE_TRUNCATED_MESSAGE);
          }
        }
      } catch (err) {
        errored = true;
        if (outcome) outcome.errored = true;
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        // Emit the error directly (bypassing the byte cap) so the client still
        // sees a protocol error when the cap itself was what tripped.
        emitRaw(
          sseFrame("error", {
            type: "error",
            error: {
              type: "api_error",
              message: err instanceof Error ? err.message : String(err),
            },
          }),
        );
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
            if (onToolUseBlocks && toolBuffers.size > 0) {
              const collected: CapturedToolUseBlock[] = [];
              const ordered = Array.from(toolBuffers.values()).sort(
                (a, b) =>
                  (a.blockIndex ?? Number.MAX_SAFE_INTEGER) -
                  (b.blockIndex ?? Number.MAX_SAFE_INTEGER),
              );
              for (const buf of ordered) {
                if (!buf.started) continue;
                const input = parseToolInputJson((buf.argChunks ?? []).join(""));
                if (!input) continue;
                collected.push({
                  id: buf.id || undefined,
                  name: buf.name || "tool",
                  input,
                });
              }
              if (collected.length > 0) {
                try {
                  onToolUseBlocks(collected);
                } catch {
                  /* ignore */
                }
              }
            }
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
      })();
    },
    pull() {
      bpRef?.onPull();
    },
    cancel(reason) {
      bpRef?.cancel();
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
  onToolUseBlocks?: (blocks: CapturedToolUseBlock[]) => void,
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  const decoder = new TextDecoder();
  let bpRef: BackpressureControl | null = null;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const bp = createBackpressure(controller);
      bpRef = bp;
      void (async () => {
      const normalizer = createSseNormalizer();
      const bufferCap = maxSseBufferBytes();
      const idleTimeoutMs = streamIdleTimeoutMs();
      let buffer = "";
      let streamedBytes = 0;
      let sawMessageStop = false;
      let sawErrorEvent = false;
      const activeToolBlocks = new Map<
        number,
        {
          id?: string;
          name: string;
          inputJson: string;
          initialInput?: Record<string, unknown>;
        }
      >();
      const completedToolBlocks: CapturedToolUseBlock[] = [];

      const flushToolBlocks = () => {
        if (!onToolUseBlocks || completedToolBlocks.length === 0) return;
        const batch = completedToolBlocks.splice(0, completedToolBlocks.length);
        try {
          onToolUseBlocks(batch);
        } catch {
          /* ignore */
        }
      };

      const process = (raw: string) => {
        const maybeUsage = raw.includes('"usage"');
        const maybeTerminal =
          raw.includes("message_stop") || raw.includes("event: error");
        const maybeTool =
          !!onToolUseBlocks &&
          (raw.includes("content_block_start") ||
            raw.includes("content_block_delta") ||
            raw.includes("content_block_stop") ||
            raw.includes("message_stop"));
        if (!maybeUsage && !maybeTerminal && !maybeTool) return;
        let eventName = "";
        for (const line of raw.split("\n")) {
          const trimmed = line.trim();
          if (trimmed.startsWith("event:")) {
            eventName = trimmed.slice(6).trim();
            if (eventName === "message_stop") sawMessageStop = true;
            else if (eventName === "error") sawErrorEvent = true;
            continue;
          }
          if (!trimmed.startsWith("data:")) continue;
          const data = trimmed.slice(5).trim();
          if (
            !maybeUsage &&
            !maybeTool &&
            !data.includes("message_stop") &&
            !data.includes('"error"')
          ) {
            continue;
          }
          try {
            const obj = JSON.parse(data);
            if (obj?.type === "message_stop") sawMessageStop = true;
            if (obj?.type === "error" || obj?.error !== undefined) {
              sawErrorEvent = true;
            }
            if (maybeUsage) {
              const u = obj?.message?.usage ?? obj?.usage;
              if (typeof u?.input_tokens === "number") usage.input = u.input_tokens;
              if (typeof u?.output_tokens === "number") usage.output = u.output_tokens;
              if (typeof u?.cache_read_input_tokens === "number") {
                usage.cacheRead = u.cache_read_input_tokens;
              }
              if (typeof u?.cache_creation_input_tokens === "number") {
                usage.cacheCreation = u.cache_creation_input_tokens;
              }
            }
            if (onToolUseBlocks) {
              if (
                obj?.type === "content_block_start" &&
                typeof obj.index === "number" &&
                obj.content_block?.type === "tool_use" &&
                typeof obj.content_block.name === "string"
              ) {
                const rawInput = obj.content_block.input;
                const initialInput =
                  rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
                    ? (rawInput as Record<string, unknown>)
                    : undefined;
                activeToolBlocks.set(obj.index, {
                  id:
                    typeof obj.content_block.id === "string"
                      ? obj.content_block.id
                      : undefined,
                  name: obj.content_block.name,
                  inputJson: "",
                  initialInput,
                });
              } else if (
                obj?.type === "content_block_delta" &&
                typeof obj.index === "number" &&
                obj.delta?.type === "input_json_delta" &&
                typeof obj.delta.partial_json === "string"
              ) {
                const entry = activeToolBlocks.get(obj.index);
                if (entry) entry.inputJson += obj.delta.partial_json;
              } else if (
                obj?.type === "content_block_stop" &&
                typeof obj.index === "number"
              ) {
                const entry = activeToolBlocks.get(obj.index);
                if (entry) {
                  activeToolBlocks.delete(obj.index);
                  const input = entry.inputJson.trim()
                    ? parseToolInputJson(entry.inputJson)
                    : (entry.initialInput ?? {});
                  if (input) {
                    completedToolBlocks.push({
                      id: entry.id,
                      name: entry.name,
                      input,
                    });
                  }
                }
              } else if (obj?.type === "message_stop") {
                flushToolBlocks();
              }
            }
          } catch {
            /* ignore */
          }
        }
        if (onToolUseBlocks && eventName === "message_stop") {
          flushToolBlocks();
        }
      };

      const drain = () => {
        let start = 0;
        let idx: number;
        while ((idx = buffer.indexOf("\n\n", start)) >= 0) {
          process(buffer.slice(start, idx));
          start = idx + 2;
        }
        if (start > 0) buffer = buffer.slice(start);
      };

      try {
        while (!bp.cancelled) {
          const { done, value } = await readWithIdleTimeout(reader, idleTimeoutMs);
          if (done) break;
          if (value && value.byteLength > 0) {
            streamedBytes += value.byteLength;
            if (streamedBytes > MAX_STREAM_BYTES) {
              throw new Error(
                `stream exceeded maximum size of ${MAX_STREAM_BYTES} bytes`,
              );
            }
            try {
              controller.enqueue(value);
            } catch {
              /* stream was cancelled */
            }
            const normalized = normalizer.push(
              decoder.decode(value, { stream: true }),
            );
            if (normalized) {
              buffer += normalized;
              drain();
              if (buffer.length > bufferCap) {
                throw new Error(
                  `SSE buffer exceeded maximum size of ${bufferCap} bytes`,
                );
              }
            }
          }
          await bp.waitForCapacity();
        }
        if (!bp.cancelled) {
          const tail = decoder.decode();
          if (tail) buffer += normalizer.push(tail);
          const trailing = normalizer.flush();
          if (trailing) buffer += trailing;
          if (buffer.length > bufferCap) {
            throw new Error(
              `SSE buffer exceeded maximum size of ${bufferCap} bytes`,
            );
          }
          if (buffer.trim()) process(buffer);
          // Anthropic streams must terminate with message_stop; a clean EOF
          // without it means the upstream truncated silently.
          if (!sawMessageStop && !sawErrorEvent) {
            throw new Error(SSE_TRUNCATED_MESSAGE);
          }
        }
      } catch (err) {
        if (outcome) outcome.errored = true;
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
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
        flushToolBlocks();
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
      })();
    },
    pull() {
      bpRef?.onPull();
    },
    cancel(reason) {
      bpRef?.cancel();
      return reader.cancel(reason);
    },
  });
}
