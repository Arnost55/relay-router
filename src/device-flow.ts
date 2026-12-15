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
  grantedBy?: "master" | "oidc";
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

interface RefreshRecord {
  grant: DeviceGrant;
  keyId: string;
  /** Refresh family id; shared by every rotation descended from one login. */
  familyId: string;
  expiresAt: number;
  /** Original grant time; preserved across rotations for the absolute family cap. */
  grantedAt: number;
}

interface ConsumedRefresh {
  familyId: string;
  keyId: string;
  expiresAt: number;
}

interface FamilyRecord {
  /** Every access key issued for this family (initial + rotations). */
  keyIds: Set<string>;
  /** Absolute family expiry, derived from the original grant time. */
  expiresAt: number;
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
const CLEANUP_INTERVAL_MS = 30_000;
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXYZ23456789";

const devices = new Map<string, DeviceRecord>();
const userCodes = new Map<string, string>();
const refreshes = new Map<string, RefreshRecord>();
const issuedKeyIds = new Map<string, number>();
const families = new Map<string, FamilyRecord>();
const consumedRefreshes = new Map<string, ConsumedRefresh>();
let lastCleanup = 0;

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

function cleanup(): void {
  const now = Date.now();
  if (
    now - lastCleanup < CLEANUP_INTERVAL_MS &&
    devices.size <= MAX_DEVICES &&
    refreshes.size <= MAX_REFRESHES &&
    families.size <= MAX_FAMILIES &&
    consumedRefreshes.size <= MAX_CONSUMED_REFRESHES
  ) {
    return;
  }
  lastCleanup = now;
  // Insertion order matches expiry order because TTLs are constant.
  for (const [hash, record] of devices) {
    if (record.expiresAt > now) break;
    devices.delete(hash);
    userCodes.delete(normalizeUserCode(record.userCode));
  }
  for (const [hash, record] of refreshes) {
    if (record.expiresAt > now) break;
    refreshes.delete(hash);
  }
  for (const [hash, record] of consumedRefreshes) {
    if (record.expiresAt > now) break;
    consumedRefreshes.delete(hash);
  }
  for (const [familyId, family] of families) {
    if (family.expiresAt > now) break;
    families.delete(familyId);
  }
  for (const [id, expiresAt] of issuedKeyIds) {
    if (expiresAt > now) break;
    issuedKeyIds.delete(id);
  }
  // Prefer evicting pending requests; approved-but-uncollected records are
  // worth keeping since the client is about to redeem them.
  if (devices.size > MAX_DEVICES) {
    for (const [hash, record] of devices) {
      if (devices.size <= MAX_DEVICES) break;
      if (record.status !== "pending") continue;
      userCodes.delete(normalizeUserCode(record.userCode));
      devices.delete(hash);
    }
  }
  while (devices.size > MAX_DEVICES) {
    const first = devices.keys().next().value;
    if (first === undefined) break;
    const record = devices.get(first);
    if (record) userCodes.delete(normalizeUserCode(record.userCode));
    devices.delete(first);
  }
  while (refreshes.size > MAX_REFRESHES) {
    const first = refreshes.keys().next().value;
    if (first === undefined) break;
    refreshes.delete(first);
  }
  while (consumedRefreshes.size > MAX_CONSUMED_REFRESHES) {
    const first = consumedRefreshes.keys().next().value;
    if (first === undefined) break;
    consumedRefreshes.delete(first);
  }
  while (families.size > MAX_FAMILIES) {
    const first = families.keys().next().value;
    if (first === undefined) break;
    families.delete(first);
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
  while (userCodes.has(normalizeUserCode(userCode)) && attempts < 10) {
    userCode = generateUserCode();
    attempts++;
  }

  const record: DeviceRecord = {
    userCode,
    clientId: input.clientId || "",
    scope: input.scope || "",
    status: "pending",
    expiresAt: Date.now() + DEVICE_TTL_MS,
    interval: DEFAULT_INTERVAL,
    lastPolledAt: 0,
  };
  devices.set(deviceHash, record);
  userCodes.set(normalizeUserCode(userCode), deviceHash);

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
  const hash = userCodes.get(normalizeUserCode(userCode));
  if (!hash) return null;
  const record = devices.get(hash);
  if (!record) return null;
  return {
    userCode: record.userCode,
    clientId: record.clientId,
    scope: record.scope,
    status: record.status,
    expiresIn: Math.max(0, Math.floor((record.expiresAt - Date.now()) / 1000)),
  };
}

export function approveDevice(userCode: string, grant: DeviceGrant): void {
  cleanup();
  const hash = userCodes.get(normalizeUserCode(userCode));
  const record = hash ? devices.get(hash) : undefined;
  if (!record) throw new DeviceFlowError("expired_token", "unknown or expired user code");
  if (record.expiresAt <= Date.now()) {
    throw new DeviceFlowError("expired_token", "user code expired");
  }
  record.status = "approved";
  record.grant = grant;
}

export function denyDevice(userCode: string): void {
  cleanup();
  const hash = userCodes.get(normalizeUserCode(userCode));
  const record = hash ? devices.get(hash) : undefined;
  if (!record) throw new DeviceFlowError("expired_token", "unknown or expired user code");
  if (record.expiresAt <= Date.now()) {
    throw new DeviceFlowError("expired_token", "user code expired");
  }
  if (record.status === "approved") {
    throw new DeviceFlowError("invalid_grant", "device request already approved");
  }
  record.status = "denied";
  record.grant = undefined;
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
  });

