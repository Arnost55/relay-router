/**
 * Relay's built-in OpenID Connect Provider core: signing-key management,
 * ES256 JWT minting/verification, local user sessions, invite helpers,
 * registration validation, and authorization-code / refresh-token grants.
 *
 * This module must NOT import `auth.ts` (auth.ts imports this module to grant
 * local admin sessions access to `/admin`), nor `routes/oauth.ts` (oauth.ts
 * dispatches provider grant types here).
 */

import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import * as dbm from "./oidc-provider-db";
import {
  base64url,
  decodeJwt,
  generateEs256Key,
  hashPassword,
  hashToken,
  importEs256PrivateKey,
  importEs256PublicKey,
  randomToken,
  safeEqual,
  sha256Hex,
  signEs256Jwt,
  verifyEs256JwtSignature,
  verifyPassword,
} from "./oidc-provider-crypto";
import { decryptSecret, encryptSecret } from "./secrets";
import { isSecureCookieEnabled } from "./middleware";
import { publicOrigin } from "./oidc-login";

export const USER_SESSION_COOKIE_NAME = "relay_user_session";

export const OIDC_SUPPORTED_SCOPES = [
  "openid",
  "profile",
  "email",
  "groups",
  "offline_access",
  "account_sync",
] as const;

export const OIDC_DEFAULT_CLIENT_SCOPES = OIDC_SUPPORTED_SCOPES.join(" ");

export const USER_STATUSES = ["active", "disabled"] as const;

/* -------------------------------------------------------------------------- */
/* Config re-exports                                                          */
/* -------------------------------------------------------------------------- */

export const getOidcProviderConfig = dbm.getProviderConfig;
export const saveOidcProviderConfig = dbm.saveProviderConfig;
export const getRegistrationPolicy = dbm.getRegistrationPolicy;
export const saveRegistrationPolicy = dbm.saveRegistrationPolicy;

/**
 * True before any local account exists. In this state `/register` is the
 * first-run setup flow and creates the first account in the admin role,
 * bypassing invite/waitlist/domain restrictions and email verification (which
 * Relay does not implement).
 */
export function needsFirstAdminSetup(): boolean {
  return dbm.countUsers() === 0;
}

export function isProviderEnabled(): boolean {
  return dbm.getProviderConfig().enabled;
}

export function getProviderIssuer(c: Context): string {
  const configured = dbm.getProviderConfig().issuer;
  return configured || publicOrigin(c);
}

/* -------------------------------------------------------------------------- */
/* Signing keys                                                               */
/* -------------------------------------------------------------------------- */

interface SigningKeyCache {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: Record<string, unknown>;
}

let signingKeyCache: SigningKeyCache | null = null;
let signingKeyInflight: Promise<SigningKeyCache> | null = null;
const publicKeyCache = new Map<string, CryptoKey>();

export function resetProviderCaches(): void {
  signingKeyCache = null;
  signingKeyInflight = null;
  publicKeyCache.clear();
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* ignore */
  }
  return null;
}

async function loadSigningKeyFromRow(
  row: dbm.ProviderKeyRow,
): Promise<SigningKeyCache | null> {
  try {
    const publicJwk = parseJsonObject(row.public_jwk);
    if (!publicJwk) return null;
    const decrypted = decryptSecret(row.private_jwk_encrypted);
    if (!decrypted) return null;
    const privateJwk = parseJsonObject(decrypted);
    if (!privateJwk) return null;
    const privateKey = await importEs256PrivateKey(privateJwk);
    return {
      kid: row.kid,
      privateKey,
      publicJwk: { ...publicJwk, kid: row.kid, use: "sig", alg: "ES256" },
    };
  } catch {
    return null;
  }
}

