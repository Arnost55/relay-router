import { db } from "./db";
import { createApiKey, resolveApiKey, revokeApiKey } from "./keys";
import { resolveOidcAccess } from "./policies";

export interface DeviceGrant {
  sub: string;
  name: string;
  email?: string;
  groups: string[];
  allowedModels: string[];
  /** Deny globs from the approving principal's OIDC policy (always win). */
  deniedModels?: string[];
  /** Budget from the approving principal's OIDC policy (0 = unlimited). */
  budgetUsd?: number;
  budgetPeriod?: string;
  /** Who approved the grant; set by the approve route, inferred when absent. */
  grantedBy?: "master" | "oidc" | "local";
  /** Local Relay account this grant belongs to, when approved by a local user. */
  localUserId?: string;
  scope: "inference" | "admin";
}

interface DeviceRecord {
  userCode: string;
  clientId: string;
  scope: string;
  status: "pending" | "approved" | "denied";
  expiresAt: number;
  interval: number;
  lastPolledAt: number;
  grant?: DeviceGrant;
}

interface DeviceRow {
  token_hash: string;
  user_code: string;
  user_code_norm: string;
  client_id: string;
  scope: string;
  status: "pending" | "approved" | "denied";
  expires_at: string;
  interval_sec: number;
  last_polled_at: string | null;
  grant_json: string | null;
}

interface RefreshRow {
  token_hash: string;
  grant_json: string;
  key_id: string;
  family_id: string;
  expires_at: string;
  granted_at: string;
}

interface FamilyRow {
  family_id: string;
  key_ids: string;
  expires_at: string;
  local_user_id?: string | null;
}

interface ConsumedRow {
  token_hash: string;
  family_id: string;
  key_id: string;
  expires_at: string;
}

const DEVICE_TTL_MS = 10 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Absolute lifetime of a refresh family, regardless of rotations. */
const REFRESH_FAMILY_LIFETIME_MS = REFRESH_TTL_MS;
const TOKEN_TTL_SECONDS = 3600;
const DEFAULT_INTERVAL = 5;
const MAX_DEVICES = 10_000;
const MAX_REFRESHES = 10_000;
const MAX_FAMILIES = 10_000;
const MAX_CONSUMED_REFRESHES = 20_000;
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXYZ23456789";

const SCHEMA_SQLITE = `
CREATE TABLE IF NOT EXISTS device_flow_devices (
  token_hash TEXT PRIMARY KEY,
  user_code TEXT NOT NULL,
  user_code_norm TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  expires_at TEXT NOT NULL,
  interval_sec INTEGER NOT NULL DEFAULT 5,
  last_polled_at TEXT,
  grant_json TEXT
);
CREATE TABLE IF NOT EXISTS device_flow_refreshes (
  token_hash TEXT PRIMARY KEY,
  grant_json TEXT NOT NULL,
  key_id TEXT NOT NULL,
  family_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  granted_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS device_flow_families (
  family_id TEXT PRIMARY KEY,
  key_ids TEXT NOT NULL DEFAULT '[]',
  expires_at TEXT NOT NULL,
  local_user_id TEXT
);
CREATE TABLE IF NOT EXISTS device_flow_consumed_refreshes (
  token_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS device_flow_issued_keys (
  key_id TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dff_devices_expires ON device_flow_devices(expires_at);
CREATE INDEX IF NOT EXISTS idx_dff_refreshes_expires ON device_flow_refreshes(expires_at);
CREATE INDEX IF NOT EXISTS idx_dff_refreshes_family ON device_flow_refreshes(family_id);
CREATE INDEX IF NOT EXISTS idx_dff_families_expires ON device_flow_families(expires_at);
CREATE INDEX IF NOT EXISTS idx_dff_consumed_expires ON device_flow_consumed_refreshes(expires_at);
CREATE INDEX IF NOT EXISTS idx_dff_issued_expires ON device_flow_issued_keys(expires_at);
`;

