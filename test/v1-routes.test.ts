import { beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { createApiKey } from "../src/keys";
import { v1 } from "../src/routes/v1";

describe("/v1 routes", () => {
  const app = new Hono();
  app.route("/v1", v1);

  let clientKey: string;
  beforeAll(() => {
    clientKey = createApiKey({ name: "v1-test-key" }).secret;
  });

  test("/v1/models requires authentication", async () => {
    const res = await app.request("/v1/models");
    expect(res.status).toBe(401);
  });

  test("/v1/models returns a filtered model list for a valid key", async () => {
    const res = await app.request("/v1/models", {
      headers: { "x-api-key": clientKey },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data: unknown[];
      has_more: boolean;
      first_id: string | null;
      last_id: string | null;
    };
    expect(Array.isArray(json.data)).toBe(true);
    expect(typeof json.has_more).toBe("boolean");
    expect(json).toHaveProperty("first_id");
    expect(json).toHaveProperty("last_id");
  });

  test("/v1/messages rejects invalid JSON with a 400 error envelope", async () => {
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: { "x-api-key": clientKey, "content-type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { type: string; error: { type: string } };
    expect(json.type).toBe("error");
    expect(json.error.type).toBe("invalid_request_error");
  });

  test("/v1/messages/count_tokens rejects invalid JSON with a 400 (not a silent 0)", async () => {
    const res = await app.request("/v1/messages/count_tokens", {
      method: "POST",
      headers: { "x-api-key": clientKey, "content-type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { type: string; error: { type: string } };
    expect(json.type).toBe("error");
    expect(json.error.type).toBe("invalid_request_error");
  });

  test("/v1/messages/count_tokens returns a token estimate for valid JSON", async () => {
    const res = await app.request("/v1/messages/count_tokens", {
      method: "POST",
      headers: { "x-api-key": clientKey, "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4",
        messages: [{ role: "user", content: "hello world" }],
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { input_tokens: number };
    expect(typeof json.input_tokens).toBe("number");
    expect(json.input_tokens).toBeGreaterThan(0);
  });
});