async function ensureSigningKey(): Promise<SigningKeyCache> {
  if (signingKeyCache) return signingKeyCache;
  if (signingKeyInflight) return signingKeyInflight;
  const promise = (async () => {
    const rows = dbm.listProviderKeyRows();
    for (const row of rows) {
      if (row.alg !== "ES256") continue;
      const loaded = await loadSigningKeyFromRow(row);
      if (loaded) {
        signingKeyCache = loaded;
        return loaded;
      }
    }
    const material = await generateEs256Key();
    dbm.insertProviderKeyRow({
      kid: material.kid,
      alg: "ES256",
      public_jwk: JSON.stringify(material.publicJwk),
      private_jwk_encrypted: encryptSecret(JSON.stringify(material.privateJwk)),
    });
    const privateKey = await importEs256PrivateKey(material.privateJwk);
    const entry: SigningKeyCache = {
      kid: material.kid,
      privateKey,
      publicJwk: material.publicJwk,
    };
    signingKeyCache = entry;
    return entry;
  })();
  signingKeyInflight = promise;
  try {
    return await promise;
  } finally {
    signingKeyInflight = null;
  }
}

export async function getPublicJwks(): Promise<{
  keys: Record<string, unknown>[];
}> {
  let rows = dbm.listProviderKeyRows();
  if (rows.length === 0) {
    await ensureSigningKey();
    rows = dbm.listProviderKeyRows();
  }
  const keys: Record<string, unknown>[] = [];
  for (const row of rows) {
    const jwk = parseJsonObject(row.public_jwk);
    if (!jwk) continue;
    keys.push({ ...jwk, kid: row.kid, use: "sig", alg: "ES256" });
  }
  return { keys };
}

async function getPublicKeyForKid(kid?: string): Promise<CryptoKey[]> {
  let rows = dbm.listProviderKeyRows();
  if (rows.length === 0) {
    await ensureSigningKey();
    rows = dbm.listProviderKeyRows();
  }
  const candidates = kid ? rows.filter((row) => row.kid === kid) : rows;
  const chosen = candidates.length > 0 ? candidates : rows;
  const keys: CryptoKey[] = [];
  for (const row of chosen) {
    const cacheKey = `${row.kid}:${row.public_jwk}`;
    let key = publicKeyCache.get(cacheKey);
    if (!key) {
      const jwk = parseJsonObject(row.public_jwk);
      if (!jwk) continue;
      try {
        key = await importEs256PublicKey(jwk);
        if (publicKeyCache.size >= 128) publicKeyCache.clear();
        publicKeyCache.set(cacheKey, key);
      } catch {
        continue;
      }
    }
    keys.push(key);
  }
  return keys;
}

/* -------------------------------------------------------------------------- */
/* JWT minting / verification                                                 */
/* -------------------------------------------------------------------------- */

export class ProviderJwtError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderJwtError";
  }
}

function baseClaims(
  issuer: string,
  clientId: string,
  user: dbm.UserView,
  scope: string,
  ttlSec: number,
  tokenUse: "access" | "id",
): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: issuer,
    sub: user.id,
    aud: clientId,
    iat: now,
    exp: now + Math.max(1, Math.floor(ttlSec)),
    token_use: tokenUse,
    scope,
    email: user.email,
    email_verified: false,
    name: user.display_name || user.username || user.email,
    preferred_username: user.username || user.email,
    groups: user.groups,
    roles: user.role_slug ? [user.role_slug] : [],
  };
}

async function mintAccessToken(
  issuer: string,
  clientId: string,
  user: dbm.UserView,
  scope: string,
  ttlSec: number,
): Promise<string> {
  const key = await ensureSigningKey();
  const payload = baseClaims(issuer, clientId, user, scope, ttlSec, "access");
  return signEs256Jwt(payload, key.privateKey, key.kid);
}

async function mintIdToken(
  issuer: string,
  clientId: string,
  user: dbm.UserView,
  scope: string,
  ttlSec: number,
  nonce: string | null,
  authTime?: number,
): Promise<string> {
  const key = await ensureSigningKey();
  const payload = baseClaims(issuer, clientId, user, scope, ttlSec, "id");
  payload.auth_time = authTime ?? Math.floor(Date.now() / 1000);
  if (nonce) payload.nonce = nonce;
  return signEs256Jwt(payload, key.privateKey, key.kid);
}