const SCHEMA_POSTGRES = `
CREATE TABLE IF NOT EXISTS device_flow_devices (
  token_hash TEXT PRIMARY KEY,
  user_code TEXT NOT NULL,
  user_code_norm TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  expires_at TEXT NOT NULL,
  interval_sec INTEGER NOT NULL DEFAULT 5,
  last_polled_at TEXT,
  grant_json TEXT
);
CREATE TABLE IF NOT EXISTS device_flow_refreshes (
  token_hash TEXT PRIMARY KEY,
  grant_json TEXT NOT NULL,
  key_id TEXT NOT NULL,
  family_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  granted_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS device_flow_families (
  family_id TEXT PRIMARY KEY,
  key_ids TEXT NOT NULL DEFAULT '[]',
  expires_at TEXT NOT NULL,
  local_user_id TEXT
);
CREATE TABLE IF NOT EXISTS device_flow_consumed_refreshes (
  token_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS device_flow_issued_keys (
  key_id TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dff_devices_expires ON device_flow_devices(expires_at);
CREATE INDEX IF NOT EXISTS idx_dff_refreshes_expires ON device_flow_refreshes(expires_at);
CREATE INDEX IF NOT EXISTS idx_dff_refreshes_family ON device_flow_refreshes(family_id);
CREATE INDEX IF NOT EXISTS idx_dff_families_expires ON device_flow_families(expires_at);
CREATE INDEX IF NOT EXISTS idx_dff_consumed_expires ON device_flow_consumed_refreshes(expires_at);
CREATE INDEX IF NOT EXISTS idx_dff_issued_expires ON device_flow_issued_keys(expires_at);
`;

db.exec((db as any).dialect === "postgres" ? SCHEMA_POSTGRES : SCHEMA_SQLITE);

function ensureDeviceFlowSchema(): void {
  if ((db as any).dialect === "postgres") {
    db.exec(
      "ALTER TABLE device_flow_families ADD COLUMN IF NOT EXISTS local_user_id TEXT",
    );
  } else {
    const columns = db
      .query<{ name: string }, []>("PRAGMA table_info(device_flow_families)")
      .all();
    if (!columns.some((column) => column.name === "local_user_id")) {
      db.exec("ALTER TABLE device_flow_families ADD COLUMN local_user_id TEXT");
    }
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_dff_families_user ON device_flow_families(local_user_id)",
  );
}
ensureDeviceFlowSchema();

export class DeviceFlowError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "DeviceFlowError";
    this.code = code;
  }
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken(bytes = 32): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return base64url(buffer);
}

function hashToken(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

function normalizeUserCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function msOf(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseGrant(raw: string | null): DeviceGrant | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as DeviceGrant)
      : null;
  } catch {
    return null;
  }
}

