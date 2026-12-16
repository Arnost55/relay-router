import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  BodyTooLargeError,
  bodyLimitMiddleware,
  MAX_OAUTH_BODY_BYTES,
  readJsonObjectLimited,
} from "../src/body-limit";

function appWithLimit(maxBytes: number) {
  const app = new Hono();
  app.use("/limited/*", bodyLimitMiddleware(maxBytes));
  app.post("/limited/echo", async (c) => c.json({ body: await c.req.text() }));
  return app;
}

describe("bodyLimitMiddleware", () => {
  test("passes GET/HEAD through regardless of size headers", async () => {
    const app = appWithLimit(10);
    // GET has no body; the middleware must not reject it.
    const res = await app.request("/limited/echo", { method: "GET" });
    // No GET route is defined, so Hono returns 404 rather than a 413.
    expect(res.status).toBe(404);
  });

  test("rejects a request whose content-length exceeds the limit", async () => {
    const app = appWithLimit(10);
    const res = await app.request("/limited/echo", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "x".repeat(50),
    });
    expect(res.status).toBe(413);
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe("payload_too_large");
  });

  test("allows a request under the limit", async () => {
    const app = appWithLimit(100);
    const res = await app.request("/limited/echo", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ body: "hello" });
  });

  test("rejects chunked bodies (no content-length) that exceed the limit", async () => {
    const app = appWithLimit(10);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("y".repeat(64)));
        controller.close();
      },
    });
    const res = await app.request("/limited/echo", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: stream,
      // @ts-expect-error Bun needs this for a streaming request body
      duplex: "half",
    });
    expect(res.status).toBe(413);
  });
});

describe("readJsonObjectLimited", () => {
  function appReturning(): Hono {
    const app = new Hono();
    app.post("/json", async (c) => {
      try {
        const body = await readJsonObjectLimited(c, MAX_OAUTH_BODY_BYTES);
        return c.json({ ok: true, body });
      } catch (err) {
        const tooLarge = err instanceof BodyTooLargeError;
        return c.json(
          { ok: false, error: tooLarge ? "too_large" : (err as Error).message },
          tooLarge ? 413 : 400,
        );
      }
    });
    return app;
  }

  test("parses a JSON object", async () => {
    const res = await appReturning().request("/json", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ a: 1 }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, body: { a: 1 } });
  });

  test("rejects non-object JSON", async () => {
    const res = await appReturning().request("/json", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "[1,2,3]",
    });
    expect(res.status).toBe(400);
  });

  test("rejects an empty body", async () => {
    const res = await appReturning().request("/json", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "",
    });
    expect(res.status).toBe(400);
  });

  test("rejects a body over the byte cap", async () => {
    const res = await appReturning().request("/json", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ big: "z".repeat(MAX_OAUTH_BODY_BYTES + 64) }),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ ok: false, error: "too_large" });
  });
});