export async function verifyProviderJwt(
  token: string,
  expectedIssuer?: string | string[],
): Promise<Record<string, unknown>> {
  let decoded;
  try {
    decoded = decodeJwt(token);
  } catch {
    throw new ProviderJwtError("malformed JWT");
  }
  if (decoded.header.alg !== "ES256") {
    throw new ProviderJwtError("unsupported JWT algorithm");
  }
  const payload = decoded.payload;
  const now = Math.floor(Date.now() / 1000);
  const exp = typeof payload.exp === "number" ? payload.exp : NaN;
  if (!Number.isFinite(exp) || now > exp + 5) {
    throw new ProviderJwtError("token expired");
  }
  if (typeof payload.nbf === "number" && now + 60 < payload.nbf) {
    throw new ProviderJwtError("token not yet valid");
  }
  if (expectedIssuer) {
    const allowed = Array.isArray(expectedIssuer)
      ? expectedIssuer
      : [expectedIssuer];
    const iss = typeof payload.iss === "string" ? payload.iss : "";
    if (!iss || !allowed.includes(iss)) {
      throw new ProviderJwtError("token issuer mismatch");
    }
  }
  const kid =
    typeof decoded.header.kid === "string" ? decoded.header.kid : undefined;
  const keys = await getPublicKeyForKid(kid);
  let verified = false;
  for (const key of keys) {
    if (await verifyEs256JwtSignature(decoded, key)) {
      verified = true;
      break;
    }
  }
  if (!verified) {
    throw new ProviderJwtError("invalid token signature");
  }
  return payload;
}

/* -------------------------------------------------------------------------- */
/* Local user sessions                                                        */
/* -------------------------------------------------------------------------- */

export interface LocalSessionContext {
  session: dbm.UserSessionRow;
  user: dbm.UserRow;
  view: dbm.UserView;
  role: dbm.Role | null;
}

export function createLocalUserSession(
  userId: string,
  options: { ip?: string | null; userAgent?: string | null } = {},
): { token: string; expiresAt: string; maxAgeSec: number } {
  const cfg = dbm.getProviderConfig();
  const ttl = Math.max(1, cfg.session_ttl_sec);
  const { token, row } = dbm.insertUserSessionRow({
    user_id: userId,
    ttl_sec: ttl,
    ip: options.ip ?? null,
    user_agent: options.userAgent ?? null,
  });
  return { token, expiresAt: row.expires_at, maxAgeSec: ttl };
}

export function resolveLocalUserSession(
  token: string,
): LocalSessionContext | null {
  if (!token || token.length < 20) return null;
  const session = dbm.getUserSessionRowByTokenHash(hashToken(token));
  if (!session) return null;
  if (session.expires_at <= new Date().toISOString()) {
    dbm.deleteUserSessionById(session.id);
    return null;
  }
  const user = dbm.getUserRowById(session.user_id);
  if (!user || user.status !== "active") return null;
  const role = dbm.getRoleById(user.role_id);
  return { session, user, view: dbm.toUserView(user), role };
}

/** Used by `auth.ts` to grant local admin-role users access to `/admin`. */
export function resolveLocalUserAdminSession(token: string): dbm.UserView | null {
  const ctx = resolveLocalUserSession(token);
  if (!ctx || !ctx.role || !ctx.role.admin) return null;
  return ctx.view;
}

export function destroyLocalUserSession(token: string): boolean {
  if (!token || token.length < 20) return false;
  return dbm.deleteUserSessionByTokenHash(hashToken(token));
}

export function getContextLocalSession(
  c: Context,
): LocalSessionContext | null {
  const token = getCookie(c, USER_SESSION_COOKIE_NAME);
  if (!token) return null;
  return resolveLocalUserSession(token);
}

export function setLocalSessionCookie(
  c: Context,
  token: string,
  maxAgeSec: number,
): void {
  setCookie(c, USER_SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    maxAge: maxAgeSec,
    secure: isSecureCookieEnabled(c),
  });
}

export function clearLocalSessionCookie(c: Context): void {
  deleteCookie(c, USER_SESSION_COOKIE_NAME, { path: "/" });
}

/* -------------------------------------------------------------------------- */
/* Validation helpers                                                         */
/* -------------------------------------------------------------------------- */

