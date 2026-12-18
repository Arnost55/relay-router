/**
 * Schema, configuration and persistence helpers for Relay's built-in
 * OpenID Connect Provider (users, groups, roles, invites, waitlist, OIDC
 * clients, authorization requests/codes, refresh tokens, local sessions and
 * provider signing keys).
 *
 * Uses the synchronous `db` facade (`query(...).get/all`, `run`, `exec`) with
 * portable SQL so it works against both SQLite and the PostgreSQL adapter.
 * Schema init runs once at module import.
 */

import { db } from "./db";
import { getSetting, setSetting } from "./store";
import { hashToken, randomToken } from "./oidc-provider-crypto";

const isPostgres = (db as any).dialect === "postgres";

function queryAll<T>(sql: string, params: unknown[] = []): T[] {
  return (db as any).query(sql).all(...params) as T[];
}

function queryGet<T>(sql: string, params: unknown[] = []): T | null {
  const row = (db as any).query(sql).get(...params) as T | undefined;
  return row ?? null;
}

function execRun(sql: string, params: unknown[] = []): number {
  const result = (db as any).run(sql, params);
  return Number(result?.changes ?? 0);
}

function execSql(sql: string): void {
  (db as any).exec(sql);
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

const SCHEMA_SQLITE = `
CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  admin INTEGER NOT NULL DEFAULT 0,
  permissions TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  username TEXT,
  display_name TEXT,
  password_hash TEXT NOT NULL,
  role_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT,
  totp_secret TEXT,
  totp_pending_secret TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  totp_last_used_step INTEGER NOT NULL DEFAULT 0,
  totp_enabled_at TEXT
);
CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_groups (
  user_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  PRIMARY KEY (user_id, group_id)
);
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  email TEXT,
  role_id TEXT,
  group_ids TEXT NOT NULL DEFAULT '[]',
  created_by TEXT,
  expires_at TEXT,
  max_uses INTEGER NOT NULL DEFAULT 1,
  used_count INTEGER NOT NULL DEFAULT 0,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS waitlist_entries (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  invite_id TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT
);
CREATE TABLE IF NOT EXISTS oidc_clients (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  client_secret_hash TEXT,
  confidential INTEGER NOT NULL DEFAULT 0,
  redirect_uris TEXT NOT NULL DEFAULT '[]',
  post_logout_redirect_uris TEXT NOT NULL DEFAULT '[]',
  scopes TEXT NOT NULL DEFAULT 'openid profile email groups offline_access',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS oidc_authorization_requests (
  id TEXT PRIMARY KEY,
  client_id TEXT,
  redirect_uri TEXT,
  scope TEXT,
  state TEXT,
  nonce TEXT,
  code_challenge TEXT,
  code_challenge_method TEXT,
  user_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS oidc_authorization_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scope TEXT NOT NULL,
  nonce TEXT,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS oidc_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  family_expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT
);
CREATE TABLE IF NOT EXISTS oidc_provider_keys (
  kid TEXT PRIMARY KEY,
  alg TEXT NOT NULL,
  public_jwk TEXT NOT NULL,
  private_jwk_encrypted TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL,
  ip TEXT
);
CREATE TABLE IF NOT EXISTS user_recovery_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (user_id, code_hash)
);
CREATE TABLE IF NOT EXISTS two_factor_challenges (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  return_to TEXT,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT
);
CREATE TABLE IF NOT EXISTS user_sync_profiles (
  user_id TEXT PRIMARY KEY,
  instructions TEXT NOT NULL DEFAULT '',
  connectors TEXT NOT NULL DEFAULT '[]',
  skills TEXT NOT NULL DEFAULT '[]',
  memories TEXT NOT NULL DEFAULT '[]',
  auto_capture INTEGER NOT NULL DEFAULT 1,
  captured_tool_ids TEXT NOT NULL DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oidc_users_role ON users(role_id);
CREATE INDEX IF NOT EXISTS idx_oidc_usergroups_group ON user_groups(group_id);
CREATE INDEX IF NOT EXISTS idx_oidc_auth_req_expires ON oidc_authorization_requests(expires_at);
CREATE INDEX IF NOT EXISTS idx_oidc_auth_codes_client ON oidc_authorization_codes(client_id);
CREATE INDEX IF NOT EXISTS idx_oidc_refresh_family ON oidc_refresh_tokens(family_id);
CREATE INDEX IF NOT EXISTS idx_oidc_sessions_user ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_oidc_reset_tokens_user ON password_reset_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_oidc_reset_tokens_expires ON password_reset_tokens(expires_at);
CREATE INDEX IF NOT EXISTS idx_oidc_recovery_user ON user_recovery_codes(user_id);
CREATE INDEX IF NOT EXISTS idx_oidc_2fa_challenge_user ON two_factor_challenges(user_id);
CREATE INDEX IF NOT EXISTS idx_oidc_2fa_challenge_expires ON two_factor_challenges(expires_at);
`;

// PostgreSQL DDL: identical portable types (TEXT / INTEGER flags, no
// AUTOINCREMENT, no SQLite-only syntax). Kept separate so dialect-specific
// adjustments can be made without touching SQLite.
const SCHEMA_POSTGRES = `
CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  admin INTEGER NOT NULL DEFAULT 0,
  permissions TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  username TEXT,
  display_name TEXT,
  password_hash TEXT NOT NULL,
  role_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT,
  totp_secret TEXT,
  totp_pending_secret TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  totp_last_used_step INTEGER NOT NULL DEFAULT 0,
  totp_enabled_at TEXT
);
CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_groups (
  user_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  PRIMARY KEY (user_id, group_id)
);
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  email TEXT,
  role_id TEXT,
  group_ids TEXT NOT NULL DEFAULT '[]',
  created_by TEXT,
  expires_at TEXT,
  max_uses INTEGER NOT NULL DEFAULT 1,
  used_count INTEGER NOT NULL DEFAULT 0,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS waitlist_entries (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  invite_id TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT
);
CREATE TABLE IF NOT EXISTS oidc_clients (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  client_secret_hash TEXT,
  confidential INTEGER NOT NULL DEFAULT 0,
  redirect_uris TEXT NOT NULL DEFAULT '[]',
  post_logout_redirect_uris TEXT NOT NULL DEFAULT '[]',
  scopes TEXT NOT NULL DEFAULT 'openid profile email groups offline_access',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS oidc_authorization_requests (
  id TEXT PRIMARY KEY,
  client_id TEXT,
  redirect_uri TEXT,
  scope TEXT,
  state TEXT,
  nonce TEXT,
  code_challenge TEXT,
  code_challenge_method TEXT,
  user_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS oidc_authorization_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scope TEXT NOT NULL,
  nonce TEXT,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS oidc_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  family_expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT
);
CREATE TABLE IF NOT EXISTS oidc_provider_keys (
  kid TEXT PRIMARY KEY,
  alg TEXT NOT NULL,
  public_jwk TEXT NOT NULL,
  private_jwk_encrypted TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL,
  ip TEXT
);
CREATE TABLE IF NOT EXISTS user_recovery_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (user_id, code_hash)
);
CREATE TABLE IF NOT EXISTS two_factor_challenges (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  return_to TEXT,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT
);
CREATE TABLE IF NOT EXISTS user_sync_profiles (
  user_id TEXT PRIMARY KEY,
  instructions TEXT NOT NULL DEFAULT '',
  connectors TEXT NOT NULL DEFAULT '[]',
  skills TEXT NOT NULL DEFAULT '[]',
  memories TEXT NOT NULL DEFAULT '[]',
  auto_capture INTEGER NOT NULL DEFAULT 1,
  captured_tool_ids TEXT NOT NULL DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oidc_users_role ON users(role_id);
CREATE INDEX IF NOT EXISTS idx_oidc_usergroups_group ON user_groups(group_id);
CREATE INDEX IF NOT EXISTS idx_oidc_auth_req_expires ON oidc_authorization_requests(expires_at);
CREATE INDEX IF NOT EXISTS idx_oidc_auth_codes_client ON oidc_authorization_codes(client_id);
CREATE INDEX IF NOT EXISTS idx_oidc_refresh_family ON oidc_refresh_tokens(family_id);
CREATE INDEX IF NOT EXISTS idx_oidc_sessions_user ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_oidc_reset_tokens_user ON password_reset_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_oidc_reset_tokens_expires ON password_reset_tokens(expires_at);
CREATE INDEX IF NOT EXISTS idx_oidc_recovery_user ON user_recovery_codes(user_id);
CREATE INDEX IF NOT EXISTS idx_oidc_2fa_challenge_user ON two_factor_challenges(user_id);
CREATE INDEX IF NOT EXISTS idx_oidc_2fa_challenge_expires ON two_factor_challenges(expires_at);
`;

export const ROLE_ADMIN_ID = "role_admin";
export const ROLE_MEMBER_ID = "role_member";

export function seedSystemRoles(): void {
  const now = new Date().toISOString();
  execRun(
    "INSERT INTO roles (id, slug, name, description, admin, permissions, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(slug) DO NOTHING",
    [ROLE_ADMIN_ID, "admin", "Admin", "", 1, '["*"]', now],
  );
  execRun(
    "INSERT INTO roles (id, slug, name, description, admin, permissions, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(slug) DO NOTHING",
    [ROLE_MEMBER_ID, "member", "Member", "", 0, "[]", now],
  );
}

function ensureUserTotpColumns(): void {
  const columns: Array<[string, string]> = [
    ["totp_secret", "TEXT"],
    ["totp_pending_secret", "TEXT"],
    ["totp_enabled", "INTEGER NOT NULL DEFAULT 0"],
    ["totp_last_used_step", "INTEGER NOT NULL DEFAULT 0"],
    ["totp_enabled_at", "TEXT"],
  ];
  if (isPostgres) {
    for (const [name, definition] of columns) {
      execSql(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${name} ${definition}`);
    }
    return;
  }
  const existing = new Set(
    queryAll<{ name: string }>("PRAGMA table_info(users)").map((row) => row.name),
  );
  for (const [name, definition] of columns) {
    if (existing.has(name)) continue;
    execSql(`ALTER TABLE users ADD COLUMN ${name} ${definition}`);
  }
}

function ensureUserSyncProfileColumns(): void {
  const columns: Array<[string, string]> = [
    ["memories", "TEXT NOT NULL DEFAULT '[]'"],
    ["auto_capture", "INTEGER NOT NULL DEFAULT 1"],
    ["captured_tool_ids", "TEXT NOT NULL DEFAULT '[]'"],
    ["revision", "INTEGER NOT NULL DEFAULT 0"],
  ];
  if (isPostgres) {
    for (const [name, definition] of columns) {
      execSql(
        `ALTER TABLE user_sync_profiles ADD COLUMN IF NOT EXISTS ${name} ${definition}`,
      );
    }
    return;
  }
  const existing = new Set(
    queryAll<{ name: string }>("PRAGMA table_info(user_sync_profiles)").map(
      (row) => row.name,
    ),
  );
  for (const [name, definition] of columns) {
    if (existing.has(name)) continue;
    execSql(
      `ALTER TABLE user_sync_profiles ADD COLUMN ${name} ${definition}`,
    );
  }
}

export function initOidcProviderSchema(): void {
  execSql(isPostgres ? SCHEMA_POSTGRES : SCHEMA_SQLITE);
  ensureUserTotpColumns();
  ensureUserSyncProfileColumns();
  seedSystemRoles();
}

/* -------------------------------------------------------------------------- */
/* Provider config + registration policy                                      */
/* -------------------------------------------------------------------------- */

export const OIDC_PROVIDER_CONFIG_KEY = "oidc_provider_config";
export const REGISTRATION_POLICY_KEY = "registration_policy";

export interface OidcProviderConfig {
  version: 1;
  enabled: boolean;
  issuer: string | null;
  id_token_ttl_sec: number;
  access_token_ttl_sec: number;
  refresh_token_ttl_sec: number;
  refresh_family_lifetime_sec: number;
  auth_code_ttl_sec: number;
  session_ttl_sec: number;
}

export const DEFAULT_OIDC_PROVIDER_CONFIG: OidcProviderConfig = {
  version: 1,
  enabled: true,
  issuer: null,
  id_token_ttl_sec: 3600,
  access_token_ttl_sec: 3600,
  refresh_token_ttl_sec: 2592000,
  refresh_family_lifetime_sec: 2592000,
  auth_code_ttl_sec: 600,
  session_ttl_sec: 28800,
};

const TTL_FIELDS = [
  "id_token_ttl_sec",
  "access_token_ttl_sec",
  "refresh_token_ttl_sec",
  "refresh_family_lifetime_sec",
  "auth_code_ttl_sec",
  "session_ttl_sec",
] as const;

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function normalizePositiveInt(
  value: unknown,
  field: string,
  fallback: number,
  reject: boolean,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    if (reject) throw new Error(`${field} must be a positive integer`);
    return fallback;
  }
  const n = Math.trunc(value);
  if (n !== value || n < 1 || n > 315_360_000) {
    if (reject) {
      throw new Error(`${field} must be an integer between 1 and 315360000`);
    }
    return fallback;
  }
  return n;
}

function normalizeIssuer(value: unknown, reject: boolean): string | null {
  if (value === null || value === "") return null;
  if (typeof value !== "string") {
    if (reject) throw new Error("issuer must be a string or null");
    return null;
  }
  const trimmed = stripTrailingSlash(value.trim());
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    if (reject) throw new Error("issuer must be a valid absolute URL");
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    if (reject) throw new Error("issuer must use http or https");
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const loopbackHost =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]";
  if (parsed.protocol === "http:" && !loopbackHost) {
    if (reject) {
      throw new Error(
        "issuer must use https (http is only allowed for loopback hosts)",
      );
    }
    return null;
  }
  if (parsed.username || parsed.password) {
    if (reject) throw new Error("issuer must not include credentials");
    return null;
  }
  if (parsed.search) {
    if (reject) throw new Error("issuer must not include a query string");
    return null;
  }
  if (parsed.hash) {
    if (reject) throw new Error("issuer must not include a fragment");
    return null;
  }
  // Advertised endpoints are appended as `${issuer}/oauth/...`, so a
  // path-bearing issuer would produce broken URLs. Only the origin is allowed.
  if (parsed.pathname && parsed.pathname !== "/") {
    if (reject) {
      throw new Error(
        "issuer must be an origin without a path (e.g. https://id.example.com)",
      );
    }
    return null;
  }
  if (trimmed.length > 2048) {
    if (reject) throw new Error("issuer is too long");
    return null;
  }
  return parsed.origin;
}

function normalizeStoredProviderConfig(raw: unknown): OidcProviderConfig {
  const obj =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const out: OidcProviderConfig = { ...DEFAULT_OIDC_PROVIDER_CONFIG };
  if (typeof obj.enabled === "boolean") out.enabled = obj.enabled;
  out.issuer = normalizeIssuer(obj.issuer, false);
  for (const field of TTL_FIELDS) {
    out[field] = normalizePositiveInt(
      obj[field],
      field,
      DEFAULT_OIDC_PROVIDER_CONFIG[field],
      false,
    );
  }
  out.version = 1;
  return out;
}

let lastProviderConfigRaw: unknown = undefined;
let lastProviderConfig: OidcProviderConfig | null = null;

export function getProviderConfig(): OidcProviderConfig {
  const raw = getSetting<unknown>(OIDC_PROVIDER_CONFIG_KEY, {});
  if (raw === lastProviderConfigRaw && lastProviderConfig) {
    return lastProviderConfig;
  }
  const normalized = normalizeStoredProviderConfig(raw);
  lastProviderConfigRaw = raw;
  lastProviderConfig = normalized;
  return normalized;
}

export function saveProviderConfig(input: unknown): OidcProviderConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("config body must be an object");
  }
  const body = input as Record<string, unknown>;
  const current = getProviderConfig();
  const next: OidcProviderConfig = { ...current };

  if ("enabled" in body) {
    if (typeof body.enabled !== "boolean") {
      throw new Error("enabled must be a boolean");
    }
    next.enabled = body.enabled;
  }
  if ("issuer" in body) {
    if (body.issuer !== null && typeof body.issuer !== "string") {
      throw new Error("issuer must be a string or null");
    }
    next.issuer = normalizeIssuer(body.issuer, true);
  }
  for (const field of TTL_FIELDS) {
    if (field in body) {
      next[field] = normalizePositiveInt(
        body[field],
        field,
        DEFAULT_OIDC_PROVIDER_CONFIG[field],
        true,
      );
    }
  }
  next.version = 1;
  setSetting(OIDC_PROVIDER_CONFIG_KEY, next);
  return next;
}

export const REGISTRATION_MODES = [
  "open",
  "invite_only",
  "waitlist",
  "closed",
] as const;
export type RegistrationMode = (typeof REGISTRATION_MODES)[number];

export interface RegistrationPolicy {
  version: 1;
  mode: RegistrationMode;
  allowed_email_domains: string[];
  blocked_email_domains: string[];
  default_role_id: string | null;
  default_group_ids: string[];
  allow_public_waitlist: boolean;
  auto_approve_waitlist: boolean;
}

export const DEFAULT_REGISTRATION_POLICY: RegistrationPolicy = {
  version: 1,
  mode: "invite_only",
  allowed_email_domains: [],
  blocked_email_domains: [],
  default_role_id: null,
  default_group_ids: [],
  allow_public_waitlist: true,
  auto_approve_waitlist: false,
};

const DOMAIN_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function validateDomain(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("domain must be a string");
  const domain = raw.trim().toLowerCase();
  if (!domain) throw new Error("domain must not be empty");
  if (domain.includes("@")) {
    throw new Error("domain must not include '@'");
  }
  if (!DOMAIN_RE.test(domain)) {
    throw new Error(`invalid domain: ${raw}`);
  }
  return domain;
}

function normalizeDomainList(raw: unknown, field: string): string[] {
  if (!Array.isArray(raw)) throw new Error(`${field} must be an array`);
  if (raw.length > 200) throw new Error(`${field} has too many entries`);
  const out: string[] = [];
  for (const item of raw) {
    const domain = validateDomain(item);
    if (!out.includes(domain)) out.push(domain);
  }
  return out;
}

function normalizeStoredRegistrationPolicy(raw: unknown): RegistrationPolicy {
  const obj =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const out: RegistrationPolicy = {
    ...DEFAULT_REGISTRATION_POLICY,
    allowed_email_domains: [],
    blocked_email_domains: [],
    default_group_ids: [],
  };
  if (
    typeof obj.mode === "string" &&
    (REGISTRATION_MODES as readonly string[]).includes(obj.mode)
  ) {
    out.mode = obj.mode as RegistrationMode;
  }
  if (Array.isArray(obj.allowed_email_domains)) {
    for (const item of obj.allowed_email_domains) {
      try {
        const domain = validateDomain(item);
        if (!out.allowed_email_domains.includes(domain)) {
          out.allowed_email_domains.push(domain);
        }
      } catch {
        /* skip malformed stored entry */
      }
    }
  }
  if (Array.isArray(obj.blocked_email_domains)) {
    for (const item of obj.blocked_email_domains) {
      try {
        const domain = validateDomain(item);
        if (!out.blocked_email_domains.includes(domain)) {
          out.blocked_email_domains.push(domain);
        }
      } catch {
        /* skip malformed stored entry */
      }
    }
  }
  if (typeof obj.default_role_id === "string" && obj.default_role_id.trim()) {
    out.default_role_id = obj.default_role_id.trim();
  } else {
    out.default_role_id = null;
  }
  if (Array.isArray(obj.default_group_ids)) {
    out.default_group_ids = Array.from(
      new Set(
        obj.default_group_ids.filter(
          (item): item is string => typeof item === "string" && !!item,
        ),
      ),
    );
  }
  if (typeof obj.allow_public_waitlist === "boolean") {
    out.allow_public_waitlist = obj.allow_public_waitlist;
  }
  if (typeof obj.auto_approve_waitlist === "boolean") {
    out.auto_approve_waitlist = obj.auto_approve_waitlist;
  }
  out.version = 1;
  return out;
}

export function getRegistrationPolicy(): RegistrationPolicy {
  return normalizeStoredRegistrationPolicy(
    getSetting<unknown>(REGISTRATION_POLICY_KEY, {}),
  );
}

export function saveRegistrationPolicy(input: unknown): RegistrationPolicy {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("policy body must be an object");
  }
  const body = input as Record<string, unknown>;
  const next: RegistrationPolicy = { ...getRegistrationPolicy() };

  if ("mode" in body) {
    if (
      typeof body.mode !== "string" ||
      !(REGISTRATION_MODES as readonly string[]).includes(body.mode)
    ) {
      throw new Error(
        `mode must be one of: ${REGISTRATION_MODES.join(", ")}`,
      );
    }
    next.mode = body.mode as RegistrationMode;
  }
  if ("allowed_email_domains" in body) {
    next.allowed_email_domains = normalizeDomainList(
      body.allowed_email_domains,
      "allowed_email_domains",
    );
  }
  if ("blocked_email_domains" in body) {
    next.blocked_email_domains = normalizeDomainList(
      body.blocked_email_domains,
      "blocked_email_domains",
    );
  }
  if ("default_role_id" in body) {
    if (body.default_role_id === null || body.default_role_id === "") {
      next.default_role_id = null;
    } else if (typeof body.default_role_id === "string") {
      const role = getRoleById(body.default_role_id.trim());
      if (!role) throw new Error("default_role_id does not reference a role");
      next.default_role_id = role.id;
    } else {
      throw new Error("default_role_id must be a string or null");
    }
  }
  if ("default_group_ids" in body) {
    if (!Array.isArray(body.default_group_ids)) {
      throw new Error("default_group_ids must be an array");
    }
    const ids: string[] = [];
    for (const item of body.default_group_ids) {
      if (typeof item !== "string") {
        throw new Error("default_group_ids must contain group id strings");
      }
      const group = getGroupById(item.trim());
      if (!group) {
        throw new Error(`default_group_ids references unknown group: ${item}`);
      }
      if (!ids.includes(group.id)) ids.push(group.id);
    }
    next.default_group_ids = ids;
  }
  if ("allow_public_waitlist" in body) {
    if (typeof body.allow_public_waitlist !== "boolean") {
      throw new Error("allow_public_waitlist must be a boolean");
    }
    next.allow_public_waitlist = body.allow_public_waitlist;
  }
  if ("auto_approve_waitlist" in body) {
    if (typeof body.auto_approve_waitlist !== "boolean") {
      throw new Error("auto_approve_waitlist must be a boolean");
    }
    next.auto_approve_waitlist = body.auto_approve_waitlist;
  }
  next.version = 1;
  setSetting(REGISTRATION_POLICY_KEY, next);
  return next;
}

/* -------------------------------------------------------------------------- */
/* Roles                                                                      */
/* -------------------------------------------------------------------------- */

export interface RoleRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  admin: number;
  permissions: string;
  created_at: string;
}

export interface Role {
  id: string;
  slug: string;
  name: string;
  description: string;
  admin: boolean;
  permissions: string[];
  created_at: string;
}

function toRole(row: RoleRow): Role {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description ?? "",
    admin: !!row.admin,
    permissions: parseJsonStringArray(row.permissions),
    created_at: row.created_at,
  };
}

export function listRoles(): Role[] {
  const rows = queryAll<RoleRow>(
    "SELECT * FROM roles ORDER BY admin DESC, slug ASC",
  );
  return rows.map(toRole);
}

export function getRoleById(id: string): Role | null {
  const row = queryGet<RoleRow>("SELECT * FROM roles WHERE id = ?", [id]);
  return row ? toRole(row) : null;
}

export function getRoleBySlug(slug: string): Role | null {
  const row = queryGet<RoleRow>("SELECT * FROM roles WHERE slug = ?", [slug]);
  return row ? toRole(row) : null;
}

export interface RoleInput {
  slug: string;
  name: string;
  description?: string;
  admin?: boolean;
  permissions?: string[];
}

export function createRole(input: RoleInput): Role {
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  execRun(
    "INSERT INTO roles (id, slug, name, description, admin, permissions, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      input.slug,
      input.name,
      input.description ?? "",
      input.admin ? 1 : 0,
      JSON.stringify(input.permissions ?? []),
      now,
    ],
  );
  return getRoleById(id)!;
}

export function updateRole(id: string, input: Partial<RoleInput>): Role | null {
  const existing = getRoleById(id);
  if (!existing) return null;
  const nextName = input.name !== undefined ? input.name : existing.name;
  const nextDescription =
    input.description !== undefined ? input.description : existing.description;
  const nextAdmin = input.admin !== undefined ? input.admin : existing.admin;
  const nextPermissions =
    input.permissions !== undefined ? input.permissions : existing.permissions;
  execRun(
    "UPDATE roles SET name = ?, description = ?, admin = ?, permissions = ? WHERE id = ?",
    [
      nextName,
      nextDescription,
      nextAdmin ? 1 : 0,
      JSON.stringify(nextPermissions),
      id,
    ],
  );
  return getRoleById(id);
}

export function deleteRole(id: string): boolean {
  return execRun("DELETE FROM roles WHERE id = ?", [id]) > 0;
}

export function countUsers(): number {
  const row = queryGet<{ c: number }>("SELECT COUNT(*) AS c FROM users");
  return Number(row?.c ?? 0);
}

export function countUsersWithRole(roleId: string): number {
  const row = queryGet<{ c: number }>(
    "SELECT COUNT(*) AS c FROM users WHERE role_id = ?",
    [roleId],
  );
  return Number(row?.c ?? 0);
}

export function countActiveAdminUsers(): number {
  const row = queryGet<{ c: number }>(
    "SELECT COUNT(*) AS c FROM users u JOIN roles r ON r.id = u.role_id WHERE r.admin = 1 AND u.status = 'active'",
  );
  return Number(row?.c ?? 0);
}

export function countActiveAdminUsersWithRole(roleId: string): number {
  const row = queryGet<{ c: number }>(
    "SELECT COUNT(*) AS c FROM users u JOIN roles r ON r.id = u.role_id WHERE r.admin = 1 AND u.status = 'active' AND u.role_id = ?",
    [roleId],
  );
  return Number(row?.c ?? 0);
}

/* -------------------------------------------------------------------------- */
/* Groups                                                                     */
/* -------------------------------------------------------------------------- */

export interface GroupRow {
  id: string;
  name: string;
  description: string;
  created_at: string;
}

export interface Group {
  id: string;
  name: string;
  description: string;
  created_at: string;
  member_count: number;
  member_ids: string[];
}

function groupMemberIds(groupId: string): string[] {
  return queryAll<{ user_id: string }>(
    "SELECT user_id FROM user_groups WHERE group_id = ? ORDER BY user_id ASC",
    [groupId],
  ).map((r) => r.user_id);
}

function toGroup(row: GroupRow): Group {
  const memberIds = groupMemberIds(row.id);
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? "",
    created_at: row.created_at,
    member_count: memberIds.length,
    member_ids: memberIds,
  };
}

export function listGroups(): Group[] {
  return queryAll<GroupRow>(
    "SELECT * FROM groups ORDER BY name ASC",
  ).map(toGroup);
}

export function getGroupById(id: string): Group | null {
  const row = queryGet<GroupRow>("SELECT * FROM groups WHERE id = ?", [id]);
  return row ? toGroup(row) : null;
}

export function getGroupByName(name: string): Group | null {
  const row = queryGet<GroupRow>("SELECT * FROM groups WHERE name = ?", [name]);
  return row ? toGroup(row) : null;
}

export function createGroup(input: {
  name: string;
  description?: string;
}): Group {
  const id = crypto.randomUUID();
  execRun(
    "INSERT INTO groups (id, name, description, created_at) VALUES (?, ?, ?, ?)",
    [id, input.name, input.description ?? "", new Date().toISOString()],
  );
  return getGroupById(id)!;
}

export function updateGroup(
  id: string,
  input: { name?: string; description?: string },
): Group | null {
  const existing = getGroupById(id);
  if (!existing) return null;
  execRun("UPDATE groups SET name = ?, description = ? WHERE id = ?", [
    input.name !== undefined ? input.name : existing.name,
    input.description !== undefined ? input.description : existing.description,
    id,
  ]);
  return getGroupById(id);
}

export function setGroupMembers(groupId: string, userIds: string[]): void {
  execRun("DELETE FROM user_groups WHERE group_id = ?", [groupId]);
  const seen = new Set<string>();
  for (const userId of userIds) {
    if (seen.has(userId)) continue;
    seen.add(userId);
    execRun(
      "INSERT INTO user_groups (user_id, group_id) VALUES (?, ?) ON CONFLICT(user_id, group_id) DO NOTHING",
      [userId, groupId],
    );
  }
}

export function deleteGroup(id: string): boolean {
  execRun("DELETE FROM user_groups WHERE group_id = ?", [id]);
  return execRun("DELETE FROM groups WHERE id = ?", [id]) > 0;
}

/* -------------------------------------------------------------------------- */
/* Users                                                                      */
/* -------------------------------------------------------------------------- */

export interface UserRow {
  id: string;
  email: string;
  username: string | null;
  display_name: string | null;
  password_hash: string;
  role_id: string;
  status: string;
  created_at: string;
  updated_at: string;
  last_login_at: string | null;
  totp_secret: string | null;
  totp_pending_secret: string | null;
  totp_enabled: number;
  totp_last_used_step: number;
  totp_enabled_at: string | null;
}

export interface UserView {
  id: string;
  email: string;
  username: string | null;
  display_name: string | null;
  role_id: string;
  role_slug: string | null;
  role_name: string | null;
  admin: boolean;
  status: string;
  created_at: string;
  updated_at: string;
  last_login_at: string | null;
  group_ids: string[];
  groups: string[];
  two_factor_enabled: boolean;
}

function userGroupRows(userId: string): { id: string; name: string }[] {
  return queryAll<{ id: string; name: string }>(
    "SELECT g.id AS id, g.name AS name FROM user_groups ug JOIN groups g ON g.id = ug.group_id WHERE ug.user_id = ? ORDER BY g.name ASC",
    [userId],
  );
}

export function toUserView(user: UserRow): UserView {
  const role = getRoleById(user.role_id);
  const groupRows = userGroupRows(user.id);
  return {
    id: user.id,
    email: user.email,
    username: user.username ?? null,
    display_name: user.display_name ?? null,
    role_id: user.role_id,
    role_slug: role?.slug ?? null,
    role_name: role?.name ?? null,
    admin: !!role?.admin,
    status: user.status,
    created_at: user.created_at,
    updated_at: user.updated_at,
    last_login_at: user.last_login_at ?? null,
    group_ids: groupRows.map((g) => g.id),
    groups: groupRows.map((g) => g.name),
    two_factor_enabled: !!user.totp_enabled,
  };
}

export function getUserRowById(id: string): UserRow | null {
  return queryGet<UserRow>("SELECT * FROM users WHERE id = ?", [id]);
}

export function getUserViewById(id: string): UserView | null {
  const row = getUserRowById(id);
  return row ? toUserView(row) : null;
}

export function getUserRowByEmail(email: string): UserRow | null {
  return queryGet<UserRow>("SELECT * FROM users WHERE email = ?", [
    email.toLowerCase(),
  ]);
}

export function getUserRowByLogin(identifier: string): UserRow | null {
  const trimmed = identifier.trim();
  if (!trimmed) return null;
  const email = trimmed.toLowerCase();
  return queryGet<UserRow>(
    "SELECT * FROM users WHERE email = ? OR LOWER(username) = LOWER(?)",
    [email, trimmed],
  );
}

export function listUserViews(): UserView[] {
  return queryAll<UserRow>(
    "SELECT * FROM users ORDER BY created_at DESC",
  ).map(toUserView);
}

export function insertUserRow(input: {
  email: string;
  username: string | null;
  display_name: string | null;
  password_hash: string;
  role_id: string;
  status?: string;
}): UserRow {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  execRun(
    "INSERT INTO users (id, email, username, display_name, password_hash, role_id, status, created_at, updated_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      input.email.toLowerCase(),
      input.username,
      input.display_name,
      input.password_hash,
      input.role_id,
      input.status ?? "active",
      now,
      now,
      null,
    ],
  );
  return getUserRowById(id)!;
}

export function updateUserRow(
  id: string,
  patch: {
    email?: string;
    username?: string | null;
    display_name?: string | null;
    password_hash?: string;
    role_id?: string;
    status?: string;
  },
): UserRow | null {
  const existing = getUserRowById(id);
  if (!existing) return null;
  const sets: string[] = [];
  const params: unknown[] = [];
  const assign = (column: string, value: unknown) => {
    sets.push(`${column} = ?`);
    params.push(value);
  };
  if (patch.email !== undefined) assign("email", patch.email.toLowerCase());
  if (patch.username !== undefined) assign("username", patch.username);
  if (patch.display_name !== undefined) {
    assign("display_name", patch.display_name);
  }
  if (patch.password_hash !== undefined) {
    assign("password_hash", patch.password_hash);
  }
  if (patch.role_id !== undefined) assign("role_id", patch.role_id);
  if (patch.status !== undefined) assign("status", patch.status);
  assign("updated_at", new Date().toISOString());
  params.push(id);
  execRun(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`, params);
  return getUserRowById(id);
}

export function touchLastLogin(userId: string): void {
  execRun("UPDATE users SET last_login_at = ? WHERE id = ?", [
    new Date().toISOString(),
    userId,
  ]);
}

export function setUserGroups(userId: string, groupIds: string[]): void {
  execRun("DELETE FROM user_groups WHERE user_id = ?", [userId]);
  const seen = new Set<string>();
  for (const groupId of groupIds) {
    if (seen.has(groupId)) continue;
    seen.add(groupId);
    execRun(
      "INSERT INTO user_groups (user_id, group_id) VALUES (?, ?) ON CONFLICT(user_id, group_id) DO NOTHING",
      [userId, groupId],
    );
  }
}

/* -------------------------------------------------------------------------- */
/* Password reset tokens                                                      */
/* -------------------------------------------------------------------------- */

export interface PasswordResetTokenRow {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: string;
  used_at: string | null;
  created_at: string;
  ip: string | null;
}

export function purgeExpiredPasswordResetTokens(
  nowIso: string = new Date().toISOString(),
): void {
  execRun("DELETE FROM password_reset_tokens WHERE expires_at <= ?", [nowIso]);
}

export function insertPasswordResetTokenRow(input: {
  user_id: string;
  token_hash: string;
  expires_at: string;
  ip?: string | null;
}): PasswordResetTokenRow {
  const now = new Date().toISOString();
  purgeExpiredPasswordResetTokens(now);
  execRun("DELETE FROM password_reset_tokens WHERE user_id = ? AND used_at IS NULL", [
    input.user_id,
  ]);
  const id = crypto.randomUUID();
  execRun(
    "INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, used_at, created_at, ip) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      input.user_id,
      input.token_hash,
      input.expires_at,
      null,
      now,
      input.ip ?? null,
    ],
  );
  return getPasswordResetTokenRowByHash(input.token_hash)!;
}

export function getPasswordResetTokenRowByHash(
  tokenHash: string,
): PasswordResetTokenRow | null {
  return queryGet<PasswordResetTokenRow>(
    "SELECT * FROM password_reset_tokens WHERE token_hash = ?",
    [tokenHash],
  );
}

export function consumePasswordResetTokenRow(
  tokenHash: string,
  nowIso: string = new Date().toISOString(),
): boolean {
  const changes = execRun(
    "UPDATE password_reset_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
    [nowIso, tokenHash, nowIso],
  );
  return changes > 0;
}

export function deletePasswordResetTokensByUser(userId: string): number {
  return execRun("DELETE FROM password_reset_tokens WHERE user_id = ?", [userId]);
}

/* -------------------------------------------------------------------------- */
/* TOTP two-factor state                                                      */
/* -------------------------------------------------------------------------- */

export function setUserPendingTotpSecret(
  userId: string,
  encryptedSecret: string | null,
): UserRow | null {
  const now = new Date().toISOString();
  execRun("UPDATE users SET totp_pending_secret = ?, updated_at = ? WHERE id = ?", [
    encryptedSecret,
    now,
    userId,
  ]);
  return getUserRowById(userId);
}

export function enableUserTotp(
  userId: string,
  encryptedSecret: string,
  lastUsedStep: number,
): UserRow | null {
  const now = new Date().toISOString();
  const step = Number.isFinite(lastUsedStep)
    ? Math.max(0, Math.trunc(lastUsedStep))
    : 0;
  execRun(
    "UPDATE users SET totp_secret = ?, totp_pending_secret = NULL, totp_enabled = 1, totp_last_used_step = ?, totp_enabled_at = ?, updated_at = ? WHERE id = ?",
    [encryptedSecret, step, now, now, userId],
  );
  return getUserRowById(userId);
}

export function disableUserTotp(userId: string): UserRow | null {
  const now = new Date().toISOString();
  execRun(
    "UPDATE users SET totp_secret = NULL, totp_pending_secret = NULL, totp_enabled = 0, totp_last_used_step = 0, totp_enabled_at = NULL, updated_at = ? WHERE id = ?",
    [now, userId],
  );
  deleteUserRecoveryCodes(userId);
  deleteTwoFactorChallengesByUser(userId);
  return getUserRowById(userId);
}

/** Atomically advance the last accepted TOTP step; false rejects replays. */
export function updateUserTotpLastUsedStep(userId: string, step: number): boolean {
  const now = new Date().toISOString();
  const numericStep = Number.isFinite(step) ? Math.max(0, Math.trunc(step)) : 0;
  const changes = execRun(
    "UPDATE users SET totp_last_used_step = ?, updated_at = ? WHERE id = ? AND totp_enabled = 1 AND totp_last_used_step < ?",
    [numericStep, now, userId, numericStep],
  );
  return changes > 0;
}

/* -------------------------------------------------------------------------- */
/* Recovery codes                                                             */
/* -------------------------------------------------------------------------- */

export interface UserRecoveryCodeRow {
  id: string;
  user_id: string;
  code_hash: string;
  used_at: string | null;
  created_at: string;
}

export function replaceUserRecoveryCodes(
  userId: string,
  codeHashes: string[],
): void {
  execRun("DELETE FROM user_recovery_codes WHERE user_id = ?", [userId]);
  const now = new Date().toISOString();
  for (const codeHash of codeHashes) {
    execRun(
      "INSERT INTO user_recovery_codes (id, user_id, code_hash, used_at, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, code_hash) DO NOTHING",
      [crypto.randomUUID(), userId, codeHash, null, now],
    );
  }
}

export function consumeUserRecoveryCode(
  userId: string,
  codeHash: string,
): boolean {
  const row = queryGet<UserRecoveryCodeRow>(
    "SELECT * FROM user_recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL",
    [userId, codeHash],
  );
  if (!row) return false;
  const changes = execRun(
    "UPDATE user_recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL",
    [new Date().toISOString(), row.id],
  );
  return changes > 0;
}

export function deleteUserRecoveryCodes(userId: string): number {
  return execRun("DELETE FROM user_recovery_codes WHERE user_id = ?", [userId]);
}

/* -------------------------------------------------------------------------- */
/* Two-factor login challenges                                                */
/* -------------------------------------------------------------------------- */

export interface TwoFactorChallengeRow {
  id: string;
  token_hash: string;
  user_id: string;
  return_to: string | null;
  expires_at: string;
  attempts: number;
  created_at: string;
  ip: string | null;
  user_agent: string | null;
}

export function insertTwoFactorChallengeRow(input: {
  user_id: string;
  token_hash: string;
  return_to?: string | null;
  expires_at: string;
  ip?: string | null;
  user_agent?: string | null;
}): TwoFactorChallengeRow {
  const now = new Date().toISOString();
  execRun("DELETE FROM two_factor_challenges WHERE expires_at <= ?", [now]);
  const id = crypto.randomUUID();
  execRun(
    "INSERT INTO two_factor_challenges (id, token_hash, user_id, return_to, expires_at, attempts, created_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      input.token_hash,
      input.user_id,
      input.return_to ?? null,
      input.expires_at,
      0,
      now,
      input.ip ?? null,
      input.user_agent ?? null,
    ],
  );
  return getTwoFactorChallengeRowByTokenHash(input.token_hash)!;
}

export function getTwoFactorChallengeRowByTokenHash(
  tokenHash: string,
): TwoFactorChallengeRow | null {
  return queryGet<TwoFactorChallengeRow>(
    "SELECT * FROM two_factor_challenges WHERE token_hash = ?",
    [tokenHash],
  );
}

export function incrementTwoFactorChallengeAttempts(id: string): number {
  execRun("UPDATE two_factor_challenges SET attempts = attempts + 1 WHERE id = ?", [
    id,
  ]);
  const row = queryGet<{ attempts: number }>(
    "SELECT attempts FROM two_factor_challenges WHERE id = ?",
    [id],
  );
  return Number(row?.attempts ?? 0);
}

export function deleteTwoFactorChallengeRowByTokenHash(
  tokenHash: string,
): boolean {
  return (
    execRun("DELETE FROM two_factor_challenges WHERE token_hash = ?", [
      tokenHash,
    ]) > 0
  );
}

export function deleteTwoFactorChallengesByUser(userId: string): number {
  return execRun("DELETE FROM two_factor_challenges WHERE user_id = ?", [userId]);
}

export function deleteUserCascade(id: string): boolean {
  revokeUserOidcGrants(id);
  deleteUserSessionsByUser(id);
  deletePasswordResetTokensByUser(id);
  deleteUserRecoveryCodes(id);
  deleteTwoFactorChallengesByUser(id);
  execRun("DELETE FROM user_sync_profiles WHERE user_id = ?", [id]);
  execRun("DELETE FROM user_groups WHERE user_id = ?", [id]);
  return execRun("DELETE FROM users WHERE id = ?", [id]) > 0;
}

/**
 * Revoke every OIDC grant belonging to a user: refresh tokens (all families),
 * outstanding authorization codes and pending authorization requests. Called
 * when a password changes, an account is disabled/deleted, or an admin revokes
 * access, so previously issued grants cannot outlive the credential change.
 */
export function revokeUserOidcGrants(userId: string): void {
  if (!userId) return;
  execRun("DELETE FROM oidc_refresh_tokens WHERE user_id = ?", [userId]);
  execRun("DELETE FROM oidc_authorization_codes WHERE user_id = ?", [userId]);
  execRun("DELETE FROM oidc_authorization_requests WHERE user_id = ?", [userId]);
}

function buildUserViewFromRow(row: UserRow): UserView {
  return toUserView(row);
}

// Exported for convenience (used by provider session resolution).
export { buildUserViewFromRow };

/* -------------------------------------------------------------------------- */
/* Invites                                                                    */
/* -------------------------------------------------------------------------- */

export interface InviteRow {
  id: string;
  token_hash: string;
  email: string | null;
  role_id: string | null;
  group_ids: string;
  created_by: string | null;
  expires_at: string | null;
  max_uses: number;
  used_count: number;
  revoked_at: string | null;
  created_at: string;
}

export interface InviteView {
  id: string;
  email: string | null;
  role_id: string | null;
  group_ids: string[];
  created_by: string | null;
  expires_at: string | null;
  max_uses: number;
  used_count: number;
  revoked_at: string | null;
  created_at: string;
  status: "active" | "revoked" | "expired" | "exhausted";
}

export function inviteRowToView(row: InviteRow): InviteView {
  const now = new Date().toISOString();
  let status: InviteView["status"] = "active";
  if (row.revoked_at) status = "revoked";
  else if (row.expires_at && row.expires_at <= now) status = "expired";
  else if (row.used_count >= row.max_uses) status = "exhausted";
  return {
    id: row.id,
    email: row.email ?? null,
    role_id: row.role_id ?? null,
    group_ids: parseJsonStringArray(row.group_ids),
    created_by: row.created_by ?? null,
    expires_at: row.expires_at ?? null,
    max_uses: row.max_uses,
    used_count: row.used_count,
    revoked_at: row.revoked_at ?? null,
    created_at: row.created_at,
    status,
  };
}

export function insertInviteRow(input: {
  token_hash: string;
  email: string | null;
  role_id: string | null;
  group_ids: string[];
  created_by: string | null;
  expires_at: string | null;
  max_uses: number;
}): InviteRow {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  execRun(
    "INSERT INTO invites (id, token_hash, email, role_id, group_ids, created_by, expires_at, max_uses, used_count, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      input.token_hash,
      input.email,
      input.role_id,
      JSON.stringify(input.group_ids),
      input.created_by,
      input.expires_at,
      input.max_uses,
      0,
      null,
      now,
    ],
  );
  return getInviteRowById(id)!;
}

