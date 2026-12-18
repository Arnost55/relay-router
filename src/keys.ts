import { db } from "./db";
import { timingSafeEqualString } from "./constant-time";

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
  /** Per-key requests-per-minute limit (0 = use global RATE_LIMIT_RPM). */
  rpm?: number;
  /** Whether this credential may read gateway-managed configuration. */
  configDelivery: boolean;
  oidc?: ResolvedAuthOidc;
  oidcPolicy?: string;
  /** Local Relay account ID when the principal maps to a local user. */
  localUserId?: string;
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
  config_delivery: number | null;
  rpm: number | null;
  expires_at: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  local_user_id?: string | null;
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
  config_delivery: boolean;
  rpm: number;
  expires_at: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  status: "active" | "revoked" | "expired";
}

function hashSecret(secret: string): string {
  return new Bun.CryptoHasher("sha256").update(secret).digest("hex");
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
const KEY_CACHE_TTL_MS = 30_000;
interface PrefixCacheEntry {
  rows: ApiKeyRow[];
  expiresAt: number;
}
const prefixCache = new Map<string, PrefixCacheEntry>();

export function invalidateKeyCache(): void {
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
    config_delivery: Boolean(row.config_delivery),
    rpm: row.rpm ?? 0,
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
  configDelivery?: boolean;
  rpm?: number;
  localUserId?: string | null;
}

const MAX_RPM = 1_000_000;
const MAX_MODEL_PATTERNS = 500;
const MAX_MODEL_PATTERN_LENGTH = 256;
const MAX_KEY_NAME_LENGTH = 120;
const BUDGET_PERIODS = ["monthly", "daily", "total"];

export class ApiKeyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiKeyValidationError";
  }
}

function validateRpm(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_RPM
  ) {
    throw new ApiKeyValidationError(
      `rpm must be an integer between 0 and ${MAX_RPM}`,
    );
  }
  return value;
}

function validateModelPatterns(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) {
    throw new ApiKeyValidationError(`${label} must be an array of strings`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new ApiKeyValidationError(`${label} must be an array of strings`);
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_MODEL_PATTERN_LENGTH) {
      throw new ApiKeyValidationError(
        `${label} entries must be at most ${MAX_MODEL_PATTERN_LENGTH} characters`,
      );
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  if (out.length > MAX_MODEL_PATTERNS) {
    throw new ApiKeyValidationError(
      `${label} must contain at most ${MAX_MODEL_PATTERNS} entries`,
    );
  }
  return out;
}

function validateKeyName(value: unknown): string {
  if (typeof value !== "string") {
    throw new ApiKeyValidationError("name must be a non-empty string");
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new ApiKeyValidationError("name must be a non-empty string");
  }
  if (trimmed.length > MAX_KEY_NAME_LENGTH) {
    throw new ApiKeyValidationError(
      `name must be at most ${MAX_KEY_NAME_LENGTH} characters`,
    );
  }
  return trimmed;
}

function validateExpiresAt(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !value.trim()) {
    throw new ApiKeyValidationError(
      "expiresAt must be null or a valid ISO date string",
    );
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new ApiKeyValidationError(
      "expiresAt must be null or a valid ISO date string",
    );
  }
  return new Date(parsed).toISOString();
}

function validateBudgetUsd(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new ApiKeyValidationError("budgetUsd must be a non-negative number");
  }
  return value > 0 ? value : 0;
}

function validateBudgetPeriod(value: unknown): string {
  if (typeof value !== "string" || !BUDGET_PERIODS.includes(value)) {
    throw new ApiKeyValidationError(
      "budgetPeriod must be monthly, daily, or total",
    );
  }
  return value;
}

function sanitizeCreateRpm(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_RPM
  ) {
    return 0;
  }
  return value;
}