export class LocalUserError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "LocalUserError";
    this.code = code;
    this.status = status;
  }
}

export function normalizeEmail(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidEmail(email: string): boolean {
  return (
    email.length > 0 &&
    email.length <= 320 &&
    BASIC_EMAIL_RE.test(email) &&
    !/[\s\x00-\x1f\\]/.test(email)
  );
}

export function passwordError(password: unknown): string | null {
  if (typeof password !== "string" || password.length === 0) {
    return "Password is required";
  }
  if (password.length < 8) return "Password must be at least 8 characters";
  if (password.length > 256) return "Password must be at most 256 characters";
  return null;
}

export function deriveUsername(email: string): string {
  const local = (email.split("@")[0] || "").toLowerCase();
  const cleaned = local
    .replace(/[^a-z0-9._-]+/g, ".")
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 64);
  return cleaned || "user";
}

export function normalizeUsername(
  raw: unknown,
  email: string,
): { ok: true; value: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: deriveUsername(email) };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "username must be a string" };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: deriveUsername(email) };
  if (trimmed.length > 64) {
    return { ok: false, error: "username must be at most 64 characters" };
  }
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    return {
      ok: false,
      error: "username may only contain letters, digits, '.', '_' and '-'",
    };
  }
  return { ok: true, value: trimmed.toLowerCase() };
}

export function normalizeDisplayName(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== "string") {
    return { ok: false, error: "display_name must be a string" };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > 120) {
    return { ok: false, error: "display_name must be at most 120 characters" };
  }
  return { ok: true, value: trimmed };
}

export function validateGroupIds(
  raw: unknown,
): { ok: true; ids: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "group_ids must be an array" };
  }
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      return { ok: false, error: "group_ids must contain non-empty strings" };
    }
    const group = dbm.getGroupById(item.trim());
    if (!group) {
      return { ok: false, error: `unknown group: ${item}` };
    }
    if (!ids.includes(group.id)) ids.push(group.id);
  }
  return { ok: true, ids };
}

export function defaultRoleId(policy = dbm.getRegistrationPolicy()): string {
  if (policy.default_role_id) {
    const configured = dbm.getRoleById(policy.default_role_id);
    if (configured) return configured.id;
  }
  const member = dbm.getRoleBySlug("member");
  return member?.id ?? dbm.ROLE_MEMBER_ID;
}

export function defaultGroupIds(policy = dbm.getRegistrationPolicy()): string[] {
  const out: string[] = [];
  for (const id of policy.default_group_ids) {
    if (dbm.getGroupById(id)) out.push(id);
  }
  return out;
}

export interface CreateLocalUserInput {
  email: string;
  password: string;
  username?: string | null;
  display_name?: string | null;
  role_id?: string | null;
  group_ids?: string[] | null;
  status?: string;
  require_no_users?: boolean;
}

