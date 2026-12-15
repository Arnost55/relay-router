import { beforeEach, describe, expect, test } from "bun:test";
import { config } from "../src/config";
import { db } from "../src/db";
import {
  budgetBucket,
  checkBudget,
  createApiKey,
  invalidateBudgetCache,
  revokeApiKey,
} from "../src/keys";
import * as store from "../src/store";

const MARKER_KEY = "spend_ledger_backfilled_v1";

function insertSpend(keyId: string, costUsd: number, model = "acme/ledger"): number {
  return store.insertLog({
    method: "POST",
    path: "/v1/messages",
    model,
    upstreamModel: model,
    provider: "ledger-mock",
    status: 200,
    ok: true,
    latencyMs: 5,
    stream: false,
    inputTokens: 10,
    outputTokens: 5,
    costUsd,
    keyId,
    keyName: "ledger key",
  });
}

function styleAuth(
  keyId: string,
  budgetUsd: number,
  budgetPeriod: string,
): Parameters<typeof checkBudget>[0] {
  return {
    id: keyId,
    name: "ledger key",
    scope: "inference",
    allowedModels: [],
    isMaster: false,
    budgetUsd,
    budgetPeriod,
    configDelivery: false,
  };
}

function ledgerRow(keyId: string, bucket: string): number {
  return (
    db
      .query<{ spent_usd: number }, [string, string]>(
        "SELECT spent_usd FROM key_spend_ledger WHERE key_id = ? AND bucket = ?",
      )
      .get(keyId, bucket)?.spent_usd ?? 0
  );
}

beforeEach(() => {
  store.clearLogs();
  db.run("DELETE FROM key_spend_ledger");
  invalidateBudgetCache();
});

