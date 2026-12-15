import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { adminInsights } from "../src/routes/admin-insights";
import { db } from "../src/db";
import * as store from "../src/store";

const app = new Hono();
app.route("/admin", adminInsights);

const auth = { "x-api-key": "test-key" };

interface LogOverrides {
  model?: string;
  keyId?: string | null;
  keyName?: string | null;
  policyName?: string | null;
  status?: number;
  ok?: boolean;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  path?: string;
  ts?: string;
}

function addLog(overrides: LogOverrides = {}): number {
  const status = overrides.status ?? 200;
  const ok = overrides.ok ?? (status < 400);
  if (overrides.ts) {
    // Raw insert for backdated rows used by the hours-window test.
    const result = db.run(
      `INSERT INTO logs
         (ts, method, path, model, provider, status, ok, latency_ms, stream, input_tokens, output_tokens, cost_usd, key_id, key_name, policy_name)
       VALUES (?, 'POST', ?, ?, 'mock', ?, ?, 10, 0, ?, ?, ?, ?, ?, ?)`,
      [
        overrides.ts,
        overrides.path ?? "/v1/messages",
        overrides.model ?? "claude-sonnet-4-6",
        status,
        ok ? 1 : 0,
        overrides.inputTokens ?? 0,
        overrides.outputTokens ?? 0,
        overrides.costUsd ?? 0,
        overrides.keyId ?? null,
        overrides.keyName ?? null,
        overrides.policyName ?? null,
      ],
    );
    return Number(result.lastInsertRowid);
  }
  return store.insertLog({
    method: "POST",
    path: overrides.path ?? "/v1/messages",
    model: overrides.model ?? "claude-sonnet-4-6",
    upstreamModel: overrides.model ?? "claude-sonnet-4-6",
    provider: "mock",
    status,
    ok,
    latencyMs: 10,
    stream: false,
    inputTokens: overrides.inputTokens ?? 0,
    outputTokens: overrides.outputTokens ?? 0,
    keyId: overrides.keyId ?? null,
    keyName: overrides.keyName ?? null,
    policyName: overrides.policyName ?? null,
    costUsd: overrides.costUsd ?? 0,
  });
}

async function fetchBreakdown(query: string): Promise<{
  status: number;
  body: any;
}> {
  const res = await app.request(`/admin/stats/breakdown${query}`, {
    headers: auth,
  });
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  store.clearLogs();
});

afterAll(() => {
  store.clearLogs();
});