export async function createLocalUser(
  input: CreateLocalUserInput,
): Promise<dbm.UserView> {
  const email = normalizeEmail(input.email);
  if (!isValidEmail(email)) {
    throw new LocalUserError("invalid_email", "Enter a valid email address", 400);
  }
  const pwdError = passwordError(input.password);
  if (pwdError) {
    throw new LocalUserError("invalid_password", pwdError, 400);
  }
  const username = normalizeUsername(input.username, email);
  if (!username.ok) {
    throw new LocalUserError("invalid_username", username.error, 400);
  }
  const displayName = normalizeDisplayName(input.display_name);
  if (!displayName.ok) {
    throw new LocalUserError("invalid_display_name", displayName.error, 400);
  }
  if (dbm.getUserRowByEmail(email)) {
    throw new LocalUserError(
      "email_taken",
      "An account with this email already exists",
      409,
    );
  }

  let roleId: string;
  if (input.role_id !== undefined && input.role_id !== null && input.role_id !== "") {
    const role = dbm.getRoleById(input.role_id);
    if (!role) {
      throw new LocalUserError("invalid_role", "Unknown role", 400);
    }
    roleId = role.id;
  } else {
    const member = dbm.getRoleBySlug("member");
    if (!member) {
      throw new LocalUserError("invalid_role", "Default role is missing", 500);
    }
    roleId = member.id;
  }

  let groupIds: string[] = [];
  if (input.group_ids !== undefined && input.group_ids !== null) {
    const groups = validateGroupIds(input.group_ids);
    if (!groups.ok) {
      throw new LocalUserError("invalid_group", groups.error, 400);
    }
    groupIds = groups.ids;
  }

  const status = input.status ?? "active";
  if (status !== "active" && status !== "disabled") {
    throw new LocalUserError(
      "invalid_status",
      "status must be active or disabled",
      400,
    );
  }

  const password_hash = await hashPassword(input.password);
  if (input.require_no_users && dbm.countUsers() > 0) {
    throw new LocalUserError(
      "setup_complete",
      "Initial administrator setup has already been completed",
      409,
    );
  }
  let row: dbm.UserRow;
  try {
    row = dbm.insertUserRow({
      email,
      username: username.value,
      display_name: displayName.value,
      password_hash,
      role_id: roleId,
      status,
    });
  } catch (error) {
    if (dbm.getUserRowByEmail(email)) {
      throw new LocalUserError(
        "email_taken",
        "An account with this email already exists",
        409,
      );
    }
    throw error;
  }
  dbm.setUserGroups(row.id, groupIds);
  return dbm.getUserViewById(row.id)!;
}

/* -------------------------------------------------------------------------- */
/* Invites                                                                    */
/* -------------------------------------------------------------------------- */

export interface IssuedInvite {
  invite: dbm.InviteView;
  token: string;
  accept_url: string;
}

export function issueInvite(
  input: {
    email?: string | null;
    role_id?: string | null;
    group_ids?: string[];
    created_by?: string | null;
    expires_in_days?: number;
    max_uses?: number;
  },
  origin: string,
): IssuedInvite {
  const token = `relay-invite-${randomToken(32)}`;
  const days = input.expires_in_days ?? 7;
  const expiresAt =
    days > 0 ? new Date(Date.now() + days * 86_400_000).toISOString() : null;
  const row = dbm.insertInviteRow({
    token_hash: hashToken(token),
    email: input.email ? normalizeEmail(input.email) : null,
    role_id: input.role_id ?? null,
    group_ids: input.group_ids ?? [],
    created_by: input.created_by ?? null,
    expires_at: expiresAt,
    max_uses: input.max_uses ?? 1,
  });
  return {
    invite: dbm.inviteRowToView(row),
    token,
    accept_url: `${origin}/register?invite=${encodeURIComponent(token)}`,
  };
}

/** Returns the invite row when the token is usable (not revoked/expired/exhausted). */
export function findUsableInvite(
  token: string,
  email?: string,
): dbm.InviteRow | null {
  if (!token) return null;
  const row = dbm.getInviteRowByTokenHash(hashToken(token));
  if (!row) return null;
  if (row.revoked_at) return null;
  const now = new Date().toISOString();
  if (row.expires_at && row.expires_at <= now) return null;
  if (row.used_count >= row.max_uses) return null;
  if (row.email && email !== undefined) {
    if (row.email.toLowerCase() !== normalizeEmail(email)) return null;
  }
  return row;
}

/* -------------------------------------------------------------------------- */
/* URL / redirect helpers                                                     */
/* -------------------------------------------------------------------------- */

/** Accept only same-origin relative paths (prevents open redirects). */
export function safeReturnTo(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  if (/[\\\x00-\x1f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed, "https://relay.invalid");
    if (parsed.origin !== "https://relay.invalid") return null;
  } catch {
    return null;
  }
  return trimmed;
}

export function buildRedirectUrl(
  redirectUri: string,
  params: Record<string, string | null | undefined>,
): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    url.searchParams.set(key, value);
  }
  return url.toString();
}

/* -------------------------------------------------------------------------- */
/* Token endpoint grants                                                      */
/* -------------------------------------------------------------------------- */

export class ProviderTokenError extends Error {
  status: number;
  code: string;
  description: string;
  constructor(status: number, code: string, description?: string) {
    super(description || code);
    this.name = "ProviderTokenError";
    this.status = status;
    this.code = code;
    this.description = description || code;
  }
}