export function getInviteRowById(id: string): InviteRow | null {
  return queryGet<InviteRow>("SELECT * FROM invites WHERE id = ?", [id]);
}

export function getInviteRowByTokenHash(tokenHash: string): InviteRow | null {
  return queryGet<InviteRow>("SELECT * FROM invites WHERE token_hash = ?", [
    tokenHash,
  ]);
}

export function listInviteRows(): InviteRow[] {
  return queryAll<InviteRow>("SELECT * FROM invites ORDER BY created_at DESC");
}

export function listInviteViews(): InviteView[] {
  return listInviteRows().map(inviteRowToView);
}

export function consumeInviteRow(id: string): boolean {
  const now = new Date().toISOString();
  const changes = execRun(
    "UPDATE invites SET used_count = used_count + 1 WHERE id = ? AND revoked_at IS NULL AND used_count < max_uses AND (expires_at IS NULL OR expires_at > ?)",
    [id, now],
  );
  return changes > 0;
}

export function releaseInviteUse(id: string): void {
  execRun(
    "UPDATE invites SET used_count = CASE WHEN used_count > 0 THEN used_count - 1 ELSE 0 END WHERE id = ?",
    [id],
  );
}

export function revokeInviteRow(id: string): boolean {
  const now = new Date().toISOString();
  const changes = execRun(
    "UPDATE invites SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
    [now, id],
  );
  return changes > 0;
}