  const familyId = existingFamilyId ?? randomToken(16);
  let family = families.get(familyId);
  if (!family) {
    family = {
      keyIds: new Set<string>(),
      expiresAt: grantedAt + REFRESH_FAMILY_LIFETIME_MS,
    };
    families.set(familyId, family);
  }
  family.keyIds.add(key.id);

  issuedKeyIds.set(key.id, now + TOKEN_TTL_SECONDS * 1000);
  const refreshToken = randomToken(32);
  refreshes.set(hashToken(refreshToken), {
    grant,
    keyId: key.id,
    familyId,
    expiresAt: now + REFRESH_TTL_MS,
    grantedAt,
  });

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
  const family = families.get(familyId);
  families.delete(familyId);
  if (family) {
    for (const keyId of family.keyIds) {
      issuedKeyIds.delete(keyId);
      try {
        if (revokeApiKey(keyId)) revoked++;
      } catch {
        /* ignore */
      }
    }
  }
  for (const [hash, record] of refreshes) {
    if (record.familyId !== familyId) continue;
    issuedKeyIds.delete(record.keyId);
    try {
      if (revokeApiKey(record.keyId)) revoked++;
    } catch {
      /* ignore */
    }
    refreshes.delete(hash);
  }
  for (const [hash, record] of consumedRefreshes) {
    if (record.familyId === familyId) consumedRefreshes.delete(hash);
  }
  return revoked;
}

