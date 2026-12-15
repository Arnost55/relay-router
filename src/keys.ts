import { db } from "./db";

export type KeyScope = "inference" | "admin";

export interface ResolvedAuthOidc {
  sub: string;
  email?: string;
  groups: string[];
}

export interface ResolvedAuth {
  id: string;
  name: string;
  scope: KeyScope;
  allowedModels: string[];
  /** Deny globs always win over the allow-list (OIDC policies). */
  deniedModels?: string[];
  isMaster: boolean;
  budgetUsd: number;
  budgetPeriod: string;
  oidc?: ResolvedAuthOidc;
  oidcPolicy?: string;
}

interface ApiKeyRow {
  id: string;
  name: string;
  prefix: string;
  hash: string;
  scope: string;
  allowed_models: string;
  denied_models: string;
  budget_usd: number;
  budget_period: string;
  expires_at: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface PublicApiKey {
  id: string;
  name: string;
  prefix: string;
  scope: string;
  allowed_models: string[];
  denied_models: string[];
  budget_usd: number;
  budget_period: string;
  expires_at: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  status: "active" | "revoked" | "expired";
}

function hashSecret(secret: string): string {
  return new Bun.CryptoHasher("sha256").update(secret).digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function parseModels(raw: string): string[] {
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value)
      ? value.filter((v): v is string => typeof v === "string")
      : [];
  } catch {
    return [];
  }
}

const globRegexCache = new Map<string, RegExp>();

export function globToRegex(glob: string): RegExp {
  const key = glob.toLowerCase();
  let regex = globRegexCache.get(key);
  if (regex) return regex;
  const escaped = key
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  regex = new RegExp(`^${escaped}$`);
  globRegexCache.set(key, regex);
  return regex;
}

const MAX_KEY_CACHE = 512;
const prefixCache = new Map<string, ApiKeyRow[]>();

function invalidateKeyCache(): void {
  prefixCache.clear();
}

/** Empty allow-list means "all models"; otherwise glob match on slug or upstream id. */
export function matchesAnyModel(model: string, patterns: string[]): boolean {
  if (!patterns.length) return true;
  const value = model.toLowerCase();
  return patterns.some((pattern) => globToRegex(pattern).test(value));
}

function statusFor(row: ApiKeyRow): PublicApiKey["status"] {
  if (row.revoked_at) return "revoked";
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
    return "expired";
  }
  return "active";
}

function toPublic(row: ApiKeyRow): PublicApiKey {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scope: row.scope,
    allowed_models: parseModels(row.allowed_models),
    denied_models: parseModels(row.denied_models ?? "[]"),
    budget_usd: row.budget_usd ?? 0,
    budget_period: row.budget_period ?? "monthly",
    expires_at: row.expires_at,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at,
    status: statusFor(row),
  };
}

export interface CreateKeyInput {
  name: string;
  scope?: string;
  allowedModels?: string[];
  deniedModels?: string[];
  expiresAt?: string | null;
  budgetUsd?: number;
  budgetPeriod?: string;
}

