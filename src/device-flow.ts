import { createApiKey, resolveApiKey, revokeApiKey } from "./keys";

export interface DeviceGrant {
  sub: string;
  name: string;
  email?: string;
  groups: string[];
  allowedModels: string[];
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
  expiresAt: number;
}

const DEVICE_TTL_MS = 10 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TOKEN_TTL_SECONDS = 3600;
const DEFAULT_INTERVAL = 5;
const MAX_DEVICES = 10_000;
const MAX_REFRESHES = 10_000;
const CLEANUP_INTERVAL_MS = 30_000;
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXYZ23456789";

const devices = new Map<string, DeviceRecord>();
const userCodes = new Map<string, string>();
const refreshes = new Map<string, RefreshRecord>();
const issuedKeyIds = new Map<string, number>();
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
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let raw = "";
  for (const byte of bytes) {
    raw += USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length]!;
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

function cleanup(): void {
  const now = Date.now();
  if (
    now - lastCleanup < CLEANUP_INTERVAL_MS &&
    devices.size <= MAX_DEVICES &&
    refreshes.size <= MAX_REFRESHES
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
  for (const [id, expiresAt] of issuedKeyIds) {
    if (expiresAt > now) break;
    issuedKeyIds.delete(id);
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

function issueTokens(grant: DeviceGrant): TokenPayload {
  const name = grant.email || grant.name || grant.sub || "Device session";
  const { secret, key } = createApiKey({
    name,
    scope: grant.scope,
    allowedModels: grant.allowedModels,
    expiresAt: new Date(Date.now() + TOKEN_TTL_SECONDS * 1000).toISOString(),
  });

  issuedKeyIds.set(key.id, Date.now() + TOKEN_TTL_SECONDS * 1000);
  const refreshToken = randomToken(32);
  refreshes.set(hashToken(refreshToken), {
    grant,
    keyId: key.id,
    expiresAt: Date.now() + REFRESH_TTL_MS,
  });

  return {
    access_token: secret,
    token_type: "Bearer",
    expires_in: TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
    scope: grant.scope === "admin" ? "admin inference" : "inference",
  };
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

export function refreshAccessToken(refreshToken: string): TokenPayload {
  cleanup();
  const hash = hashToken(refreshToken);
  const record = refreshes.get(hash);
  if (!record || record.expiresAt <= Date.now()) {
    if (record) refreshes.delete(hash);
    throw new DeviceFlowError("invalid_grant", "invalid or expired refresh_token");
  }
  refreshes.delete(hash);
  issuedKeyIds.delete(record.keyId);
  try {
    revokeApiKey(record.keyId);
  } catch {
    /* ignore */
  }
  return issueTokens(record.grant);
}

export function revokeToken(token: string): boolean {
  let revoked = false;
  const refreshHash = hashToken(token);
  if (refreshes.delete(refreshHash)) revoked = true;

  const auth = resolveApiKey(token);
  if (auth && auth.id !== "master") {
    if (revokeApiKey(auth.id)) revoked = true;
    issuedKeyIds.delete(auth.id);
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
  return revoked;
}

export function resetDeviceFlow(): void {
  devices.clear();
  userCodes.clear();
  refreshes.clear();
  issuedKeyIds.clear();
}
