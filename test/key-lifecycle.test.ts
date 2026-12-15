import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { Hono } from "hono";

import { config } from "../src/config";
import { apiKeyAuth } from "../src/auth";
import * as keys from "../src/keys";
import { checkRateLimitShared, resetRateLimits } from "../src/limits";
import { resetState } from "../src/state";
import { admin } from "../src/routes/admin";
import { openai } from "../src/routes/openai";

const adminApp = new Hono();
adminApp.route("/admin", admin);

const authApp = new Hono();
authApp.use("*", apiKeyAuth);
authApp.get("/ping", (c) => c.json({ ok: true, id: c.get("auth")?.id }));

const v1App = new Hono();
v1App.route("/v1", openai);

const master = { "x-api-key": "test-key" };
const originalRpm = config.rateLimitRpm;
const createdIds: string[] = [];

function jsonHeaders(): Record<string, string> {
  return { ...master, "content-type": "application/json" };
}

async function createKey(
  body: Record<string, unknown>,
): Promise<{ status: number; data: any }> {
  const res = await adminApp.request("/admin/keys", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (data?.key?.id) createdIds.push(data.key.id);
  return { status: res.status, data };
}

afterEach(() => {
  Object.assign(config, { rateLimitRpm: originalRpm });
  resetRateLimits();
  resetState();
  for (const id of createdIds.splice(0)) {
    try {
      keys.revokeApiKey(id);
    } catch {
      /* ignore */
    }
  }
});

afterAll(() => {
  Object.assign(config, { rateLimitRpm: originalRpm });
});

describe("key lifecycle: create and update", () => {
  test("creates a key with camelCase fields, rpm, denied models and config delivery", async () => {
    const { status, data } = await createKey({
      name: "  Lifecycle key  ",
      allowedModels: ["claude-*", " claude-* "],
      deniedModels: ["claude-secret-*"],
      configDelivery: true,
      rpm: 5,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      budgetUsd: 12.5,
      budgetPeriod: "daily",
    });
    expect(status).toBe(201);
    expect(data.key.name).toBe("Lifecycle key");
    expect(data.key.allowed_models).toEqual(["claude-*"]);
    expect(data.key.denied_models).toEqual(["claude-secret-*"]);
    expect(data.key.config_delivery).toBe(true);
    expect(data.key.rpm).toBe(5);
    expect(data.key.budget_usd).toBe(12.5);
    expect(data.key.budget_period).toBe("daily");

    const resolved = keys.resolveApiKey(data.secret);
    expect(resolved).not.toBeNull();
    expect(resolved!.rpm).toBe(5);
    expect(resolved!.deniedModels).toEqual(["claude-secret-*"]);
    expect(resolved!.configDelivery).toBe(true);
  });

  test("accepts snake_case aliases on POST /keys", async () => {
    const { status, data } = await createKey({
      name: "Snake key",
      allowed_models: ["claude-opus-*"],
      denied_models: ["claude-opus-bad"],
      config_delivery: true,
      budget_usd: 3,
      budget_period: "total",
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(status).toBe(201);
    expect(data.key.allowed_models).toEqual(["claude-opus-*"]);
    expect(data.key.denied_models).toEqual(["claude-opus-bad"]);
    expect(data.key.config_delivery).toBe(true);
    expect(data.key.rpm).toBe(0);
    expect(data.key.budget_period).toBe("total");
  });

  test("rejects invalid POST /keys inputs", async () => {
    const bad = [
      { name: "bad rpm", rpm: -1 },
      { name: "bad rpm", rpm: 1.5 },
      { name: "bad rpm", rpm: 1_000_001 },
      { name: "bad rpm", rpm: "10" },
      { name: "bad expires", expiresAt: "not-a-date" },
      { name: "bad models", allowedModels: ["ok", 4] },
      { name: "bad delivery", configDelivery: "yes" },
      { name: "bad budget", budgetUsd: -5 },
      { name: "bad period", budgetPeriod: "weekly" },
    ];
    for (const body of bad) {
      const res = await createKey(body);
      expect(res.status).toBe(400);
      expect(typeof res.data.error.message).toBe("string");
    }
  });

  test("PATCH updates partial fields, validates, and refreshes the resolver cache", async () => {
    const { data } = await createKey({ name: "Patch me", rpm: 1 });
    const id = data.key.id as string;
    const secret = data.secret as string;

    // Prime the prefix cache.
    expect(keys.resolveApiKey(secret)?.rpm).toBe(1);

    const future = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const patch = await adminApp.request(`/admin/keys/${id}`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({
        name: "  Patched  ",
        deniedModels: ["*secret*", "*secret*", "  *secret*  "],
        configDelivery: true,
        rpm: 2,
        expiresAt: future,
        budgetUsd: 0,
        budgetPeriod: "monthly",
      }),
    });
    expect(patch.status).toBe(200);
    const body = (await patch.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.key.name).toBe("Patched");
    expect(body.key.denied_models).toEqual(["*secret*"]);
    expect(body.key.config_delivery).toBe(true);
    expect(body.key.rpm).toBe(2);
    expect(body.key.expires_at).toBe(future);
    expect(body.key.budget_usd).toBe(0);

    // Cache invalidated: resolver immediately sees the new fields.
    const resolved = keys.resolveApiKey(secret);
    expect(resolved?.deniedModels).toEqual(["*secret*"]);
    expect(resolved?.rpm).toBe(2);
    expect(resolved?.configDelivery).toBe(true);
  });

  test("PATCH budget-only still works and supports camelCase", async () => {
    const { data } = await createKey({ name: "Budget patch" });
    const id = data.key.id as string;
    const res = await adminApp.request(`/admin/keys/${id}`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ budget_usd: 9, budget_period: "daily" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.key.budget_usd).toBe(9);
    expect(body.key.budget_period).toBe("daily");

    const camel = await adminApp.request(`/admin/keys/${id}`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ budgetUsd: 4, budgetPeriod: "total" }),
    });
    expect(camel.status).toBe(200);
    expect(((await camel.json()) as any).key.budget_usd).toBe(4);
  });

  test("PATCH rejects invalid fields and returns 404 for unknown/revoked keys", async () => {
    const { data } = await createKey({ name: "Validation key" });
    const id = data.key.id as string;

    const badBodies = [
      { name: "   " },
      { name: "x".repeat(121) },
      { name: 7 },
      { allowedModels: "nope" },
      { allowedModels: ["x".repeat(257)] },
      { deniedModels: [1] },
      { expiresAt: "definitely-not-a-date" },
      { configDelivery: "yes" },
      { budgetUsd: -1 },
      { budgetPeriod: "yearly" },
      { rpm: -1 },
      { rpm: 2.5 },
      { rpm: 1_000_001 },
      { rpm: "2" },
      { rpm: null },
    ];
    for (const body of badBodies) {
      const res = await adminApp.request(`/admin/keys/${id}`, {
        method: "PATCH",
        headers: jsonHeaders(),
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      expect(typeof ((await res.json()) as any).error.message).toBe("string");
    }

    const missing = await adminApp.request("/admin/keys/does-not-exist", {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ rpm: 1 }),
    });
    expect(missing.status).toBe(404);
  });

  test("expiry edit to the past makes the key expired and returns 401", async () => {
    const { data } = await createKey({ name: "Expiring key" });
    const id = data.key.id as string;
    const secret = data.secret as string;

    const before = await authApp.request("/ping", {
      headers: { "x-api-key": secret },
    });
    expect(before.status).toBe(200);

    const patch = await adminApp.request(`/admin/keys/${id}`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    });
    expect(patch.status).toBe(200);
    expect(((await patch.json()) as any).key.status).toBe("expired");

    expect(keys.resolveApiKey(secret)).toBeNull();
    const after = await authApp.request("/ping", {
      headers: { "x-api-key": secret },
    });
    expect(after.status).toBe(401);
  });
});