export function createApiKey(input: CreateKeyInput): {
  secret: string;
  key: PublicApiKey;
} {
  const name = (input.name || "").trim() || "Untitled key";
  const scope: KeyScope = input.scope === "admin" ? "admin" : "inference";
  const models = (input.allowedModels ?? [])
    .map((m) => m.trim())
    .filter(Boolean);
  const deniedModels = (input.deniedModels ?? [])
    .map((m) => m.trim())
    .filter(Boolean);
  const secret = `sk-relay-${crypto.randomUUID().replace(/-/g, "")}`;
  const prefix = secret.slice(0, 20);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const budgetUsd = Number(input.budgetUsd ?? 0);
  const budgetPeriod = ["monthly", "daily", "total"].includes(
    String(input.budgetPeriod),
  )
    ? String(input.budgetPeriod)
    : "monthly";

  db.run(
    `INSERT INTO api_keys
       (id, name, prefix, hash, scope, allowed_models, denied_models, budget_usd, budget_period, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      name,
      prefix,
      hashSecret(secret),
      scope,
      JSON.stringify(models),
      JSON.stringify(deniedModels),
      Number.isFinite(budgetUsd) && budgetUsd > 0 ? budgetUsd : 0,
      budgetPeriod,
      input.expiresAt ?? null,
      now,
    ],
  );

  const row = db
    .query<ApiKeyRow, [string]>("SELECT * FROM api_keys WHERE id = ?")
    .get(id)!;
  invalidateKeyCache();
  return { secret, key: toPublic(row) };
}

export function listApiKeys(): PublicApiKey[] {
  return db
    .query<ApiKeyRow, []>("SELECT * FROM api_keys ORDER BY created_at DESC")
    .all()
    .map(toPublic);
}

export function revokeApiKey(id: string): boolean {
  const result = db.run(
    "UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
    [new Date().toISOString(), id],
  );
  if (result.changes > 0) invalidateKeyCache();
  return result.changes > 0;
}

/** Resolve a presented client secret to a key record, or null if invalid. */
export function resolveApiKey(secret: string): ResolvedAuth | null {
  if (!secret || secret.length < 12) return null;
  const prefix = secret.slice(0, 20);
  let rows = prefixCache.get(prefix);
  if (!rows) {
    rows = db
      .query<ApiKeyRow, [string]>(
        "SELECT * FROM api_keys WHERE prefix = ? AND revoked_at IS NULL",
      )
      .all(prefix);
    if (prefixCache.size >= MAX_KEY_CACHE) prefixCache.clear();
    prefixCache.set(prefix, rows);
  }

  const presented = hashSecret(secret);
  const row = rows.find((r) => safeEqual(r.hash, presented));
  if (!row) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
    return null;
  }

  // Throttle last-used writes to at most once per 30s per key.
  const last = row.last_used_at ? new Date(row.last_used_at).getTime() : 0;
  if (Date.now() - last > 30_000) {
    try {
      const now = new Date().toISOString();
      db.run("UPDATE api_keys SET last_used_at = ? WHERE id = ?", [now, row.id]);
      row.last_used_at = now; // keep the cached row's throttle accurate
    } catch {
      /* ignore */
    }
  }

  return {
    id: row.id,
    name: row.name,
    scope: row.scope === "admin" ? "admin" : "inference",
    allowedModels: parseModels(row.allowed_models),
    deniedModels: parseModels(row.denied_models ?? "[]"),
    isMaster: false,
    budgetUsd: row.budget_usd ?? 0,
    budgetPeriod: row.budget_period ?? "monthly",
  };
}

export function updateApiKeyBudget(
  id: string,
  budgetUsd: number,
  period: string,
): boolean {
  const value = Number(budgetUsd);
  const budgetPeriod = ["monthly", "daily", "total"].includes(period)
    ? period
    : "monthly";
  const result = db.run(
    "UPDATE api_keys SET budget_usd = ?, budget_period = ? WHERE id = ? AND revoked_at IS NULL",
    [Number.isFinite(value) && value > 0 ? value : 0, budgetPeriod, id],
  );
  if (result.changes > 0) invalidateKeyCache();
  return result.changes > 0;
}

export interface BudgetStatus {
  over: boolean;
  spent: number;
  budget: number;
  period: string;
}

function periodStart(period: string): string {
  const now = new Date();
  if (period === "daily") {
    return new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    ).toISOString();
  }
  if (period === "total") return "1970-01-01T00:00:00.000Z";
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
  ).toISOString();
}

const BUDGET_CACHE_TTL_MS = 5000;
interface BudgetSpendEntry {
  spent: number;
  expiresAt: number;
}
const budgetCache = new Map<string, Map<string, BudgetSpendEntry>>();

/**
 * Incrementally update cached budget spend when a request log is inserted so
 * the short-TTL cache never serves stale spend for an active key.
 */
export function recordKeySpend(
  keyId: string | null | undefined,
  costUsd: number,
): void {
  if (!keyId) return;
  const entries = budgetCache.get(keyId);
  if (!entries) return;
  const delta = Number.isFinite(costUsd) ? costUsd : 0;
  if (!delta) return;
  for (const entry of entries.values()) entry.spent += delta;
}

/** Drop cached budget spend (all keys, or one key) after log removal. */
export function invalidateBudgetCache(keyId?: string): void {
  if (keyId === undefined) budgetCache.clear();
  else budgetCache.delete(keyId);
}

/** Returns budget status for a client key, or null when unlimited/master. */
export function checkBudget(auth: ResolvedAuth): BudgetStatus | null {
  if (auth.isMaster || !auth.budgetUsd || auth.budgetUsd <= 0) return null;
  const since = periodStart(auth.budgetPeriod);
  const now = Date.now();
  let byPeriod = budgetCache.get(auth.id);
  if (!byPeriod) {
    byPeriod = new Map();
    budgetCache.set(auth.id, byPeriod);
  }
  const cached = byPeriod.get(since);
  let spent: number;
  if (cached && now < cached.expiresAt) {
    spent = cached.spent;
  } else {
    const row = db
      .query<{ spent: number | null }, [string, string]>(
        "SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM logs WHERE key_id = ? AND ts >= ?",
      )
      .get(auth.id, since);
    spent = row?.spent ?? 0;
    if (byPeriod.size > 4) byPeriod.clear();
    byPeriod.set(since, { spent, expiresAt: now + BUDGET_CACHE_TTL_MS });
  }
  return {
    over: spent >= auth.budgetUsd,
    spent,
    budget: auth.budgetUsd,
    period: auth.budgetPeriod,
  };
}