function parseBasicAuth(
  header: string | undefined,
): { clientId: string; clientSecret: string } | null {
  if (!header) return null;
  const match = /^Basic\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  let decoded: string;
  try {
    decoded = atob(match[1]!.trim());
  } catch {
    return null;
  }
  const idx = decoded.indexOf(":");
  if (idx < 0) return null;
  const decodePart = (value: string): string => {
    try {
      return decodeURIComponent(value.replace(/\+/g, " "));
    } catch {
      return value;
    }
  };
  return {
    clientId: decodePart(decoded.slice(0, idx)),
    clientSecret: decodePart(decoded.slice(idx + 1)),
  };
}

function authenticateClient(
  params: Record<string, string>,
  authorizationHeader: string | undefined,
): dbm.OidcClientRow {
  const basic = parseBasicAuth(authorizationHeader);
  const paramClientId = (params.client_id || "").trim();
  const paramSecret = params.client_secret || "";
  if (basic && paramClientId && basic.clientId !== paramClientId) {
    throw new ProviderTokenError(
      401,
      "invalid_client",
      "conflicting client identifiers",
    );
  }
  const clientId = basic?.clientId || paramClientId;
  const secret = basic ? basic.clientSecret : paramSecret;
  if (!clientId) {
    throw new ProviderTokenError(401, "invalid_client", "client_id is required");
  }
  const client = dbm.getClientRowByClientId(clientId);
  if (!client || !client.enabled) {
    throw new ProviderTokenError(
      401,
      "invalid_client",
      "unknown or disabled client",
    );
  }
  if (client.confidential) {
    const expected = client.client_secret_hash || "";
    if (!secret || !expected) {
      throw new ProviderTokenError(
        401,
        "invalid_client",
        "client authentication required",
      );
    }
    const actual = sha256Hex(secret);
    if (!safeEqual(actual, expected)) {
      throw new ProviderTokenError(
        401,
        "invalid_client",
        "invalid client credentials",
      );
    }
  } else if (secret) {
    throw new ProviderTokenError(
      401,
      "invalid_client",
      "public clients must not authenticate with a secret",
    );
  }
  return client;
}

function verifyPkce(codeVerifier: string, codeChallenge: string): boolean {
  return safeEqual(base64url(sha256Bytes(codeVerifier)), codeChallenge);
}

function sha256Bytes(value: string): Uint8Array {
  // Bun.CryptoHasher returns a Buffer (Uint8Array subclass) for digest().
  return new Uint8Array(new Bun.CryptoHasher("sha256").update(value).digest());
}