/* -------------------------------------------------------------------------- */
/* Waitlist                                                                   */
/* -------------------------------------------------------------------------- */

export interface WaitlistRow {
  id: string;
  email: string;
  name: string | null;
  reason: string | null;
  status: string;
  invite_id: string | null;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

export interface WaitlistEntry {
  id: string;
  email: string;
  name: string | null;
  reason: string | null;
  status: string;
  invite_id: string | null;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

function toWaitlistEntry(row: WaitlistRow): WaitlistEntry {
  return { ...row };
}

export function listWaitlistRows(status?: string): WaitlistEntry[] {
  const rows = status
    ? queryAll<WaitlistRow>(
        "SELECT * FROM waitlist_entries WHERE status = ? ORDER BY created_at DESC",
        [status],
      )
    : queryAll<WaitlistRow>(
        "SELECT * FROM waitlist_entries ORDER BY created_at DESC",
      );
  return rows.map(toWaitlistEntry);
}

export function getWaitlistRowById(id: string): WaitlistEntry | null {
  const row = queryGet<WaitlistRow>(
    "SELECT * FROM waitlist_entries WHERE id = ?",
    [id],
  );
  return row ? toWaitlistEntry(row) : null;
}

export function getWaitlistRowByEmail(email: string): WaitlistEntry | null {
  const row = queryGet<WaitlistRow>(
    "SELECT * FROM waitlist_entries WHERE email = ?",
    [email.toLowerCase()],
  );
  return row ? toWaitlistEntry(row) : null;
}

export function insertWaitlistRow(input: {
  email: string;
  name?: string | null;
  reason?: string | null;
}): { entry: WaitlistEntry; created: boolean } {
  const email = input.email.toLowerCase();
  const existing = getWaitlistRowByEmail(email);
  if (existing) return { entry: existing, created: false };
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const changes = execRun(
    "INSERT INTO waitlist_entries (id, email, name, reason, status, invite_id, created_at, decided_at, decided_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(email) DO NOTHING",
    [id, email, input.name ?? null, input.reason ?? null, "pending", null, now, null, null],
  );
  if (changes === 0) {
    const raced = getWaitlistRowByEmail(email);
    if (raced) return { entry: raced, created: false };
  }
  return { entry: getWaitlistRowById(id)!, created: changes > 0 };
}

export function decideWaitlistRow(
  id: string,
  status: "approved" | "rejected",
  inviteId: string | null,
  decidedBy: string | null,
): boolean {
  const changes = execRun(
    "UPDATE waitlist_entries SET status = ?, invite_id = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'",
    [status, inviteId, new Date().toISOString(), decidedBy, id],
  );
  return changes > 0;
}

export function deleteWaitlistRow(id: string): number {
  return execRun("DELETE FROM waitlist_entries WHERE id = ?", [id]);
}

/* -------------------------------------------------------------------------- */
/* OIDC clients                                                               */
/* -------------------------------------------------------------------------- */

export interface OidcClientRow {
  id: string;
  client_id: string;
  name: string;
  client_secret_hash: string | null;
  confidential: number;
  redirect_uris: string;
  post_logout_redirect_uris: string;
  scopes: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export interface OidcClientView {
  id: string;
  client_id: string;
  name: string;
  confidential: boolean;
  has_secret: boolean;
  redirect_uris: string[];
  post_logout_redirect_uris: string[];
  scopes: string[];
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

function splitScopes(raw: string): string[] {
  return raw
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function clientRowToView(row: OidcClientRow): OidcClientView {
  return {
    id: row.id,
    client_id: row.client_id,
    name: row.name,
    confidential: !!row.confidential,
    has_secret: !!row.client_secret_hash,
    redirect_uris: parseJsonStringArray(row.redirect_uris),
    post_logout_redirect_uris: parseJsonStringArray(row.post_logout_redirect_uris),
    scopes: splitScopes(row.scopes),
    enabled: !!row.enabled,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listClientRows(): OidcClientRow[] {
  return queryAll<OidcClientRow>(
    "SELECT * FROM oidc_clients ORDER BY created_at DESC",
  );
}

export function listClientViews(): OidcClientView[] {
  return listClientRows().map(clientRowToView);
}

export function getClientRowById(id: string): OidcClientRow | null {
  return queryGet<OidcClientRow>("SELECT * FROM oidc_clients WHERE id = ?", [
    id,
  ]);
}

export function getClientRowByClientId(clientId: string): OidcClientRow | null {
  return queryGet<OidcClientRow>(
    "SELECT * FROM oidc_clients WHERE client_id = ?",
    [clientId],
  );
}

export function insertClientRow(input: {
  client_id: string;
  name: string;
  client_secret_hash: string | null;
  confidential: boolean;
  redirect_uris: string[];
  post_logout_redirect_uris: string[];
  scopes: string;
  enabled?: boolean;
}): OidcClientRow {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  execRun(
    "INSERT INTO oidc_clients (id, client_id, name, client_secret_hash, confidential, redirect_uris, post_logout_redirect_uris, scopes, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      input.client_id,
      input.name,
      input.client_secret_hash,
      input.confidential ? 1 : 0,
      JSON.stringify(input.redirect_uris),
      JSON.stringify(input.post_logout_redirect_uris),
      input.scopes,
      input.enabled === false ? 0 : 1,
      now,
      now,
    ],
  );
  return getClientRowById(id)!;
}

export function updateClientRow(
  id: string,
  patch: {
    name?: string;
    redirect_uris?: string[];
    post_logout_redirect_uris?: string[];
    scopes?: string;
    enabled?: boolean;
    confidential?: boolean;
    client_secret_hash?: string | null;
  },
): OidcClientRow | null {
  const existing = getClientRowById(id);
  if (!existing) return null;
  const sets: string[] = [];
  const params: unknown[] = [];
  const assign = (column: string, value: unknown) => {
    sets.push(`${column} = ?`);
    params.push(value);
  };
  if (patch.name !== undefined) assign("name", patch.name);
  if (patch.redirect_uris !== undefined) {
    assign("redirect_uris", JSON.stringify(patch.redirect_uris));
  }
  if (patch.post_logout_redirect_uris !== undefined) {
    assign(
      "post_logout_redirect_uris",
      JSON.stringify(patch.post_logout_redirect_uris),
    );
  }
  if (patch.scopes !== undefined) assign("scopes", patch.scopes);
  if (patch.enabled !== undefined) assign("enabled", patch.enabled ? 1 : 0);
  if (patch.confidential !== undefined) {
    assign("confidential", patch.confidential ? 1 : 0);
  }
  if (patch.client_secret_hash !== undefined) {
    assign("client_secret_hash", patch.client_secret_hash);
  }
  assign("updated_at", new Date().toISOString());
  params.push(id);
  execRun(`UPDATE oidc_clients SET ${sets.join(", ")} WHERE id = ?`, params);
  return getClientRowById(id);
}

export function deleteClientRow(id: string): boolean {
  const row = getClientRowById(id);
  if (!row) return false;
  execRun("DELETE FROM oidc_refresh_tokens WHERE client_id = ?", [
    row.client_id,
  ]);
  execRun("DELETE FROM oidc_authorization_codes WHERE client_id = ?", [
    row.client_id,
  ]);
  execRun("DELETE FROM oidc_authorization_requests WHERE client_id = ?", [
    row.client_id,
  ]);
  return execRun("DELETE FROM oidc_clients WHERE id = ?", [id]) > 0;
}

/* -------------------------------------------------------------------------- */
/* Authorization requests                                                     */
/* -------------------------------------------------------------------------- */

export interface AuthRequestRow {
  id: string;
  client_id: string;
  redirect_uri: string;
  scope: string;
  state: string | null;
  nonce: string | null;
  code_challenge: string | null;
  code_challenge_method: string | null;
  user_id: string | null;
  expires_at: string;
  created_at: string;
}

export function pruneExpiredAuthRequests(): void {
  try {
    execRun("DELETE FROM oidc_authorization_requests WHERE expires_at <= ?", [
      new Date().toISOString(),
    ]);
  } catch {
    /* ignore */
  }
}

export function insertAuthRequestRow(input: {
  client_id: string;
  redirect_uri: string;
  scope: string;
  state: string | null;
  nonce: string | null;
  code_challenge: string;
  code_challenge_method: string;
  user_id: string;
  expires_at: string;
}): AuthRequestRow {
  pruneExpiredAuthRequests();
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  execRun(
    "INSERT INTO oidc_authorization_requests (id, client_id, redirect_uri, scope, state, nonce, code_challenge, code_challenge_method, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      input.client_id,
      input.redirect_uri,
      input.scope,
      input.state,
      input.nonce,
      input.code_challenge,
      input.code_challenge_method,
      input.user_id,
      input.expires_at,
      now,
    ],
  );
  return getAuthRequestRow(id)!;
}

export function getAuthRequestRow(id: string): AuthRequestRow | null {
  return queryGet<AuthRequestRow>(
    "SELECT * FROM oidc_authorization_requests WHERE id = ?",
    [id],
  );
}

export function deleteAuthRequestRow(id: string): number {
  return execRun("DELETE FROM oidc_authorization_requests WHERE id = ?", [id]);
}

/* -------------------------------------------------------------------------- */
/* Authorization codes                                                        */
/* -------------------------------------------------------------------------- */

export interface AuthCodeRow {
  code_hash: string;
  client_id: string;
  user_id: string;
  redirect_uri: string;
  scope: string;
  nonce: string | null;
  code_challenge: string;
  code_challenge_method: string;
  expires_at: string;
  used_at: string | null;
  created_at: string;
}

export function insertAuthCodeRow(input: {
  code_hash: string;
  client_id: string;
  user_id: string;
  redirect_uri: string;
  scope: string;
  nonce: string | null;
  code_challenge: string;
  code_challenge_method: string;
  expires_at: string;
}): AuthCodeRow {
  const now = new Date().toISOString();
  execRun(
    "INSERT INTO oidc_authorization_codes (code_hash, client_id, user_id, redirect_uri, scope, nonce, code_challenge, code_challenge_method, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      input.code_hash,
      input.client_id,
      input.user_id,
      input.redirect_uri,
      input.scope,
      input.nonce,
      input.code_challenge,
      input.code_challenge_method,
      input.expires_at,
      null,
      now,
    ],
  );
  return getAuthCodeRow(input.code_hash)!;
}

export function getAuthCodeRow(codeHash: string): AuthCodeRow | null {
  return queryGet<AuthCodeRow>(
    "SELECT * FROM oidc_authorization_codes WHERE code_hash = ?",
    [codeHash],
  );
}

export function consumeAuthCodeRow(codeHash: string): boolean {
  const changes = execRun(
    "UPDATE oidc_authorization_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL",
    [new Date().toISOString(), codeHash],
  );
  return changes > 0;
}

/* -------------------------------------------------------------------------- */
/* Refresh tokens                                                             */
/* -------------------------------------------------------------------------- */

export interface RefreshTokenRow {
  token_hash: string;
  family_id: string;
  client_id: string;
  user_id: string;
  scope: string;
  expires_at: string;
  family_expires_at: string;
  revoked_at: string | null;
  created_at: string;
}

export function insertRefreshTokenRow(input: {
  token_hash: string;
  family_id: string;
  client_id: string;
  user_id: string;
  scope: string;
  expires_at: string;
  family_expires_at: string;
}): RefreshTokenRow {
  const now = new Date().toISOString();
  execRun(
    "INSERT INTO oidc_refresh_tokens (token_hash, family_id, client_id, user_id, scope, expires_at, family_expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      input.token_hash,
      input.family_id,
      input.client_id,
      input.user_id,
      input.scope,
      input.expires_at,
      input.family_expires_at,
      null,
      now,
    ],
  );
  return getRefreshTokenRow(input.token_hash)!;
}

export function getRefreshTokenRow(
  tokenHash: string,
): RefreshTokenRow | null {
  return queryGet<RefreshTokenRow>(
    "SELECT * FROM oidc_refresh_tokens WHERE token_hash = ?",
    [tokenHash],
  );
}

export function revokeRefreshTokenRow(tokenHash: string): boolean {
  const changes = execRun(
    "UPDATE oidc_refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
    [new Date().toISOString(), tokenHash],
  );
  return changes > 0;
}

export function revokeRefreshFamily(familyId: string): number {
  return execRun(
    "UPDATE oidc_refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL",
    [new Date().toISOString(), familyId],
  );
}

export function deleteRefreshTokenRow(tokenHash: string): boolean {
  return (
    execRun("DELETE FROM oidc_refresh_tokens WHERE token_hash = ?", [
      tokenHash,
    ]) > 0
  );
}

/* -------------------------------------------------------------------------- */
/* Local user sessions                                                        */
/* -------------------------------------------------------------------------- */

export interface UserSessionRow {
  id: string;
  token_hash: string;
  user_id: string;
  expires_at: string;
  created_at: string;
  ip: string | null;
  user_agent: string | null;
}

export function insertUserSessionRow(input: {
  user_id: string;
  ttl_sec: number;
  ip: string | null;
  user_agent: string | null;
}): { token: string; row: UserSessionRow } {
  const id = crypto.randomUUID();
  const token = randomToken(32);
  const now = new Date();
  const created_at = now.toISOString();
  const expires_at = new Date(
    now.getTime() + Math.max(1, input.ttl_sec) * 1000,
  ).toISOString();
  execRun(
    "INSERT INTO user_sessions (id, token_hash, user_id, expires_at, created_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      hashToken(token),
      input.user_id,
      expires_at,
      created_at,
      input.ip,
      input.user_agent,
    ],
  );
  return {
    token,
    row: {
      id,
      token_hash: hashToken(token),
      user_id: input.user_id,
      expires_at,
      created_at,
      ip: input.ip,
      user_agent: input.user_agent,
    },
  };
}

export function getUserSessionRowByTokenHash(
  tokenHash: string,
): UserSessionRow | null {
  return queryGet<UserSessionRow>(
    "SELECT * FROM user_sessions WHERE token_hash = ?",
    [tokenHash],
  );
}

export function deleteUserSessionByTokenHash(tokenHash: string): boolean {
  return (
    execRun("DELETE FROM user_sessions WHERE token_hash = ?", [tokenHash]) > 0
  );
}

export function deleteUserSessionsByUser(userId: string): number {
  return execRun("DELETE FROM user_sessions WHERE user_id = ?", [userId]);
}

export function deleteUserSessionById(id: string): void {
  execRun("DELETE FROM user_sessions WHERE id = ?", [id]);
}

/* -------------------------------------------------------------------------- */
/* Provider signing keys                                                      */
/* -------------------------------------------------------------------------- */

export interface ProviderKeyRow {
  kid: string;
  alg: string;
  public_jwk: string;
  private_jwk_encrypted: string;
  created_at: string;
}

export function listProviderKeyRows(): ProviderKeyRow[] {
  return queryAll<ProviderKeyRow>(
    "SELECT * FROM oidc_provider_keys ORDER BY created_at DESC",
  );
}

export function getProviderKeyRowByKid(kid: string): ProviderKeyRow | null {
  return queryGet<ProviderKeyRow>(
    "SELECT * FROM oidc_provider_keys WHERE kid = ?",
    [kid],
  );
}

export function insertProviderKeyRow(input: {
  kid: string;
  alg: string;
  public_jwk: string;
  private_jwk_encrypted: string;
}): ProviderKeyRow {
  execRun(
    "INSERT INTO oidc_provider_keys (kid, alg, public_jwk, private_jwk_encrypted, created_at) VALUES (?, ?, ?, ?, ?)",
    [
      input.kid,
      input.alg,
      input.public_jwk,
      input.private_jwk_encrypted,
      new Date().toISOString(),
    ],
  );
  return getProviderKeyRowByKid(input.kid)!;
}

/* -------------------------------------------------------------------------- */
/* Initialize once at import                                                  */
/* -------------------------------------------------------------------------- */

initOidcProviderSchema();