describe("durable key spend ledger", () => {
  test("budgets survive clearLogs and ledger tracks total/daily/monthly buckets", () => {
    const created = createApiKey({
      name: "durable ledger",
      budgetUsd: 1,
      budgetPeriod: "total",
    });
    try {
      const keyId = created.key.id;
      const auth = styleAuth(keyId, 1, "total");
      expect(checkBudget(auth)?.spent).toBe(0);

      insertSpend(keyId, 0.6);
      expect(checkBudget(auth)?.spent).toBeCloseTo(0.6, 10);
      expect(checkBudget(auth)?.over).toBe(false);

      // Cache warm; insertLog must still update it.
      insertSpend(keyId, 0.6);
      const over = checkBudget(auth)!;
      expect(over.spent).toBeCloseTo(1.2, 10);
      expect(over.over).toBe(true);

      // All three UTC buckets are written at insert time.
      expect(ledgerRow(keyId, "total")).toBeCloseTo(1.2, 10);
      expect(ledgerRow(keyId, budgetBucket("daily"))).toBeCloseTo(1.2, 10);
      expect(ledgerRow(keyId, budgetBucket("monthly"))).toBeCloseTo(1.2, 10);

      // Clearing logs must not reset durable spend (cache cleared too).
      store.clearLogs();
      const durable = checkBudget(auth)!;
      expect(durable.spent).toBeCloseTo(1.2, 10);
      expect(durable.over).toBe(true);
      expect(ledgerRow(keyId, "total")).toBeCloseTo(1.2, 10);

      // Daily and monthly periods also read durable ledger spend.
      expect(checkBudget(styleAuth(keyId, 1, "daily"))?.spent).toBeCloseTo(1.2, 10);
      expect(checkBudget(styleAuth(keyId, 1, "monthly"))?.spent).toBeCloseTo(
        1.2,
        10,
      );
    } finally {
      revokeApiKey(created.key.id);
    }
  });

  test("pruneLogs does not reset budget spend", () => {
    const created = createApiKey({
      name: "prune ledger",
      budgetUsd: 0.5,
      budgetPeriod: "total",
    });
    const original = {
      logRetentionDays: config.logRetentionDays,
      logMaxRows: config.logMaxRows,
      auditMaxRows: config.auditMaxRows,
    };
    try {
      const keyId = created.key.id;
      insertSpend(keyId, 0.3, "cap-a");
      insertSpend(keyId, 0.3, "cap-b");
      const auth = styleAuth(keyId, 0.5, "total");
      expect(checkBudget(auth)?.over).toBe(true);

      Object.assign(config, {
        logRetentionDays: 0,
        logMaxRows: 1,
        auditMaxRows: 0,
      });
      expect(store.pruneLogs()).toBe(1);
      expect(
        db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM logs").get()?.c,
      ).toBe(1);

      const after = checkBudget(auth)!;
      expect(after.spent).toBeCloseTo(0.6, 10);
      expect(after.over).toBe(true);
      expect(ledgerRow(keyId, "total")).toBeCloseTo(0.6, 10);
    } finally {
      Object.assign(config, original);
      revokeApiKey(created.key.id);
    }
  });

  test("backfillKeySpendLedger aggregates historical logs once and is idempotent", () => {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const currentMonth = now.toISOString().slice(0, 7);
    const prevMonthDate = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15, 12),
    ).toISOString();
    const prevMonth = prevMonthDate.slice(0, 7);
    const created = createApiKey({
      name: "backfill ledger",
      budgetUsd: 100,
      budgetPeriod: "total",
    });
    try {
      const keyId = created.key.id;
      db.run("DELETE FROM settings WHERE key = ?", [MARKER_KEY]);
      db.run("DELETE FROM key_spend_ledger");

      const rawLog = (ts: string, costUsd: number) => {
        db.run(
          `INSERT INTO logs
             (ts, method, path, model, provider, status, ok, latency_ms, stream, input_tokens, output_tokens, cost_usd, key_id)
           VALUES (?, 'POST', '/v1/messages', 'm', 'p', 200, 1, 1, 0, 1, 1, ?, ?)`,
          [ts, costUsd, keyId],
        );
      };
      const todayTs = `${today}T10:00:00.000Z`;
      rawLog(todayTs, 0.25);
      rawLog(todayTs, 0.5);
      rawLog(prevMonthDate, 0.75);
      // Logs without a key or without cost must not contribute.
      db.run(
        `INSERT INTO logs
           (ts, method, path, model, provider, status, ok, latency_ms, stream, input_tokens, output_tokens, cost_usd, key_id)
         VALUES (?, 'POST', '/v1/messages', 'm', 'p', 200, 1, 1, 0, 1, 1, 5, NULL)`,
        [todayTs],
      );

      // Startup marker was set on an empty DB; backfill runs once when absent.
      expect(store.backfillKeySpendLedger()).toBe(true);
      expect(ledgerRow(keyId, "total")).toBeCloseTo(1.5, 10);
      expect(ledgerRow(keyId, `daily:${today}`)).toBeCloseTo(0.75, 10);
      expect(ledgerRow(keyId, `monthly:${currentMonth}`)).toBeCloseTo(0.75, 10);
      expect(ledgerRow(keyId, `monthly:${prevMonth}`)).toBeCloseTo(0.75, 10);

      expect(checkBudget(styleAuth(keyId, 100, "total"))?.spent).toBeCloseTo(
        1.5,
        10,
      );
      expect(checkBudget(styleAuth(keyId, 100, "daily"))?.spent).toBeCloseTo(
        0.75,
        10,
      );
      expect(checkBudget(styleAuth(keyId, 100, "monthly"))?.spent).toBeCloseTo(
        0.75,
        10,
      );

      // Marker prevents double counting on a second startup.
      expect(store.backfillKeySpendLedger()).toBe(false);
      expect(ledgerRow(keyId, "total")).toBeCloseTo(1.5, 10);

      // Even if the marker is missing, rebuild replaces rather than adds.
      db.run("DELETE FROM settings WHERE key = ?", [MARKER_KEY]);
      expect(store.backfillKeySpendLedger()).toBe(true);
      expect(ledgerRow(keyId, "total")).toBeCloseTo(1.5, 10);
    } finally {
      revokeApiKey(created.key.id);
    }
  });
});