export async function exchangeProviderAuthorizationCode(
  params: Record<string, string>,
  authorizationHeader: string | undefined,
  issuer: string,
): Promise<Record<string, unknown>> {
  const cfg = dbm.getProviderConfig();
  if (!cfg.enabled) {
    throw new ProviderTokenError(400, "invalid_request", "provider is disabled");
  }
  const client = authenticateClient(params, authorizationHeader);
  const code = params.code || "";
  if (!code) {
    throw new ProviderTokenError(
      400,
      "invalid_request",
      "code is required",
    );
  }
  const redirectUri = params.redirect_uri || "";
  if (!redirectUri) {
    throw new ProviderTokenError(
      400,
      "invalid_request",
      "redirect_uri is required",
    );
  }
  const codeHash = hashToken(code);
  const row = dbm.getAuthCodeRow(codeHash);
  if (!row) {
    throw new ProviderTokenError(
      400,
      "invalid_grant",
      "invalid authorization code",
    );
  }
  if (row.used_at) {
    throw new ProviderTokenError(
      400,
      "invalid_grant",
      "authorization code already used",
    );
  }
  if (row.expires_at <= new Date().toISOString()) {
    throw new ProviderTokenError(
      400,
      "invalid_grant",
      "authorization code expired",
    );
  }
  if (row.client_id !== client.client_id) {
    throw new ProviderTokenError(
      400,
      "invalid_grant",
      "authorization code was issued to another client",
    );
  }
  if (row.redirect_uri !== redirectUri) {
    throw new ProviderTokenError(400, "invalid_grant", "redirect_uri mismatch");
  }
  const verifier = params.code_verifier || "";
  if (!verifier) {
    throw new ProviderTokenError(
      400,
      "invalid_grant",
      "code_verifier is required",
    );
  }
  if (row.code_challenge_method !== "S256") {
    throw new ProviderTokenError(
      400,
      "invalid_grant",
      "unsupported code_challenge_method",
    );
  }
  if (!verifyPkce(verifier, row.code_challenge)) {
    throw new ProviderTokenError(400, "invalid_grant", "PKCE verification failed");
  }
  // Atomic single-use consumption: only one exchange can flip used_at.
  if (!dbm.consumeAuthCodeRow(codeHash)) {
    throw new ProviderTokenError(
      400,
      "invalid_grant",
      "authorization code already used",
    );
  }
  const userRow = dbm.getUserRowById(row.user_id);
  if (!userRow || userRow.status !== "active") {
    throw new ProviderTokenError(
      400,
      "invalid_grant",
      "user is not active",
    );
  }
  const user = dbm.toUserView(userRow);
  const nowMs = Date.now();
  const accessToken = await mintAccessToken(
    issuer,
    client.client_id,
    user,
    row.scope,
    cfg.access_token_ttl_sec,
  );
  const idToken = await mintIdToken(
    issuer,
    client.client_id,
    user,
    row.scope,
    cfg.id_token_ttl_sec,
    row.nonce,
  );
  const refreshToken = randomToken(32);
  const familyId = crypto.randomUUID();
  const familyExpiresMs = nowMs + cfg.refresh_family_lifetime_sec * 1000;
  const refreshExpiresMs = Math.min(
    nowMs + cfg.refresh_token_ttl_sec * 1000,
    familyExpiresMs,
  );
  dbm.insertRefreshTokenRow({
    token_hash: hashToken(refreshToken),
    family_id: familyId,
    client_id: client.client_id,
    user_id: user.id,
    scope: row.scope,
    expires_at: new Date(refreshExpiresMs).toISOString(),
    family_expires_at: new Date(familyExpiresMs).toISOString(),
  });
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: cfg.access_token_ttl_sec,
    id_token: idToken,
    refresh_token: refreshToken,
    scope: row.scope,
  };
}

export function hasProviderRefreshToken(token: string): boolean {
  if (!token) return false;
  return dbm.getRefreshTokenRow(hashToken(token)) !== null;
}