function parseKeyIds(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function generateUserCode(): string {
  const alphabet = USER_CODE_ALPHABET;
  const length = alphabet.length;
  // Rejection sampling: 256 is not a multiple of 40, so discard bytes above
  // the largest multiple to keep every character uniformly distributed.
  const limit = 256 - (256 % length);
  let raw = "";
  while (raw.length < 8) {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte >= limit) continue;
      raw += alphabet[byte % length]!;
      if (raw.length === 8) break;
    }
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

function userCodeTaken(normalized: string): boolean {
  return !!db
    .query<{ token_hash: string }, [string]>(
      "SELECT token_hash FROM device_flow_devices WHERE user_code_norm = ? LIMIT 1",
    )
    .get(normalized);
}

function countRows(table: string): number {
  const row = db
    .query<{ count: number | string }, []>(`SELECT COUNT(*) AS count FROM ${table}`)
    .get();
  return Number(row?.count ?? 0);
}

function deleteOldestRows(
  table: string,
  keyColumn: string,
  count: number,
  pendingOnly = false,
): void {
  if (count <= 0) return;
  const where = pendingOnly ? "WHERE status = 'pending'" : "";
  db.run(
    `DELETE FROM ${table} WHERE ${keyColumn} IN (SELECT ${keyColumn} FROM ${table} ${where} ORDER BY expires_at ASC LIMIT ?)`,
    [count],
  );
}

function enforceMaxRows(
  table: string,
  keyColumn: string,
  max: number,
  pendingPreference = false,
): void {
  let excess = countRows(table) - max;
  if (excess <= 0) return;
  if (pendingPreference) {
    deleteOldestRows(table, keyColumn, excess, true);
    excess = countRows(table) - max;
  }
  if (excess > 0) deleteOldestRows(table, keyColumn, excess);
}

let lastCleanupAt = 0;
const CLEANUP_INTERVAL_MS = 60_000;

function cleanup(): void {
  const now = Date.now();
  if (now - lastCleanupAt < CLEANUP_INTERVAL_MS) return;
  lastCleanupAt = now;
  const nowIso = iso(now);
  db.run("DELETE FROM device_flow_devices WHERE expires_at <= ?", [nowIso]);
  db.run("DELETE FROM device_flow_refreshes WHERE expires_at <= ?", [nowIso]);
  db.run("DELETE FROM device_flow_consumed_refreshes WHERE expires_at <= ?", [
    nowIso,
  ]);
  db.run("DELETE FROM device_flow_families WHERE expires_at <= ?", [nowIso]);
  db.run("DELETE FROM device_flow_issued_keys WHERE expires_at <= ?", [nowIso]);
  // Prefer evicting pending requests; approved-but-uncollected records are
  // worth keeping since the client is about to redeem them.
  enforceMaxRows("device_flow_devices", "token_hash", MAX_DEVICES, true);
  enforceMaxRows("device_flow_refreshes", "token_hash", MAX_REFRESHES);
  enforceMaxRows(
    "device_flow_consumed_refreshes",
    "token_hash",
    MAX_CONSUMED_REFRESHES,
  );
  enforceMaxRows("device_flow_families", "family_id", MAX_FAMILIES);
}

function localUserIsActive(userId: string): boolean {
  try {
    const row = db
      .query<{ status: string }, [string]>(
        "SELECT status FROM users WHERE id = ?",
      )
      .get(userId);
    return !!row && row.status === "active";
  } catch {
    return false;
  }
}

export interface DeviceAuthorizationResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

export function startDeviceAuthorization(input: {
  clientId?: string;
  scope?: string;
  verificationUri: string;
}): DeviceAuthorizationResponse {
  cleanup();
  const deviceCode = randomToken(32);
  const deviceHash = hashToken(deviceCode);

  let userCode = generateUserCode();
  let attempts = 0;
  while (userCodeTaken(normalizeUserCode(userCode)) && attempts < 10) {
    userCode = generateUserCode();
    attempts++;
  }

  const now = Date.now();
  db.run(
    `INSERT INTO device_flow_devices
       (token_hash, user_code, user_code_norm, client_id, scope, status, expires_at, interval_sec, last_polled_at, grant_json)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, NULL, NULL)`,
    [
      deviceHash,
      userCode,
      normalizeUserCode(userCode),
      input.clientId || "",
      input.scope || "",
      iso(now + DEVICE_TTL_MS),
      DEFAULT_INTERVAL,
    ],
  );

  const verificationUri = input.verificationUri;
  const separator = verificationUri.includes("?") ? "&" : "?";
  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: verificationUri,
    verification_uri_complete: `${verificationUri}${separator}user_code=${encodeURIComponent(userCode)}`,
    expires_in: Math.floor(DEVICE_TTL_MS / 1000),
    interval: DEFAULT_INTERVAL,
  };
}

export interface PendingDeviceInfo {
  userCode: string;
  clientId: string;
  scope: string;
  status: DeviceRecord["status"];
  expiresIn: number;
}

export function getDeviceInfoByUserCode(userCode: string): PendingDeviceInfo | null {
  cleanup();
  const row = db
    .query<DeviceRow, [string]>(
      "SELECT * FROM device_flow_devices WHERE user_code_norm = ? LIMIT 1",
    )
    .get(normalizeUserCode(userCode));
  if (!row) return null;
  return {
    userCode: row.user_code,
    clientId: row.client_id,
    scope: row.scope,
    status: row.status,
    expiresIn: Math.max(0, Math.floor((msOf(row.expires_at) - Date.now()) / 1000)),
  };
}

export function approveDevice(userCode: string, grant: DeviceGrant): void {
  cleanup();
  const row = db
    .query<DeviceRow, [string]>(
      "SELECT * FROM device_flow_devices WHERE user_code_norm = ? LIMIT 1",
    )
    .get(normalizeUserCode(userCode));
  if (!row) throw new DeviceFlowError("expired_token", "unknown or expired user code");
  if (msOf(row.expires_at) <= Date.now()) {
    throw new DeviceFlowError("expired_token", "user code expired");
  }
  db.run(
    "UPDATE device_flow_devices SET status = 'approved', grant_json = ? WHERE token_hash = ?",
    [JSON.stringify(grant), row.token_hash],
  );
}

export function denyDevice(userCode: string): void {
  cleanup();
  const row = db
    .query<DeviceRow, [string]>(
      "SELECT * FROM device_flow_devices WHERE user_code_norm = ? LIMIT 1",
    )
    .get(normalizeUserCode(userCode));
  if (!row) throw new DeviceFlowError("expired_token", "unknown or expired user code");
  if (msOf(row.expires_at) <= Date.now()) {
    throw new DeviceFlowError("expired_token", "user code expired");
  }
  if (row.status === "approved") {
    throw new DeviceFlowError("invalid_grant", "device request already approved");
  }
  db.run(
    "UPDATE device_flow_devices SET status = 'denied', grant_json = NULL WHERE token_hash = ?",
    [row.token_hash],
  );
}

