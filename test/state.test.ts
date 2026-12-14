import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { config } from "../src/config";
import { checkRateLimitShared } from "../src/limits";
import { createMemoryState, getState, resetState } from "../src/state";

const original = {
  rateLimitRpm: config.rateLimitRpm,
  sharedStateUrl: config.sharedStateUrl,
};

const envBefore = {
  REDIS_URL: process.env.REDIS_URL,
  VALKEY_URL: process.env.VALKEY_URL,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clearStateEnv(): void {
  delete process.env.REDIS_URL;
  delete process.env.VALKEY_URL;
  Object.assign(config, { sharedStateUrl: "" });
  resetState();
}

beforeEach(() => {
  clearStateEnv();
});

afterEach(() => {
  Object.assign(config, { rateLimitRpm: original.rateLimitRpm });
  clearStateEnv();
});

afterAll(() => {
  Object.assign(config, {
    rateLimitRpm: original.rateLimitRpm,
    sharedStateUrl: original.sharedStateUrl,
  });
  for (const [name, value] of Object.entries(envBefore)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetState();
});

describe("memory shared state", () => {
  test("round-trips JSON values", async () => {
    const state = createMemoryState();
    expect(state.kind).toBe("memory");
    expect(await state.getJson("k")).toBeNull();

    await state.setJson("k", { a: 1, b: ["x"], nested: { ok: true } }, 0);
    expect(await state.getJson("k")).toEqual({
      a: 1,
      b: ["x"],
      nested: { ok: true },
    });

    await state.setJson("k", "plain-string", 0);
    expect(await state.getJson<string>("k")).toBe("plain-string");
    expect(await state.ping()).toBe(true);
  });

  test("expires entries after the TTL", async () => {
    const state = createMemoryState();
    await state.setJson("ttl", { value: 42 }, 20);

    expect(await state.getJson<{ value: number }>("ttl")).toEqual({ value: 42 });
    await sleep(60);
    expect(await state.getJson("ttl")).toBeNull();
  });

  test("delete removes a value", async () => {
    const state = createMemoryState();
    await state.setJson("gone", 1, 0);
    await state.del("gone");
    expect(await state.getJson("gone")).toBeNull();
  });

  test("counts a fixed window and reports the remaining TTL", async () => {
    const state = createMemoryState();

    const first = await state.incrWindow("w", 120);
    expect(first.count).toBe(1);
    expect(first.ttlMs).toBeGreaterThan(0);
    expect(first.ttlMs).toBeLessThanOrEqual(120);

    const second = await state.incrWindow("w", 120);
    expect(second.count).toBe(2);
    expect(second.ttlMs).toBeLessThanOrEqual(first.ttlMs);

    await sleep(150);

    const rolled = await state.incrWindow("w", 120);
    expect(rolled.count).toBe(1);
  });
});

describe("checkRateLimitShared", () => {
  test("is unlimited when RATE_LIMIT_RPM is zero", async () => {
    Object.assign(config, { rateLimitRpm: 0 });
    for (let i = 0; i < 5; i++) {
      expect((await checkRateLimitShared("k0")).ok).toBe(true);
    }
  });

  test("allows up to the limit then returns a retryAfter", async () => {
    Object.assign(config, { rateLimitRpm: 2 });
    resetState();

    expect(await checkRateLimitShared("limited-key")).toMatchObject({ ok: true, limit: 2 });
    expect((await checkRateLimitShared("limited-key")).ok).toBe(true);

    const blocked = await checkRateLimitShared("limited-key");
    expect(blocked.ok).toBe(false);
    expect(blocked.limit).toBe(2);
    expect(blocked.retryAfter).toBeGreaterThanOrEqual(1);
    expect(blocked.retryAfter).toBeLessThanOrEqual(60);

    expect((await checkRateLimitShared("other-key")).ok).toBe(true);
  });
});

describe("getState", () => {
  test("defaults to the memory backend when no URL is configured", () => {
    delete process.env.REDIS_URL;
    delete process.env.VALKEY_URL;
    Object.assign(config, { sharedStateUrl: "" });
    resetState();

    const state = getState();
    expect(state.kind).toBe("memory");
    expect(getState()).toBe(state);
  });

  test("stays on memory when VALKEY_URL is blank", async () => {
    process.env.VALKEY_URL = "   ";
    Object.assign(config, { sharedStateUrl: "" });
    resetState();

    expect(getState().kind).toBe("memory");
    expect(await getState().ping()).toBe(true);
  });
});
