import { Hono } from "hono";
import type { Context } from "hono";
import { apiKeyAuth } from "../auth";
import { executeMessages } from "../core";
import { captureMemoriesFromRequestBody } from "../account-sync";
import type { ResolvedAuth } from "../keys";
import { checkRateLimitShared } from "../limits";
import {
  anthropicSseToOpenAIChunks,
  anthropicToOpenAIChat,
  createOpenAIStreamState,
  openaiToAnthropicRequest,
} from "../openai-translate";
import {
  createBackpressure,
  createSseNormalizer,
  MAX_STREAM_BYTES,
  maxSseBufferBytes,
  readWithIdleTimeout,
  SSE_TRUNCATED_MESSAGE,
  streamIdleTimeoutMs,
  type BackpressureControl,
} from "../stream";

type Dict = Record<string, any>;

export const openai = new Hono();

openai.use("*", apiKeyAuth);

/** Forward Anthropic-specific request headers verbatim (betas, version, etc.). */
export function forwardAnthropicHeaders(c: Context): Record<string, string> {
  const out: Record<string, string> = {};
  c.req.raw.headers.forEach((value, key) => {
    const name = key.toLowerCase();
    if (name.startsWith("anthropic-")) out[name] = value;
  });
  return out;
}

function badRequest(message: string, code = "invalid_request_error"): Response {
  return Response.json(
    { error: { message, type: "invalid_request_error", code } },
    { status: 400, headers: { "content-type": "application/json" } },
  );
}

async function rateLimited(c: Context): Promise<Response | null> {
  const auth = c.get("auth");
  const result = await checkRateLimitShared(
    auth?.id ?? "anonymous",
    auth?.rpm ?? 0,
  );
  if (result.ok) return null;
  const retryAfter = String(result.retryAfter ?? 60);
  return Response.json(
    {
      error: {
        message: "rate limit exceeded",
        type: "rate_limit_error",
        code: "rate_limit_error",
      },
    },
    {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": retryAfter },
    },
  );
}

/** Normalize an Anthropic-shaped error body into OpenAI's `{ error: {...} }`. */
async function openAIError(
  response: Response,
): Promise<{ payload: Dict; status: number }> {
  const status = response.status >= 400 && response.status <= 599 ? response.status : 502;
  let message = `upstream returned HTTP ${status}`;
  let type = "api_error";
  let code = "upstream_error";
  try {
    const body = (await response.json()) as Dict;
    const error = body?.error && typeof body.error === "object" ? body.error : body;
    if (error && typeof error.message === "string" && error.message) message = error.message;
    if (error && typeof error.type === "string" && error.type) {
      type = error.type;
      code = error.type;
    }
  } catch {
    // Non-JSON upstream error body: keep the generic message.
  }
  return { payload: { error: { message, type, code } }, status };
}

function jsonResponse(payload: Dict, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function openAIStream(
  upstream: ReadableStream<Uint8Array>,
  model: string,
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const state = createOpenAIStreamState(model);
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
      let sawMessageStop = false;
      let sawErrorEvent = false;
      const emitRaw = (frame: string) => {
        try {
          controller.enqueue(encoder.encode(frame));
        } catch {
          /* stream was cancelled */
        }
      };
      const emit = (frame: string) => {
        if (capExceeded) return;
        const bytes = encoder.encode(frame);
        if (emittedBytes + bytes.byteLength > MAX_STREAM_BYTES) {
          capExceeded = true;
          throw new Error(
            `stream exceeded maximum size of ${MAX_STREAM_BYTES} bytes`,
          );
        }
        emittedBytes += bytes.byteLength;
        try {
          controller.enqueue(bytes);
        } catch {
          /* stream was cancelled */
        }
      };

      const process = (raw: string) => {
        let event = "";
        const dataLines: string[] = [];
        for (const line of raw.split("\n")) {
          const trimmed = line.trim();
          if (trimmed.startsWith("event:")) {
            event = trimmed.slice(6).trim();
            if (event === "message_stop") sawMessageStop = true;
            else if (event === "error") sawErrorEvent = true;
          } else if (trimmed.startsWith("data:")) dataLines.push(trimmed.slice(5).trim());
        }
        if (!dataLines.length) return;
        const data = dataLines.join("\n");
        if (data === "[DONE]") return;
        let parsed: any;
        try {
          parsed = JSON.parse(data);
        } catch {
          return;
        }
        if (parsed?.type === "message_stop") sawMessageStop = true;
        if (parsed?.type === "error" || parsed?.error !== undefined) {
          sawErrorEvent = true;
        }
        for (const frame of anthropicSseToOpenAIChunks(event, parsed, state)) emit(frame);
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
          // Anthropic input must end with message_stop; otherwise the stream
          // was truncated and we must not emit a successful finish chunk.
          if (!sawMessageStop && !sawErrorEvent) {
            throw new Error(SSE_TRUNCATED_MESSAGE);
          }
        }
      } catch (err) {
        emitRaw(
          `data: ${JSON.stringify({
            error: {
              message: err instanceof Error ? err.message : String(err),
              type: "api_error",
              code: "stream_error",
            },
          })}\n\n`,
        );
      } finally {
        try {
          reader.releaseLock();
        } catch {
          /* already released */
        }
        emitRaw("data: [DONE]\n\n");
        try {
          controller.close();
        } catch {
          /* already closed */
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

/* -------------------------------------------------------------------------- */
/* POST /v1/chat/completions                                                  */
/* -------------------------------------------------------------------------- */

openai.post("/chat/completions", async (c) => {
  let body: Dict;
  try {
    body = (await c.req.json()) as Dict;
  } catch {
    return badRequest("invalid JSON body", "invalid_json");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return badRequest("request body must be a JSON object");
  }
  if (typeof body.model !== "string" || !body.model.trim()) {
    return badRequest("model is required", "model_required");
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return badRequest("messages must be a non-empty array", "messages_required");
  }
  const limited = await rateLimited(c);
  if (limited) return limited;
  const auth = c.get("auth") as ResolvedAuth | undefined;
  if (auth?.localUserId) {
    try {
      captureMemoriesFromRequestBody(auth.localUserId, body);
    } catch {
      /* memory capture must never break inference */
    }
  }

  const model = body.model;
  const anthropicBody = openaiToAnthropicRequest(body);

  const requestId =
    c.get("requestId") || c.req.header("x-request-id") || crypto.randomUUID();
  const response = await executeMessages(anthropicBody, {
    path: "/v1/chat/completions",
    headers: forwardAnthropicHeaders(c),
    signal: c.req.raw.signal,
    clientKey: c.get("auth"),
    requestId,
  });

  if (body.stream !== true) {
    if (!response.ok) {
      const { payload, status } = await openAIError(response);
      return jsonResponse(payload, status);
    }
    let json: Dict;
    try {
      json = (await response.json()) as Dict;
    } catch {
      return jsonResponse(
        {
          error: {
            message: "upstream returned an invalid JSON body",
            type: "api_error",
            code: "invalid_upstream_body",
          },
        },
        502,
      );
    }
    return c.json(anthropicToOpenAIChat(json, model));
  }

  if (!response.ok) {
    const { payload, status } = await openAIError(response);
    return jsonResponse(payload, status);
  }
  if (!response.body) {
    return jsonResponse(
      {
        error: {
          message: "upstream returned no stream body",
          type: "api_error",
          code: "no_stream_body",
        },
      },
      502,
    );
  }

  return new Response(openAIStream(response.body, model), {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
    },
  });
});