interface TokenPayload {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

function issueTokens(
  grant: DeviceGrant,
  grantedAt = Date.now(),
  existingFamilyId?: string,
): TokenPayload {
  const now = Date.now();
  const name = grant.email || grant.name || grant.sub || "Device session";
  const { secret, key } = createApiKey({
    name,
    scope: grant.scope,
    allowedModels: grant.allowedModels,
    deniedModels: grant.deniedModels,
    budgetUsd: grant.budgetUsd,
    budgetPeriod: grant.budgetPeriod,
    expiresAt: new Date(now + TOKEN_TTL_SECONDS * 1000).toISOString(),
    localUserId: grant.localUserId ?? null,
  });

  const familyId = existingFamilyId ?? randomToken(16);
  const familyExpiresAt = grantedAt + REFRESH_FAMILY_LIFETIME_MS;
  const family = db
    .query<FamilyRow, [string]>(
      "SELECT * FROM device_flow_families WHERE family_id = ?",
    )
    .get(familyId);
  if (!family) {
    db.run(
      "INSERT INTO device_flow_families (family_id, key_ids, expires_at, local_user_id) VALUES (?, ?, ?, ?)",
      [
        familyId,
        JSON.stringify([key.id]),
        iso(familyExpiresAt),
        grant.localUserId ?? null,
      ],
    );
  } else {
    const keyIds = parseKeyIds(family.key_ids);
    if (!keyIds.includes(key.id)) keyIds.push(key.id);
    db.run(
      "UPDATE device_flow_families SET key_ids = ?, expires_at = ?, local_user_id = ? WHERE family_id = ?",
      [
        JSON.stringify(keyIds),
        iso(familyExpiresAt),
        grant.localUserId ?? family.local_user_id ?? null,
        familyId,
      ],
    );
  }

  db.run(
    "INSERT INTO device_flow_issued_keys (key_id, expires_at) VALUES (?, ?)",
    [key.id, iso(now + TOKEN_TTL_SECONDS * 1000)],
  );

  const refreshToken = randomToken(32);
  db.run(
    `INSERT INTO device_flow_refreshes
       (token_hash, grant_json, key_id, family_id, expires_at, granted_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      hashToken(refreshToken),
      JSON.stringify(grant),
      key.id,
      familyId,
      iso(now + REFRESH_TTL_MS),
      iso(grantedAt),
    ],
  );

  return {
    access_token: secret,
    token_type: "Bearer",
    expires_in: TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
    scope: grant.scope === "admin" ? "admin inference" : "inference",
  };
}

/**
 * Revoke every access key and refresh token belonging to one family. Used for
 * refresh-token reuse detection, policy revocation and explicit revocation.
 */
function revokeFamily(familyId: string): number {
  let revoked = 0;
  const family = db
    .query<FamilyRow, [string]>(
      "SELECT * FROM device_flow_families WHERE family_id = ?",
    )
    .get(familyId);
  db.run("DELETE FROM device_flow_families WHERE family_id = ?", [familyId]);

  const keyIds = new Set<string>();
  if (family) {
    for (const id of parseKeyIds(family.key_ids)) keyIds.add(id);
  }
  const refreshRows = db
    .query<{ key_id: string }, [string]>(
      "SELECT key_id FROM device_flow_refreshes WHERE family_id = ?",
    )
    .all(familyId);
  for (const row of refreshRows) keyIds.add(row.key_id);

  for (const keyId of keyIds) {
    db.run("DELETE FROM device_flow_issued_keys WHERE key_id = ?", [keyId]);
    try {
      if (revokeApiKey(keyId)) revoked++;
    } catch {
      /* ignore */
    }
  }
  db.run("DELETE FROM device_flow_refreshes WHERE family_id = ?", [familyId]);
  db.run("DELETE FROM device_flow_consumed_refreshes WHERE family_id = ?", [
    familyId,
  ]);
  return revoked;
}

export function revokeDeviceFlowFamiliesForUser(userId: string): number {
  if (!userId) return 0;
  const rows = db
    .query<{ family_id: string }, [string]>(
      "SELECT family_id FROM device_flow_families WHERE local_user_id = ?",
    )
    .all(userId);
  let revoked = 0;
  for (const row of rows) revoked += revokeFamily(row.family_id);
  return revoked;
}

export function pollDeviceToken(deviceCode: string): TokenPayload {
  cleanup();
  const hash = hashToken(deviceCode);
  const row = db
    .query<DeviceRow, [string]>(
      "SELECT * FROM device_flow_devices WHERE token_hash = ?",
    )
    .get(hash);
  if (!row) {
    throw new DeviceFlowError("invalid_grant", "unknown device_code");
  }
  const now = Date.now();
  if (msOf(row.expires_at) <= now) {
    db.run("DELETE FROM device_flow_devices WHERE token_hash = ?", [hash]);
    throw new DeviceFlowError("expired_token", "device code expired");
  }
  const lastPolledAt = msOf(row.last_polled_at);
  if (
    row.status === "pending" &&
    lastPolledAt > 0 &&
    now - lastPolledAt < row.interval_sec * 1000
  ) {
    const nextInterval = Math.min(row.interval_sec + 5, 60);
    db.run(
      "UPDATE device_flow_devices SET interval_sec = ? WHERE token_hash = ?",
      [nextInterval, hash],
    );
    throw new DeviceFlowError("slow_down", "polling too quickly");
  }
  db.run(
    "UPDATE device_flow_devices SET last_polled_at = ? WHERE token_hash = ?",
    [iso(now), hash],
  );
  if (row.status === "pending") {
    throw new DeviceFlowError("authorization_pending", "authorization is pending");
  }
  if (row.status === "denied") {
    db.run("DELETE FROM device_flow_devices WHERE token_hash = ?", [hash]);
    throw new DeviceFlowError("access_denied", "the user denied the request");
  }
  const grant = parseGrant(row.grant_json);
  if (!grant) {
    db.run("DELETE FROM device_flow_devices WHERE token_hash = ?", [hash]);
    throw new DeviceFlowError(
      "invalid_grant",
      "device authorization is incomplete",
    );
  }
  if (grant.localUserId && !localUserIsActive(grant.localUserId)) {
    db.run("DELETE FROM device_flow_devices WHERE token_hash = ?", [hash]);
    throw new DeviceFlowError(
      "invalid_grant",
      "local account is no longer active",
    );
  }
  return db.transaction(() => {
    const deleted = db.run(
      "DELETE FROM device_flow_devices WHERE token_hash = ? AND status = 'approved'",
      [hash],
    );
    if (deleted.changes === 0) {
      throw new DeviceFlowError(
        "invalid_grant",
        "device authorization is incomplete",
      );
    }
    return issueTokens(grant);
  })();
}

/**
 * OIDC-derived grants re-evaluate the stored policy on every refresh (claims
 * are the ones captured at approval; IdP-side group removal takes effect when
 * the refresh family's absolute lifetime ends). Master-key device grants are
 * approved by the master key and stay unrestricted.
 */
function isOidcDerivedGrant(grant: DeviceGrant): boolean {
  if (grant.grantedBy) return grant.grantedBy === "oidc";
  if (grant.sub === "admin" || grant.sub === "master") return false;
  return (grant.groups ?? []).length > 0 || !!grant.email;
}

export function refreshAccessToken(refreshToken: string): TokenPayload {
  cleanup();
  const hash = hashToken(refreshToken);
  const record = db
    .query<RefreshRow, [string]>(
      "SELECT * FROM device_flow_refreshes WHERE token_hash = ?",
    )
    .get(hash);
  const now = Date.now();
  if (!record) {
    const consumed = db
      .query<ConsumedRow, [string]>(
        "SELECT * FROM device_flow_consumed_refreshes WHERE token_hash = ?",
      )
      .get(hash);
    if (consumed) {
      // A rotated refresh token was replayed: treat the whole family as
      // compromised and revoke every access key / refresh token it issued.
      revokeFamily(consumed.family_id);
      throw new DeviceFlowError("invalid_grant", "refresh token reuse detected");
    }
    throw new DeviceFlowError("invalid_grant", "invalid or expired refresh_token");
  }
  const grantedAt = msOf(record.granted_at);
  if (
    msOf(record.expires_at) <= now ||
    grantedAt + REFRESH_FAMILY_LIFETIME_MS <= now
  ) {
    db.run("DELETE FROM device_flow_refreshes WHERE token_hash = ?", [hash]);
    throw new DeviceFlowError("invalid_grant", "invalid or expired refresh_token");
  }
  let grant = parseGrant(record.grant_json);
  if (!grant) {
    db.run("DELETE FROM device_flow_refreshes WHERE token_hash = ?", [hash]);
    throw new DeviceFlowError("invalid_grant", "invalid or expired refresh_token");
  }
  if (grant.localUserId && !localUserIsActive(grant.localUserId)) {
    revokeFamily(record.family_id);
    throw new DeviceFlowError("invalid_grant", "local account is no longer active");
  }
  if (isOidcDerivedGrant(grant)) {
    const access = resolveOidcAccess(grant.groups, grant.email);
    if (!access.matched) {
      // The policy was deleted or no longer matches the captured claims.
      revokeFamily(record.family_id);
      throw new DeviceFlowError(
        "invalid_grant",
        "OIDC policy no longer grants access",
      );
    }
    grant = {
      ...grant,
      allowedModels: access.allowedModels,
      deniedModels: access.deniedModels,
      budgetUsd: access.budgetUsd,
      budgetPeriod: access.budgetPeriod,
    };
  }
  const rotatedGrant = grant;
  return db.transaction(() => {
    db.run("DELETE FROM device_flow_refreshes WHERE token_hash = ?", [hash]);
    // Remember the rotated token so a replay can be detected as reuse.
    db.run(
      `INSERT INTO device_flow_consumed_refreshes
         (token_hash, family_id, key_id, expires_at)
       VALUES (?, ?, ?, ?)`,
      [hash, record.family_id, record.key_id, record.expires_at],
    );
    db.run("DELETE FROM device_flow_issued_keys WHERE key_id = ?", [
      record.key_id,
    ]);
    try {
      revokeApiKey(record.key_id);
    } catch {
      /* ignore */
    }
    return issueTokens(rotatedGrant, grantedAt, record.family_id);
  })();
}

export function revokeToken(token: string): boolean {
  let revoked = false;
  const refreshHash = hashToken(token);
  const refreshRecord = db
    .query<RefreshRow, [string]>(
      "SELECT * FROM device_flow_refreshes WHERE token_hash = ?",
    )
    .get(refreshHash);
  if (refreshRecord) {
    if (revokeFamily(refreshRecord.family_id) > 0) revoked = true;
    revoked = true;
  }
  const consumed = db
    .query<ConsumedRow, [string]>(
      "SELECT * FROM device_flow_consumed_refreshes WHERE token_hash = ?",
    )
    .get(refreshHash);
  if (consumed) {
    if (revokeFamily(consumed.family_id) > 0) revoked = true;
    revoked = true;
  }

  const auth = resolveApiKey(token);
  if (auth && auth.id !== "master") {
    if (revokeApiKey(auth.id)) revoked = true;
    db.run("DELETE FROM device_flow_issued_keys WHERE key_id = ?", [auth.id]);
    const families = db
      .query<FamilyRow, []>("SELECT * FROM device_flow_families")
      .all();
    for (const family of families) {
      if (!parseKeyIds(family.key_ids).includes(auth.id)) continue;
      if (revokeFamily(family.family_id) > 0) revoked = true;
      break;
    }
    db.run("DELETE FROM device_flow_refreshes WHERE key_id = ?", [auth.id]);
  }
  return revoked;
}

/** Revoke every key and refresh token issued by the device flow. */
export function revokeAllDeviceTokens(): number {
  let revoked = 0;
  const families = db
    .query<FamilyRow, []>("SELECT * FROM device_flow_families")
    .all();
  for (const family of families) {
    revoked += revokeFamily(family.family_id);
  }
  const refreshes = db
    .query<{ key_id: string }, []>("SELECT key_id FROM device_flow_refreshes")
    .all();
  for (const row of refreshes) {
    try {
      if (revokeApiKey(row.key_id)) revoked++;
    } catch {
      /* ignore */
    }
  }
  db.run("DELETE FROM device_flow_refreshes");
  const issued = db
    .query<{ key_id: string }, []>("SELECT key_id FROM device_flow_issued_keys")
    .all();
  for (const row of issued) {
    try {
      if (revokeApiKey(row.key_id)) revoked++;
    } catch {
      /* ignore */
    }
  }
  db.run("DELETE FROM device_flow_issued_keys");
  db.run("DELETE FROM device_flow_consumed_refreshes");
  return revoked;
}

export function resetDeviceFlow(): void {
  lastCleanupAt = 0;
  db.run("DELETE FROM device_flow_devices");
  db.run("DELETE FROM device_flow_refreshes");
  db.run("DELETE FROM device_flow_families");
  db.run("DELETE FROM device_flow_consumed_refreshes");
  db.run("DELETE FROM device_flow_issued_keys");
}