describe("GET /admin/stats/breakdown auth and validation", () => {
  test("requires admin authentication", async () => {
    const res = await app.request("/admin/stats/breakdown");
    expect(res.status).toBe(401);
    const bad = await app.request("/admin/onboarding", {
      headers: { "x-api-key": "wrong" },
    });
    expect(bad.status).toBe(401);
  });

  test("rejects invalid group_by and hours", async () => {
    for (const query of [
      "?group_by=status",
      "?group_by=bogus",
      "?hours=0",
      "?hours=721",
      "?hours=-1",
      "?hours=abc",
      "?hours=1.5",
      "?hours=24.0",
    ]) {
      const res = await app.request(`/admin/stats/breakdown${query}`, {
        headers: auth,
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(typeof body.error.message).toBe("string");
    }
  });

  test("defaults to hours=24 and group_by=model", async () => {
    const res = await fetchBreakdown("");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.hours).toBe(24);
    expect(res.body.group_by).toBe("model");
    expect(res.body.rows).toEqual([]);
    expect(res.body.blocked).toEqual({ budget: 0, policy: 0 });
  });
});

describe("GET /admin/stats/breakdown aggregation", () => {
  beforeEach(() => {
    store.clearLogs();
    // alpha: 1 success, cost 5, tokens 100
    addLog({
      model: "alpha",
      costUsd: 5,
      inputTokens: 60,
      outputTokens: 40,
    });
    // beta: 2 requests, cost 1 total, one 402 block, tokens 10
    addLog({ model: "beta", costUsd: 1, inputTokens: 6, outputTokens: 4 });
    addLog({
      model: "beta",
      costUsd: 0,
      status: 402,
      ok: false,
    });
    // gamma: 3 requests, cost 1 total, all ok, tokens 3
    addLog({ model: "gamma", costUsd: 1, inputTokens: 1, outputTokens: 0 });
    addLog({ model: "gamma", costUsd: 0 });
    addLog({ model: "gamma", costUsd: 0, inputTokens: 2, outputTokens: 0 });
    // delta: cost 0, one 403 block
    addLog({ model: "delta", costUsd: 0, status: 403, ok: false });
    // Admin self-test rows are excluded from analytics.
    addLog({
      model: "ignored",
      costUsd: 999,
      path: "/admin/test",
      status: 200,
      ok: true,
    });
  });

  test("group_by=model sums cost/tokens, counts blocks, sorts by cost then requests", async () => {
    const res = await fetchBreakdown("?group_by=model&hours=24");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.group_by).toBe("model");
    expect(res.body.hours).toBe(24);
    expect(res.body.blocked).toEqual({ budget: 1, policy: 1 });

    const rows = res.body.rows as any[];
    expect(rows.map((row) => row.group)).toEqual([
      "alpha",
      "gamma",
      "beta",
      "delta",
    ]);

    const byGroup = new Map(rows.map((row) => [row.group, row]));
    expect(byGroup.get("alpha")).toMatchObject({
      requests: 1,
      errors: 0,
      cost_usd: 5,
      total_tokens: 100,
      blocked_402: 0,
      blocked_403: 0,
      success_rate: 1,
    });
    expect(byGroup.get("gamma")).toMatchObject({
      requests: 3,
      errors: 0,
      total_tokens: 3,
      success_rate: 1,
    });
    expect(byGroup.get("gamma").cost_usd).toBeCloseTo(1, 6);
    expect(byGroup.get("beta")).toMatchObject({
      requests: 2,
      errors: 1,
      total_tokens: 10,
      blocked_402: 1,
      blocked_403: 0,
      success_rate: 0.5,
    });
    expect(byGroup.get("beta").cost_usd).toBeCloseTo(1, 6);
    expect(byGroup.get("delta")).toMatchObject({
      requests: 1,
      errors: 1,
      cost_usd: 0,
      blocked_402: 0,
      blocked_403: 1,
      success_rate: 0,
    });
  });

  test("group_by=key labels by key name and handles unknown keys", async () => {
    store.clearLogs();
    addLog({ keyId: "k1", keyName: "Key One", costUsd: 3, model: "m" });
    addLog({ keyId: "k1", keyName: "Key One", costUsd: 1, model: "m" });
    addLog({ keyId: "k2", keyName: "Key Two", costUsd: 2, model: "m" });
    addLog({ keyId: null, keyName: null, costUsd: 0.5, model: "m" });
    addLog({ keyId: "", keyName: "", costUsd: 0.25, model: "m" });

    const res = await fetchBreakdown("?group_by=key&hours=24");
    expect(res.status).toBe(200);
    const rows = res.body.rows as any[];
    expect(rows.map((row) => row.group)).toEqual([
      "Key One",
      "Key Two",
      "(unknown)",
    ]);
    expect(rows[0]).toMatchObject({ requests: 2, cost_usd: 4 });
    expect(rows[1]).toMatchObject({ requests: 1, cost_usd: 2 });
    // Two anonymous logs (null key_id and empty key_id) merge into one group.
    expect(rows[2]).toMatchObject({ requests: 2, cost_usd: 0.75 });
  });

  test("group_by=policy groups by policy name and maps null/empty to (unknown)", async () => {
    store.clearLogs();
    addLog({ policyName: "team-a", costUsd: 2, model: "m" });
    addLog({ policyName: "team-a", costUsd: 1, model: "m", status: 403, ok: false });
    addLog({ policyName: "team-b", costUsd: 1, model: "m" });
    addLog({ policyName: null, costUsd: 0.5, model: "m" });
    addLog({ policyName: "", costUsd: 0.25, model: "m" });

    const res = await fetchBreakdown("?group_by=policy&hours=24");
    expect(res.status).toBe(200);
    expect(res.body.group_by).toBe("policy");
    const rows = res.body.rows as any[];
    expect(rows.map((row) => row.group)).toEqual([
      "team-a",
      "team-b",
      "(unknown)",
    ]);
    expect(rows[0]).toMatchObject({
      requests: 2,
      errors: 1,
      cost_usd: 3,
      blocked_403: 1,
      success_rate: 0.5,
    });
    expect(rows[1]).toMatchObject({ requests: 1, cost_usd: 1 });
    expect(rows[2]).toMatchObject({ requests: 2, cost_usd: 0.75 });
    expect(res.body.blocked).toEqual({ budget: 0, policy: 1 });
  });

  test("hours bounds the time window", async () => {
    store.clearLogs();
    addLog({ model: "recent", costUsd: 1 });
    const twoDaysAgo = new Date(Date.now() - 48 * 3_600_000).toISOString();
    addLog({ model: "old", costUsd: 10, ts: twoDaysAgo });

    const lastHour = await fetchBreakdown("?hours=1&group_by=model");
    expect(lastHour.status).toBe(200);
    expect(lastHour.body.rows.map((row: any) => row.group)).toEqual(["recent"]);

    const lastWeek = await fetchBreakdown("?hours=168&group_by=model");
    expect(lastWeek.body.rows.map((row: any) => row.group)).toEqual([
      "old",
      "recent",
    ]);

    const maxWindow = await fetchBreakdown("?hours=720&group_by=model");
    expect(maxWindow.status).toBe(200);
    expect(maxWindow.body.hours).toBe(720);
  });
});