export async function refreshProviderToken(
  params: Record<string, string>,
  authorizationHeader: string | undefined,
  issuer: string,
): Promise<Record<string, unknown>> {
  const cfg = dbm.getProviderConfig();
  if (!cfg.enabled) {
    throw new ProviderTokenError(400, "invalid_request", "provider is disabled");
  }
  const refreshToken = params.refresh_token || "";
  if (!refreshToken) {
    throw new ProviderTokenError(
      400,
      "invalid_request",
      "refresh_token is required",
    );
  }
  const row = dbm.getRefreshTokenRow(hashToken(refreshToken));
  if (!row) {
    throw new ProviderTokenError(
      400,
      "invalid_grant",
      "invalid refresh token",
    );
  }
  const basic = parseBasicAuth(authorizationHeader);
  const suppliedClientId = basic?.clientId || params.client_id || "";
  if (suppliedClientId && suppliedClientId !== row.client_id) {
    throw new ProviderTokenError(
      400,
      "invalid_grant",
      "refresh token was issued to another client",
    );
  }
  // Authenticate the client (confidential clients require their secret).
  const client = authenticateClient(
    { ...params, client_id: suppliedClientId || row.client_id },
    authorizationHeader,
  );
  if (client.client_id !== row.client_id) {
    throw new ProviderTokenError(
      400,
      "invalid_grant",
      "refresh token was issued to another client",
    );
  }
  if (row.revoked_at) {
    // Replay of an already-rotated token: revoke the whole family.
    dbm.revokeRefreshFamily(row.family_id);
    throw new ProviderTokenError(
      400,
      "invalid_grant",
      "refresh token reuse detected",
    );
  }
  const nowIso = new Date().toISOString();
  if (row.expires_at <= nowIso || row.family_expires_at <= nowIso) {
    throw new ProviderTokenError(400, "invalid_grant", "refresh token expired");
  }
  const userRow = dbm.getUserRowById(row.user_id);
  if (!userRow || userRow.status !== "active") {
    dbm.revokeRefreshFamily(row.family_id);
    throw new ProviderTokenError(400, "invalid_grant", "user is not active");
  }
  if (!dbm.revokeRefreshTokenRow(row.token_hash)) {
    dbm.revokeRefreshFamily(row.family_id);
    throw new ProviderTokenError(
      400,
      "invalid_grant",
      "refresh token reuse detected",
    );
  }
  const newRefreshToken = randomToken(32);
  const nowMs = Date.now();
  const familyExpiresMs = Date.parse(row.family_expires_at);
  const refreshExpiresMs = Math.min(
    nowMs + cfg.refresh_token_ttl_sec * 1000,
    familyExpiresMs,
  );
  dbm.insertRefreshTokenRow({
    token_hash: hashToken(newRefreshToken),
    family_id: row.family_id,
    client_id: row.client_id,
    user_id: row.user_id,
    scope: row.scope,
    expires_at: new Date(refreshExpiresMs).toISOString(),
    family_expires_at: row.family_expires_at,
  });
  const user = dbm.toUserView(userRow);
  const accessToken = await mintAccessToken(
    issuer,
    row.client_id,
    user,
    row.scope,
    cfg.access_token_ttl_sec,
  );
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: cfg.access_token_ttl_sec,
    refresh_token: newRefreshToken,
    scope: row.scope,
  };
}

export function revokeProviderToken(token: string): boolean {
  if (!token) return false;
  const row = dbm.getRefreshTokenRow(hashToken(token));
  if (!row) return false;
  dbm.revokeRefreshFamily(row.family_id);
  return true;
}

/* -------------------------------------------------------------------------- */
/* UserInfo                                                                   */
/* -------------------------------------------------------------------------- */

export async function getUserInfoForAccessToken(
  token: string,
  expectedIssuer: string | string[],
): Promise<Record<string, unknown>> {
  let payload: Record<string, unknown>;
  try {
    payload = await verifyProviderJwt(token, expectedIssuer);
  } catch (error) {
    throw new ProviderTokenError(
      401,
      "invalid_token",
      error instanceof Error ? error.message : "invalid access token",
    );
  }
  if (payload.token_use !== "access") {
    throw new ProviderTokenError(
      401,
      "invalid_token",
      "token is not an access token",
    );
  }
  const aud = typeof payload.aud === "string" ? payload.aud : "";
  if (!aud) {
    throw new ProviderTokenError(
      401,
      "invalid_token",
      "token missing audience",
    );
  }
  const client = dbm.getClientRowByClientId(aud);
  if (!client || !client.enabled) {
    throw new ProviderTokenError(
      401,
      "invalid_token",
      "token audience is not an enabled client",
    );
  }
  const sub = typeof payload.sub === "string" ? payload.sub : "";
  if (!sub) {
    throw new ProviderTokenError(401, "invalid_token", "token missing subject");
  }
  const userRow = dbm.getUserRowById(sub);
  if (!userRow || userRow.status !== "active") {
    throw new ProviderTokenError(401, "invalid_token", "user is not active");
  }
  const user = dbm.toUserView(userRow);
  return {
    sub: user.id,
    email: user.email,
    email_verified: false,
    name: user.display_name || user.username || user.email,
    preferred_username: user.username || user.email,
    groups: user.groups,
    roles: user.role_slug ? [user.role_slug] : [],
  };
}

/* -------------------------------------------------------------------------- */
/* Password verification (login)                                              */
/* -------------------------------------------------------------------------- */

export async function verifyUserPassword(
  user: dbm.UserRow,
  password: string,
): Promise<boolean> {
  return verifyPassword(password, user.password_hash);
}
