import type { Context, MiddlewareHandler } from "hono";
import { config } from "./config";

export const MAX_PUBLIC_JSON_BYTES = Math.max(
  1024,
  Math.min(config.maxBodyBytes, 64 * 1024 * 1024),
);
export const MAX_OAUTH_BODY_BYTES = 64 * 1024;
export const MAX_ADMIN_BODY_BYTES = 4 * 1024 * 1024;
export const MAX_OIDC_BODY_BYTES = 4 * 1024 * 1024;

export class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`request body exceeds ${maxBytes} bytes`);
    this.name = "BodyTooLargeError";
  }
}

function tooLargeResponse(c: Context): Response {
  return c.json(
    {
      ok: false,
      error: {
        code: "payload_too_large",
        message: "request body too large",
      },
    },
    413,
  );
}

async function cloneExceedsLimit(
  request: any,
  maxBytes: number,
): Promise<boolean> {
  if (request.method === "GET" || request.method === "HEAD") return false;
  let clone: any;
  try {
    clone = request.clone();
  } catch {
    return false;
  }
  if (!clone.body) return false;
  const reader = clone.body.getReader();
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return false;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          /* ignore cancel failure */
        }
        return true;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
}

export function bodyLimitMiddleware(maxBytes: number): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === "GET" || c.req.method === "HEAD") {
      await next();
      return;
    }
    const rawLength = c.req.header("content-length");
    if (rawLength) {
      const length = Number(rawLength);
      if (Number.isFinite(length) && length > maxBytes) {
        return tooLargeResponse(c);
      }
    } else if (
      maxBytes < config.maxBodyBytes &&
      (await cloneExceedsLimit(c.req.raw, maxBytes))
    ) {
      return tooLargeResponse(c);
    }
    await next();
  };
}

/**
 * Read the request body as UTF-8 text with a hard byte cap, including for
 * chunked requests that omit Content-Length.
 */
export async function readRequestTextLimited(
  c: Context,
  maxBytes: number,
): Promise<string> {
  const rawLength = c.req.header("content-length");
  if (rawLength) {
    const length = Number(rawLength);
    if (Number.isFinite(length) && length > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
  }
  const body = c.req.raw.body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          /* ignore cancel failure */
        }
        throw new BodyTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
  if (chunks.length === 0) return "";
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export async function readJsonObjectLimited(
  c: Context,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const text = await readRequestTextLimited(c, maxBytes);
  if (!text.trim()) {
    throw new Error("request body is empty");
  }
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}
