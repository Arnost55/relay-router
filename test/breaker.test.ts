import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { config } from "../src/config";
import {
  breakerSnapshot,
  canAttempt,
  onFailure,
  onSuccess,
  resetBreakers,
} from "../src/breaker";
import {
  inFlight,
  release,
  resetConcurrency,
  tryAcquire,
} from "../src/concurrency";

const original = {
  breakerFailureThreshold: config.breakerFailureThreshold,
  breakerCooldownMs: config.breakerCooldownMs,
  maxConcurrentRequests: config.maxConcurrentRequests,
};

function configure(overrides: Record<string, number>): void {
  Object.assign(config, overrides);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(() => {
  resetBreakers();
  resetConcurrency();
  configure({ breakerFailureThreshold: 2, breakerCooldownMs: 40 });
});

afterEach(() => {
  resetBreakers();
  resetConcurrency();
  configure(original);
});

describe("breaker", () => {
  test("opens after the failure threshold", () => {
    expect(canAttempt("p1")).toBe(true);
    onFailure("p1");
    expect(canAttempt("p1")).toBe(true);
    onFailure("p1");

    const [snapshot] = breakerSnapshot().filter((b) => b.id === "p1");
    expect(snapshot?.state).toBe("open");
    expect(snapshot?.failures).toBe(2);
    expect(snapshot?.openUntil).toBeGreaterThan(Date.now());
    expect(canAttempt("p1")).toBe(false);
  });

  test("half-opens after the cooldown and allows one probe", async () => {
    onFailure("p1");
    onFailure("p1");
    expect(canAttempt("p1")).toBe(false);

    await sleep(config.breakerCooldownMs + 20);

    const [snapshot] = breakerSnapshot().filter((b) => b.id === "p1");
    expect(snapshot?.state).toBe("half-open");
    expect(canAttempt("p1")).toBe(true);
    expect(canAttempt("p1")).toBe(false);
  });

  test("success closes the breaker", async () => {
    onFailure("p1");
    onFailure("p1");
    await sleep(config.breakerCooldownMs + 20);
    expect(canAttempt("p1")).toBe(true);

    onSuccess("p1");

    const [snapshot] = breakerSnapshot().filter((b) => b.id === "p1");
    expect(snapshot?.state).toBe("closed");
    expect(snapshot?.failures).toBe(0);
    expect(snapshot?.openUntil).toBe(0);
    expect(canAttempt("p1")).toBe(true);
  });

  test("failure of the half-open probe reopens the breaker", async () => {
    onFailure("p1");
    onFailure("p1");
    await sleep(config.breakerCooldownMs + 20);
    expect(canAttempt("p1")).toBe(true);

    onFailure("p1");

    const [snapshot] = breakerSnapshot().filter((b) => b.id === "p1");
    expect(snapshot?.state).toBe("open");
    expect(canAttempt("p1")).toBe(false);
  });

  test("keeps providers independent", () => {
    onFailure("p1");
    onFailure("p1");
    expect(canAttempt("p1")).toBe(false);
    expect(canAttempt("p2")).toBe(true);
  });
});

describe("concurrency", () => {
  test("enforces a small limit and frees slots on release", () => {
    configure({ maxConcurrentRequests: 2 });

    expect(tryAcquire()).toBe(true);
    expect(tryAcquire()).toBe(true);
    expect(inFlight()).toBe(2);
    expect(tryAcquire()).toBe(false);

    release();
    expect(inFlight()).toBe(1);
    expect(tryAcquire()).toBe(true);
    expect(inFlight()).toBe(2);

    release();
    release();
    expect(inFlight()).toBe(0);
    expect(inFlight()).toBeGreaterThanOrEqual(0);
  });

  test("is unlimited when the limit is zero", () => {
    configure({ maxConcurrentRequests: 0 });
    for (let i = 0; i < 10; i++) expect(tryAcquire()).toBe(true);
    expect(inFlight()).toBe(0);
    release();
    expect(inFlight()).toBe(0);
  });
});