export function pollDeviceToken(deviceCode: string): TokenPayload {
  cleanup();
  const hash = hashToken(deviceCode);
  const record = devices.get(hash);
  if (!record) {
    throw new DeviceFlowError("invalid_grant", "unknown device_code");
  }
  if (record.expiresAt <= Date.now()) {
    devices.delete(hash);
    userCodes.delete(normalizeUserCode(record.userCode));
    throw new DeviceFlowError("expired_token", "device code expired");
  }
  const now = Date.now();
  if (
    record.status === "pending" &&
    record.lastPolledAt > 0 &&
    now - record.lastPolledAt < record.interval * 1000
  ) {
    record.interval = Math.min(record.interval + 5, 60);
    throw new DeviceFlowError("slow_down", "polling too quickly");
  }
  record.lastPolledAt = now;
  if (record.status === "pending") {
    throw new DeviceFlowError("authorization_pending", "authorization is pending");
  }
  if (record.status === "denied") {
    devices.delete(hash);
    userCodes.delete(normalizeUserCode(record.userCode));
    throw new DeviceFlowError("access_denied", "the user denied the request");
  }
  const grant = record.grant;
  devices.delete(hash);
  userCodes.delete(normalizeUserCode(record.userCode));
  if (!grant) {
    throw new DeviceFlowError("invalid_grant", "device authorization is incomplete");
  }
  return issueTokens(grant);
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
  const record = refreshes.get(hash);
  const now = Date.now();
  if (!record) {
    const consumed = consumedRefreshes.get(hash);
    if (consumed) {
      // A rotated refresh token was replayed: treat the whole family as
      // compromised and revoke every access key / refresh token it issued.
      revokeFamily(consumed.familyId);
      throw new DeviceFlowError("invalid_grant", "refresh token reuse detected");
    }
    throw new DeviceFlowError("invalid_grant", "invalid or expired refresh_token");
  }
  if (
    record.expiresAt <= now ||
    record.grantedAt + REFRESH_FAMILY_LIFETIME_MS <= now
  ) {
    refreshes.delete(hash);
    throw new DeviceFlowError("invalid_grant", "invalid or expired refresh_token");
  }
  let grant = record.grant;
  if (isOidcDerivedGrant(grant)) {
    const access = resolveOidcAccess(grant.groups, grant.email);
    if (!access.matched) {
      // The policy was deleted or no longer matches the captured claims.
      revokeFamily(record.familyId);
      throw new DeviceFlowError("invalid_grant", "OIDC policy no longer grants access");
    }
    grant = {
      ...grant,
      allowedModels: access.allowedModels,
      deniedModels: access.deniedModels,
      budgetUsd: access.budgetUsd,
      budgetPeriod: access.budgetPeriod,
    };
  }
  refreshes.delete(hash);
  // Remember the rotated token so a replay can be detected as reuse.
  consumedRefreshes.set(hash, {
    familyId: record.familyId,
    keyId: record.keyId,
    expiresAt: record.expiresAt,
  });
  issuedKeyIds.delete(record.keyId);
  try {
    revokeApiKey(record.keyId);
  } catch {
    /* ignore */
  }
  return issueTokens(grant, record.grantedAt, record.familyId);
}

export function revokeToken(token: string): boolean {
  let revoked = false;
  const refreshHash = hashToken(token);
  const refreshRecord = refreshes.get(refreshHash);
  if (refreshRecord) {
    if (revokeFamily(refreshRecord.familyId) > 0) revoked = true;
    revoked = true;
  }
  const consumed = consumedRefreshes.get(refreshHash);
  if (consumed) {
    if (revokeFamily(consumed.familyId) > 0) revoked = true;
    revoked = true;
  }

  const auth = resolveApiKey(token);
  if (auth && auth.id !== "master") {
    if (revokeApiKey(auth.id)) revoked = true;
    issuedKeyIds.delete(auth.id);
    for (const [familyId, family] of families) {
      if (!family.keyIds.has(auth.id)) continue;
      if (revokeFamily(familyId) > 0) revoked = true;
      break;
    }
    for (const [hash, record] of refreshes) {
      if (record.keyId === auth.id) {
        refreshes.delete(hash);
      }
    }
  }
  return revoked;
}

/** Revoke every key and refresh token issued by the device flow. */
export function revokeAllDeviceTokens(): number {
  let revoked = 0;
  for (const familyId of [...families.keys()]) {
    revoked += revokeFamily(familyId);
  }
  for (const record of refreshes.values()) {
    try {
      if (revokeApiKey(record.keyId)) revoked++;
    } catch {
      /* ignore */
    }
  }
  refreshes.clear();
  for (const id of issuedKeyIds.keys()) {
    try {
      if (revokeApiKey(id)) revoked++;
    } catch {
      /* ignore */
    }
  }
  issuedKeyIds.clear();
  consumedRefreshes.clear();
  return revoked;
}

export function resetDeviceFlow(): void {
  devices.clear();
  userCodes.clear();
  refreshes.clear();
  issuedKeyIds.clear();
  families.clear();
  consumedRefreshes.clear();
}