export function createApiKey(input: CreateKeyInput): {
  secret: string;
  key: PublicApiKey;
} {
  const name = (input.name || "").trim() || "Untitled key";
  const scope: KeyScope = input.scope === "admin" ? "admin" : "inference";
  const models = [
    ...new Set((input.allowedModels ?? []).map((m) => m.trim()).filter(Boolean)),
  ];
  const deniedModels = [
    ...new Set((input.deniedModels ?? []).map((m) => m.trim()).filter(Boolean)),
  ];
  const secret = `sk-relay-${crypto.randomUUID().replace(/-/g, "")}`;
  const prefix = secret.slice(0, 20);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const budgetUsd = Number(input.budgetUsd ?? 0);
  const budgetPeriod = BUDGET_PERIODS.includes(String(input.budgetPeriod))
    ? String(input.budgetPeriod)
    : "monthly";
  const rpm = sanitizeCreateRpm(input.rpm);

  db.run(
    `INSERT INTO api_keys
       (id, name, prefix, hash, scope, allowed_models, denied_models, budget_usd, budget_period, config_delivery, rpm, expires_at, created_at, local_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      input.configDelivery ? 1 : 0,
      rpm,
      input.expiresAt ?? null,
      now,
      input.localUserId ?? null,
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
  const nowMs = Date.now();
  let entry = prefixCache.get(prefix);
  if (!entry || entry.expiresAt <= nowMs) {
    const rows = db
      .query<ApiKeyRow, [string]>(
        "SELECT * FROM api_keys WHERE prefix = ? AND revoked_at IS NULL",
      )
      .all(prefix);
    if (prefixCache.size >= MAX_KEY_CACHE) {
      const oldest = prefixCache.keys().next().value;
      if (oldest !== undefined) prefixCache.delete(oldest);
    }
    entry = { rows, expiresAt: nowMs + KEY_CACHE_TTL_MS };
    prefixCache.set(prefix, entry);
  }
  const rows = entry.rows;

  const presented = hashSecret(secret);
  const row = rows.find((r) => timingSafeEqualString(r.hash, presented));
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
    rpm: row.rpm ?? 0,
    configDelivery: Boolean(row.config_delivery),
    ...(row.local_user_id ? { localUserId: row.local_user_id } : {}),
  };
}

export function setApiKeyConfigDelivery(id: string, enabled: boolean): boolean {
  const result = db.run(
    "UPDATE api_keys SET config_delivery = ? WHERE id = ?",
    [enabled ? 1 : 0, id],
  );
  if (result.changes > 0) invalidateKeyCache();
  return result.changes > 0;
}

export function updateApiKeyBudget(
  id: string,
  budgetUsd: number,
  period: string,
): boolean {
  const value = Number(budgetUsd);
  const budgetPeriod = BUDGET_PERIODS.includes(period) ? period : "monthly";
  const result = db.run(
    "UPDATE api_keys SET budget_usd = ?, budget_period = ? WHERE id = ? AND revoked_at IS NULL",
    [Number.isFinite(value) && value > 0 ? value : 0, budgetPeriod, id],
  );
  if (result.changes > 0) {
    invalidateKeyCache();
    invalidateBudgetCache(id);
  }
  return result.changes > 0;
}

export interface UpdateKeyInput {
  name?: string;
  allowedModels?: string[];
  deniedModels?: string[];
  expiresAt?: string | null;
  configDelivery?: boolean;
  budgetUsd?: number;
  budgetPeriod?: string;
  rpm?: number;
}

/**
 * Validate and apply a partial update to a non-revoked key. Throws
 * ApiKeyValidationError for malformed input; returns null if the key does not
 * exist or has been revoked.
 */
export function updateApiKey(
  id: string,
  input: UpdateKeyInput,
): PublicApiKey | null {
  if (!input || typeof input !== "object") {
    throw new ApiKeyValidationError("invalid update body");
  }
  const existing = db
    .query<ApiKeyRow, [string]>(
      "SELECT * FROM api_keys WHERE id = ? AND revoked_at IS NULL",
    )
    .get(id);
  if (!existing) return null;

  const sets: string[] = [];
  const params: (string | number | null)[] = [];

  if (input.name !== undefined) {
    sets.push("name = ?");
    params.push(validateKeyName(input.name));
  }
  if (input.allowedModels !== undefined) {
    sets.push("allowed_models = ?");
    params.push(
      JSON.stringify(validateModelPatterns(input.allowedModels, "allowedModels")),
    );
  }
  if (input.deniedModels !== undefined) {
    sets.push("denied_models = ?");
    params.push(
      JSON.stringify(validateModelPatterns(input.deniedModels, "deniedModels")),
    );
  }
  if (input.expiresAt !== undefined) {
    sets.push("expires_at = ?");
    params.push(validateExpiresAt(input.expiresAt));
  }
  if (input.configDelivery !== undefined) {
    if (typeof input.configDelivery !== "boolean") {
      throw new ApiKeyValidationError("configDelivery must be a boolean");
    }
    sets.push("config_delivery = ?");
    params.push(input.configDelivery ? 1 : 0);
  }
  if (input.budgetUsd !== undefined) {
    sets.push("budget_usd = ?");
    params.push(validateBudgetUsd(input.budgetUsd));
  }
  if (input.budgetPeriod !== undefined) {
    sets.push("budget_period = ?");
    params.push(validateBudgetPeriod(input.budgetPeriod));
  }
  if (input.rpm !== undefined) {
    sets.push("rpm = ?");
    params.push(validateRpm(input.rpm));
  }

  if (sets.length > 0) {
    db.run(`UPDATE api_keys SET ${sets.join(", ")} WHERE id = ?`, [
      ...params,
      id,
    ]);
    invalidateKeyCache();
    invalidateBudgetCache(id);
  }

  const row = db
    .query<ApiKeyRow, [string]>("SELECT * FROM api_keys WHERE id = ?")
    .get(id);
  return row ? toPublic(row) : null;
}

/** Replace a non-revoked key's secret, returning the new secret exactly once. */
export function rotateApiKey(id: string): {
  secret: string;
  key: PublicApiKey;
} | null {
  const existing = db
    .query<ApiKeyRow, [string]>(
      "SELECT * FROM api_keys WHERE id = ? AND revoked_at IS NULL",
    )
    .get(id);
  if (!existing) return null;

  const secret = `sk-relay-${crypto.randomUUID().replace(/-/g, "")}`;
  const prefix = secret.slice(0, 20);
  db.run(
    "UPDATE api_keys SET prefix = ?, hash = ?, last_used_at = NULL WHERE id = ? AND revoked_at IS NULL",
    [prefix, hashSecret(secret), id],
  );
  invalidateKeyCache();

  const row = db
    .query<ApiKeyRow, [string]>("SELECT * FROM api_keys WHERE id = ?")
    .get(id);
  return row ? { secret, key: toPublic(row) } : null;
}

export interface BudgetStatus {
  over: boolean;
  spent: number;
  budget: number;
  period: string;
}

/** Ledger bucket for a budget period at a timestamp (UTC). */
export function budgetBucket(
  period: string,
  at: string | Date = new Date(),
): string {
  const iso = typeof at === "string" ? at : at.toISOString();
  if (period === "daily") return `daily:${iso.slice(0, 10)}`;
  if (period === "total") return "total";
  return `monthly:${iso.slice(0, 7)}`;
}

function currentBuckets(at: string | Date): Set<string> {
  return new Set([
    "total",
    budgetBucket("daily", at),
    budgetBucket("monthly", at),
  ]);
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
  ts: string | Date = new Date(),
): void {
  if (!keyId) return;
  const entries = budgetCache.get(keyId);
  if (!entries) return;
  const delta = Number.isFinite(costUsd) ? costUsd : 0;
  if (!delta) return;
  const buckets = currentBuckets(ts);
  for (const [bucket, entry] of entries) {
    if (buckets.has(bucket)) entry.spent += delta;
  }
}

/** Drop cached budget spend (all keys, or one key). */
export function invalidateBudgetCache(keyId?: string): void {
  if (keyId === undefined) budgetCache.clear();
  else budgetCache.delete(keyId);
}

/** Returns budget status for a client key, or null when unlimited/master. */
export function checkBudget(auth: ResolvedAuth): BudgetStatus | null {
  if (auth.isMaster || !auth.budgetUsd || auth.budgetUsd <= 0) return null;
  const bucket = budgetBucket(auth.budgetPeriod);
  const now = Date.now();
  let byBucket = budgetCache.get(auth.id);
  if (!byBucket) {
    byBucket = new Map();
    budgetCache.set(auth.id, byBucket);
  }
  const cached = byBucket.get(bucket);
  let spent: number;
  if (cached && now < cached.expiresAt) {
    spent = cached.spent;
  } else {
    // The durable ledger is the source of truth: pruning/clearing logs never
    // resets spend, and cache-token costs are included at insert time.
    const row = db
      .query<{ spent_usd: number | null }, [string, string]>(
        "SELECT spent_usd FROM key_spend_ledger WHERE key_id = ? AND bucket = ?",
      )
      .get(auth.id, bucket);
    spent = row?.spent_usd ?? 0;
    if (byBucket.size > 4) byBucket.clear();
    byBucket.set(bucket, { spent, expiresAt: now + BUDGET_CACHE_TTL_MS });
  }
  return {
    over: spent >= auth.budgetUsd,
    spent,
    budget: auth.budgetUsd,
    period: auth.budgetPeriod,
  };
}