describe("key lifecycle: rotation", () => {
  test("rotate returns a fresh secret once; old secret immediately 401s", async () => {
    const { data } = await createKey({
      name: "Rotate key",
      allowedModels: ["claude-*"],
      deniedModels: ["claude-bad"],
      rpm: 3,
      budgetUsd: 5,
      budgetPeriod: "daily",
      configDelivery: true,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const id = data.key.id as string;
    const oldSecret = data.secret as string;
    const oldPrefix = data.key.prefix as string;

    const oldAuth = await authApp.request("/ping", {
      headers: { "x-api-key": oldSecret },
    });
    expect(oldAuth.status).toBe(200);

    const rotate = await adminApp.request(`/admin/keys/${id}/rotate`, {
      method: "POST",
      headers: jsonHeaders(),
    });
    expect(rotate.status).toBe(200);
    const rotated = (await rotate.json()) as any;
    expect(rotated.ok).toBe(true);
    expect(rotated.key.id).toBe(id);
    expect(rotated.key.prefix).not.toBe(oldPrefix);
    expect(rotated.secret).not.toBe(oldSecret);
    expect(rotated.secret.startsWith("sk-relay-")).toBe(true);
    expect(rotated.key.name).toBe("Rotate key");
    expect(rotated.key.allowed_models).toEqual(["claude-*"]);
    expect(rotated.key.denied_models).toEqual(["claude-bad"]);
    expect(rotated.key.rpm).toBe(3);
    expect(rotated.key.budget_usd).toBe(5);
    expect(rotated.key.budget_period).toBe("daily");
    expect(rotated.key.config_delivery).toBe(true);
    expect(rotated.key.last_used_at).toBeNull();

    // Old secret invalid immediately (cache invalidated / hash replaced).
    expect(keys.resolveApiKey(oldSecret)).toBeNull();
    const oldAfter = await authApp.request("/ping", {
      headers: { "x-api-key": oldSecret },
    });
    expect(oldAfter.status).toBe(401);

    // New secret works and resolves with preserved limits.
    const resolved = keys.resolveApiKey(rotated.secret);
    expect(resolved?.id).toBe(id);
    expect(resolved?.rpm).toBe(3);
    expect(resolved?.deniedModels).toEqual(["claude-bad"]);
    const newAuth = await authApp.request("/ping", {
      headers: { "x-api-key": rotated.secret },
    });
    expect(newAuth.status).toBe(200);
  });

  test("rotate returns 404 for unknown or revoked keys", async () => {
    const missing = await adminApp.request("/admin/keys/nope/rotate", {
      method: "POST",
      headers: jsonHeaders(),
    });
    expect(missing.status).toBe(404);

    const { data } = await createKey({ name: "Revoke then rotate" });
    const id = data.key.id as string;
    const del = await adminApp.request(`/admin/keys/${id}`, {
      method: "DELETE",
      headers: master,
    });
    expect(del.status).toBe(200);
    const rotate = await adminApp.request(`/admin/keys/${id}/rotate`, {
      method: "POST",
      headers: jsonHeaders(),
    });
    expect(rotate.status).toBe(404);
  });
});

describe("per-key RPM limits", () => {
  test("key rpm=2 allows two requests and rejects the third", async () => {
    resetState();
    resetRateLimits();
    const { data } = await createKey({ name: "RPM 2 key", rpm: 2 });
    const id = data.key.id as string;
    const resolved = keys.resolveApiKey(data.secret)!;
    expect(resolved.rpm).toBe(2);

    expect((await checkRateLimitShared(id, resolved.rpm!)).ok).toBe(true);
    expect((await checkRateLimitShared(id, resolved.rpm!)).ok).toBe(true);
    const third = await checkRateLimitShared(id, resolved.rpm!);
    expect(third.ok).toBe(false);
    expect(third.limit).toBe(2);
    expect(third.retryAfter).toBeGreaterThanOrEqual(1);
  });

  test("rpm=0 falls back to global RATE_LIMIT_RPM and rpm overrides it", async () => {
    resetState();
    resetRateLimits();
    Object.assign(config, { rateLimitRpm: 1 });

    const fallback = await createKey({ name: "Fallback key", rpm: 0 });
    expect((await checkRateLimitShared(fallback.data.key.id, 0)).ok).toBe(true);
    const blocked = await checkRateLimitShared(fallback.data.key.id, 0);
    expect(blocked.ok).toBe(false);
    expect(blocked.limit).toBe(1);

    resetState();
    const override = await createKey({ name: "Override key", rpm: 3 });
    expect((await checkRateLimitShared(override.data.key.id, 3)).ok).toBe(true);
    expect((await checkRateLimitShared(override.data.key.id, 3)).ok).toBe(true);
    expect((await checkRateLimitShared(override.data.key.id, 3)).ok).toBe(true);
    expect((await checkRateLimitShared(override.data.key.id, 3)).ok).toBe(false);
  });

  test("OpenAI route returns 429 with Retry-After for a per-key rpm=2 key", async () => {
    resetState();
    resetRateLimits();
    const { data } = await createKey({
      name: "Route RPM key",
      rpm: 2,
      allowedModels: ["route-rpm-model"],
    });
    const secret = data.secret as string;
    const body = JSON.stringify({
      model: "route-rpm-model",
      messages: [{ role: "user", content: "hi" }],
    });

    const responses: Response[] = [];
    for (let i = 0; i < 3; i++) {
      responses.push(
        await v1App.request("/v1/chat/completions", {
          method: "POST",
          headers: {
            "x-api-key": secret,
            "content-type": "application/json",
          },
          body,
        }),
      );
    }
    expect(responses[0]!.status).not.toBe(429);
    expect(responses[1]!.status).not.toBe(429);
    expect(responses[2]!.status).toBe(429);
    expect(responses[2]!.headers.get("retry-after")).toBeTruthy();
    const payload = (await responses[2]!.json()) as any;
    expect(payload.error.type).toBe("rate_limit_error");
  });
});
