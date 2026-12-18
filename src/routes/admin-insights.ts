import { Hono } from "hono";
import { adminAuth } from "../auth";
import { db } from "../db";
import { buildOnboardingStatus } from "../onboarding";
import { getLogMaintenanceEpoch } from "../store";

/**
 * Admin insights routes, mounted by the parent app at `/admin`:
 *   GET /admin/onboarding
 *   GET /admin/stats/breakdown?hours=24&group_by=model
 */
export const adminInsights = new Hono();

adminInsights.use("*", adminAuth);

adminInsights.get("/onboarding", async (c) => {
  const onboarding = await buildOnboardingStatus();
  return c.json({ ok: true, onboarding });
});

export type BreakdownGroupBy = "key" | "policy" | "model";

const BREAKDOWN_GROUPS: ReadonlySet<string> = new Set([
  "key",
  "policy",
  "model",
]);

const MAX_BREAKDOWN_HOURS = 720;
const MAX_BREAKDOWN_ROWS = 100;
const BREAKDOWN_CACHE_MS = 5000;
const breakdownCache = new Map<
  string,
  { at: number; value: Record<string, unknown> }
>();

export interface BreakdownRow {
  group: string;
  requests: number;
  errors: number;
  cost_usd: number;
  total_tokens: number;
  blocked_402: number;
  blocked_403: number;
  success_rate: number;
}

function parseBreakdownHours(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return 24;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 1 || value > MAX_BREAKDOWN_HOURS) {
    return null;
  }
  return value;
}

interface RawBreakdownRow {
  grp: string | null;
  requests: number;
  errors: number;
  cost_usd: number | null;
  total_tokens: number | null;
  blocked_402: number;
  blocked_403: number;
}

function groupSql(groupBy: BreakdownGroupBy): {
  labelExpr: string;
  groupByExpr: string;
} {
  if (groupBy === "key") {
    // Group by key id so two keys sharing a display name never merge; label
    // prefers the recorded key name, then the id, then "(unknown)".
    return {
      labelExpr:
        "COALESCE(NULLIF(MAX(key_name), ''), NULLIF(MAX(key_id), ''), '(unknown)')",
      // Normalize NULL and '' key ids into one unknown bucket.
      groupByExpr: "COALESCE(key_id, '')",
    };
  }
  if (groupBy === "policy") {
    return {
      labelExpr: "COALESCE(NULLIF(policy_name, ''), '(unknown)')",
      groupByExpr: "COALESCE(NULLIF(policy_name, ''), '(unknown)')",
    };
  }
  return {
    labelExpr: "COALESCE(NULLIF(model, ''), '(unknown)')",
    groupByExpr: "COALESCE(NULLIF(model, ''), '(unknown)')",
  };
}

adminInsights.get("/stats/breakdown", (c) => {
  const hours = parseBreakdownHours(c.req.query("hours"));
  if (hours === null) {
    return c.json(
      {
        error: {
          message: `hours must be an integer between 1 and ${MAX_BREAKDOWN_HOURS}`,
        },
      },
      400,
    );
  }

  const rawGroupBy = c.req.query("group_by");
  const groupBy = (rawGroupBy === undefined || rawGroupBy === ""
    ? "model"
    : rawGroupBy) as BreakdownGroupBy;
  if (!BREAKDOWN_GROUPS.has(groupBy)) {
    return c.json(
      {
        error: {
          message: 'group_by must be one of "key", "policy", or "model"',
        },
      },
      400,
    );
  }

  const cacheKey = `${hours}:${groupBy}:${getLogMaintenanceEpoch()}`;
  const cached = breakdownCache.get(cacheKey);
  if (cached && Date.now() - cached.at < BREAKDOWN_CACHE_MS) {
    return c.json(cached.value);
  }

  const cutoff = new Date(Date.now() - hours * 3_600_000).toISOString();
  const { labelExpr, groupByExpr } = groupSql(groupBy);

  // Bounded window (max 720h) driven by idx_logs_ts; excludes the admin
  // self-test path just like the rest of the stats endpoints.
  const rawRows = db
    .query<RawBreakdownRow, [string, number]>(
      `SELECT ${labelExpr} AS grp,
              COUNT(*) AS requests,
              COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS errors,
              COALESCE(SUM(cost_usd), 0) AS cost_usd,
              COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
              COALESCE(SUM(CASE WHEN status = 402 THEN 1 ELSE 0 END), 0) AS blocked_402,
              COALESCE(SUM(CASE WHEN status = 403 THEN 1 ELSE 0 END), 0) AS blocked_403
       FROM logs
       WHERE ts >= ? AND path <> '/admin/test'
       GROUP BY ${groupByExpr}
       ORDER BY cost_usd DESC, requests DESC, grp ASC
       LIMIT ?`,
    )
    .all(cutoff, MAX_BREAKDOWN_ROWS);
  const rows: BreakdownRow[] = rawRows.map((row) => {
    const requests = Number(row.requests) || 0;
    const errors = Number(row.errors) || 0;
    return {
      group: row.grp || "(unknown)",
      requests,
      errors,
      cost_usd: Number(row.cost_usd) || 0,
      total_tokens: Number(row.total_tokens) || 0,
      blocked_402: Number(row.blocked_402) || 0,
      blocked_403: Number(row.blocked_403) || 0,
      success_rate: requests ? (requests - errors) / requests : 0,
    };
  });

  const blocked = db
    .query<
      {
        budget: number;
        policy: number;
      },
      [string]
    >(
      `SELECT COALESCE(SUM(CASE WHEN status = 402 THEN 1 ELSE 0 END), 0) AS budget,
              COALESCE(SUM(CASE WHEN status = 403 THEN 1 ELSE 0 END), 0) AS policy
       FROM logs
       WHERE ts >= ? AND path <> '/admin/test'`,
    )
    .get(cutoff);

  const payload = {
    ok: true,
    hours,
    group_by: groupBy,
    since: cutoff,
    rows,
    blocked: {
      budget: Number(blocked?.budget) || 0,
      policy: Number(blocked?.policy) || 0,
    },
  };
  breakdownCache.set(cacheKey, { at: Date.now(), value: payload });
  return c.json(payload);
});
