/**
 * Public routes for Relay's built-in OpenID Connect Provider:
 * discovery, JWKS, local login/logout/account, registration + waitlist,
 * authorization endpoint + consent decision, and userinfo.
 *
 * Token/revocation endpoints live in `routes/oauth.ts`, which dispatches
 * provider grants into `oidc-provider.ts`.
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import * as dbm from "../oidc-provider-db";
import * as prov from "../oidc-provider";
import { hashPassword, hashToken, randomToken, verifyPassword } from "../oidc-provider-crypto";
import { decryptSecret, encryptSecret } from "../secrets";
import {
  TWO_FACTOR_CHALLENGE_TTL_SEC,
  TWO_FACTOR_COOKIE_NAME,
  TWO_FACTOR_MAX_ATTEMPTS,
  buildTotpUri,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  normalizeRecoveryCode,
  verifyTotpCode,
} from "../oidc-provider-2fa";
import { isSmtpConfigured, sendPasswordResetEmail } from "../smtp";
import { SESSION_COOKIE_NAME } from "../auth";
import { revokeDeviceFlowFamiliesForUser } from "../device-flow";
import {
  accountPageHtml,
  accountSyncPageHtml,
  consentPageHtml,
  errorHtml,
  forgotPasswordPageHtml,
  loginPageHtml,
  noticePageHtml,
  recoveryCodesPageHtml,
  registerPageHtml,
  resetPasswordPageHtml,
  twoFactorPageHtml,
  twoFactorSetupPageHtml,
} from "../oidc-provider-pages";
import { publicOrigin, trustedPublicOrigin } from "../oidc-login";
import {
  appendUserMemories,
  buildSyncMarketplaceJson,
  buildSyncSkillArchive,
  deleteUserSyncProfile,
  getUserSyncProfile,
  resolveProviderBearerUser,
  saveUserSyncProfile,
  SYNC_MARKETPLACE_NAME,
  SyncProfileError,
  type ProviderBearerUser,
} from "../account-sync";
import { clientIp, isSecureCookieEnabled } from "../middleware";
import {
  bodyLimitMiddleware,
  MAX_OIDC_BODY_BYTES,
  readRequestTextLimited,
} from "../body-limit";
import { takeToken } from "../limits";
import {
  insertAudit,
  revokeDashboardSessionByToken,
} from "../store";

export const oidcProvider = new Hono();

oidcProvider.use("*", bodyLimitMiddleware(MAX_OIDC_BODY_BYTES));

const LOGIN_LIMIT_PER_MINUTE = 30;
const REGISTER_LIMIT_PER_MINUTE = 10;
const WAITLIST_LIMIT_PER_MINUTE = 30;
const CONSENT_TTL_MS = 10 * 60 * 1000;
const PASSWORD_RESET_REQUEST_LIMIT_PER_MINUTE = 5;
const PASSWORD_RESET_SUBMIT_LIMIT_PER_MINUTE = 10;
const LOGIN_2FA_LIMIT_PER_MINUTE = 30;
const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;
const PASSWORD_RESET_TTL_MINUTES = 30;

/* -------------------------------------------------------------------------- */
/* Request helpers                                                            */
/* -------------------------------------------------------------------------- */

async function readBody(c: Context): Promise<Record<string, unknown>> {
  const contentType = (c.req.header("content-type") || "").toLowerCase();
  try {
    const text = await readRequestTextLimited(c, MAX_OIDC_BODY_BYTES);
    if (contentType.includes("application/json")) {
      if (!text.trim()) return {};
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return {};
    }
    if (
      contentType.includes("application/x-www-form-urlencoded") ||
      contentType.includes("multipart/form-data") ||
      contentType === ""
    ) {
      const out: Record<string, unknown> = {};
      new URLSearchParams(text).forEach((value, key) => {
        out[key] = value;
      });
      return out;
    }
  } catch {
    /* fall through to empty body */
  }
  return {};
}

function str(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return typeof value === "string" ? value : "";
}

function isJsonRequest(c: Context): boolean {
  const contentType = (c.req.header("content-type") || "").toLowerCase();
  if (contentType.includes("application/json")) return true;
  const accept = (c.req.header("accept") || "").toLowerCase();
  return accept.includes("application/json") && !accept.includes("text/html");
}

function jsonError(
  c: Context,
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
) {
  return c.json(
    { ok: false, error: { code, message }, ...(extra ?? {}) },
    status as any,
  );
}

function htmlError(c: Context, status: number, title: string, message: string) {
  return c.html(errorHtml(title, message), status as any);
}

function providerDisabledJson(c: Context) {
  return c.json(
    {
      ok: false,
      error: { code: "provider_disabled", message: "OpenID Connect provider is disabled" },
    },
    404,
  );
}

function providerDisabledHtml(c: Context) {
  return c.html(
    errorHtml("Provider unavailable", "The OpenID Connect provider is disabled."),
    404,
  );
}

function auditRateLimitedFailure(ip: string, detail: string, email?: string) {
  const slot = takeToken(`oidc:login:audit-failure:${ip}`, 1);
  if (!slot.ok) return;
  insertAudit({
    event: "oidc.login",
    outcome: "failure",
    email: email ?? null,
    detail,
    ip,
  });
}

/* -------------------------------------------------------------------------- */
/* Password reset helpers                                                     */
/* -------------------------------------------------------------------------- */

function isUsablePasswordResetToken(
  row: dbm.PasswordResetTokenRow | null,
  nowIso = new Date().toISOString(),
): row is dbm.PasswordResetTokenRow {
  return !!row && !row.used_at && row.expires_at > nowIso;
}

/**
 * Resolve a reset token to its user only when the token is unused/unexpired
 * and the account is active. Callers that must distinguish an inactive user
 * should look the row up directly.
 */
function getUsablePasswordResetToken(
  token: string,
): { row: dbm.PasswordResetTokenRow; user: dbm.UserRow } | null {
  if (!token || token.length < 20 || token.length > 512) return null;
  const row = dbm.getPasswordResetTokenRowByHash(hashToken(token));
  if (!isUsablePasswordResetToken(row)) return null;
  const user = dbm.getUserRowById(row.user_id);
  if (!user || user.status !== "active") return null;
  return { row, user };
}

/* -------------------------------------------------------------------------- */
/* Two-factor login helpers                                                   */
/* -------------------------------------------------------------------------- */

function setTwoFactorChallengeCookie(
  c: Context,
  token: string,
  maxAgeSec: number,
): void {
  setCookie(c, TWO_FACTOR_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    maxAge: maxAgeSec,
    secure: isSecureCookieEnabled(c),
  });
}

function clearTwoFactorChallengeCookie(c: Context): void {
  deleteCookie(c, TWO_FACTOR_COOKIE_NAME, { path: "/" });
}

function getUsableTwoFactorChallenge(
  token: string,
): { challenge: dbm.TwoFactorChallengeRow; user: dbm.UserRow } | null {
  if (!token || token.length < 20 || token.length > 512) return null;
  const challenge = dbm.getTwoFactorChallengeRowByTokenHash(hashToken(token));
  if (!challenge) return null;
  const nowIso = new Date().toISOString();
  if (challenge.expires_at <= nowIso) {
    dbm.deleteTwoFactorChallengeRowByTokenHash(challenge.token_hash);
    return null;
  }
  if (Number(challenge.attempts) >= TWO_FACTOR_MAX_ATTEMPTS) {
    dbm.deleteTwoFactorChallengeRowByTokenHash(challenge.token_hash);
    return null;
  }
  const user = dbm.getUserRowById(challenge.user_id);
  if (!user || user.status !== "active") return null;
  return { challenge, user };
}

function accountPageOptions(
  view: dbm.UserView,
  extras: {
    notice?: string | null;
    error?: string | null;
    sync?: {
      instructions: number;
      connectors: number;
      skills: number;
      memories: number;
    };
  } = {},
): Parameters<typeof accountPageHtml>[0] {
  return {
    email: view.email,
    displayName: view.display_name,
    username: view.username,
    roleName: view.role_name || "Member",
    roleSlug: view.role_slug || "member",
    groups: view.groups,
    admin: view.admin,
    twoFactorEnabled: view.two_factor_enabled,
    ...(extras.sync ? { sync: extras.sync } : {}),
    notice: extras.notice ?? null,
    error: extras.error ?? null,
  };
}

/* -------------------------------------------------------------------------- */
/* Discovery + JWKS                                                           */
/* -------------------------------------------------------------------------- */

oidcProvider.get("/.well-known/openid-configuration", (c) => {
  if (!prov.isProviderEnabled()) return providerDisabledJson(c);
  const origin = prov.getProviderIssuer(c);
  return c.json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    userinfo_endpoint: `${origin}/oauth/userinfo`,
    jwks_uri: `${origin}/oauth/jwks`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ["code"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["ES256"],
    scopes_supported: [...prov.OIDC_SUPPORTED_SCOPES],
    token_endpoint_auth_methods_supported: [
      "client_secret_basic",
      "client_secret_post",
      "none",
    ],
    claims_supported: [
      "sub",
      "email",
      "email_verified",
      "name",
      "preferred_username",
      "groups",
      "roles",
    ],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    request_parameter_supported: false,
  });
});

async function jwksHandler(c: Context) {
  if (!prov.isProviderEnabled()) return providerDisabledJson(c);
  c.header("cache-control", "public, max-age=300");
  return c.json(await prov.getPublicJwks());
}

oidcProvider.get("/oauth/jwks", jwksHandler);
oidcProvider.get("/.well-known/jwks.json", jwksHandler);

/* -------------------------------------------------------------------------- */
/* Local login / logout / account                                             */
/* -------------------------------------------------------------------------- */

oidcProvider.get("/login", (c) => {
  if (!prov.isProviderEnabled()) return providerDisabledHtml(c);
  const policy = dbm.getRegistrationPolicy();
  const returnTo = prov.safeReturnTo(c.req.query("return_to"));
  const session = prov.getContextLocalSession(c);
  if (session) return c.redirect(returnTo || "/account", 302);
  return c.html(
    loginPageHtml({
      returnTo,
      mode: policy.mode,
      allowPublicWaitlist: policy.allow_public_waitlist,
      needsSetup: prov.needsFirstAdminSetup(),
    }),
  );
});

let dummyPasswordHashPromise: Promise<string> | null = null;

/**
 * Burn roughly one Argon2id verification when the account does not exist so
 * unknown-user and wrong-password login failures take similar time.
 */
async function dummyPasswordVerify(password: string): Promise<void> {
  try {
    if (!dummyPasswordHashPromise) {
      dummyPasswordHashPromise = hashPassword("relay-dummy-password-value");
    }
    const hash = await dummyPasswordHashPromise;
    await verifyPassword(password, hash);
  } catch {
    dummyPasswordHashPromise = null;
  }
}

oidcProvider.post("/login", async (c) => {
  const json = isJsonRequest(c);
  const ip = clientIp(c);
  const policy = dbm.getRegistrationPolicy();
  if (!prov.isProviderEnabled()) {
    return json
      ? providerDisabledJson(c)
      : htmlError(c, 404, "Provider unavailable", "The OpenID Connect provider is disabled.");
  }
  const needsSetup = prov.needsFirstAdminSetup();
  const rate = takeToken(`oidc:login:${ip}`, LOGIN_LIMIT_PER_MINUTE);
  if (!rate.ok) {
    auditRateLimitedFailure(ip, "rate limited");
    c.header("retry-after", String(rate.retryAfter ?? 60));
    const message = "Too many sign-in attempts. Try again shortly.";
    return json
      ? jsonError(c, 429, "rate_limited", message)
      : c.html(
        loginPageHtml({
          mode: policy.mode,
          allowPublicWaitlist: policy.allow_public_waitlist,
          needsSetup,
          error: message,
        }),
        429 as any,
      );
  }
  const body = await readBody(c);
  const identifier =
    str(body, "email") || str(body, "username") || str(body, "identifier");
  const password = str(body, "password");
  const returnTo = prov.safeReturnTo(
    str(body, "return_to") || c.req.query("return_to"),
  );

  const fail = (
    status: number,
    code: string,
    message: string,
    email?: string,
  ) => {
    auditRateLimitedFailure(ip, code, email);
    if (json) return jsonError(c, status, code, message);
    return c.html(
      loginPageHtml({
        mode: policy.mode,
        allowPublicWaitlist: policy.allow_public_waitlist,
        needsSetup,
        error: message,
        returnTo,
        email,
      }),
      status as any,
    );
  };

  if (!identifier.trim() || !password) {
    return fail(400, "invalid_request", "Email/username and password are required");
  }
  if (password.length > 256) {
    return fail(
      401,
      "invalid_credentials",
      "Invalid email or password",
      identifier,
    );
  }
  const user = dbm.getUserRowByLogin(identifier);
  if (!user) {
    await dummyPasswordVerify(password);
    return fail(401, "invalid_credentials", "Invalid email or password", identifier);
  }
  const passwordOk = await prov.verifyUserPassword(user, password);
  if (!passwordOk) {
    return fail(401, "invalid_credentials", "Invalid email or password", user.email);
  }
  if (user.status !== "active") {
    return fail(403, "account_disabled", "This account is disabled", user.email);
  }
  if (user.totp_enabled) {
    // Do not issue a session until the second factor succeeds. The challenge
    // token is stored hashed and carries the original post-login destination.
    const challengeToken = randomToken(32);
    dbm.insertTwoFactorChallengeRow({
      user_id: user.id,
      token_hash: hashToken(challengeToken),
      return_to: returnTo,
      expires_at: new Date(
        Date.now() + TWO_FACTOR_CHALLENGE_TTL_SEC * 1000,
      ).toISOString(),
      ip,
      user_agent: c.req.header("user-agent") ?? null,
    });
    if (getCookie(c, prov.USER_SESSION_COOKIE_NAME)) {
      prov.clearLocalSessionCookie(c);
    }
    setTwoFactorChallengeCookie(
      c,
      challengeToken,
      TWO_FACTOR_CHALLENGE_TTL_SEC,
    );
    c.header("cache-control", "no-store");
    if (json) {
      return c.json({
        ok: true,
        status: "2fa_required",
        requires_2fa: true,
        message: "Enter your authentication code.",
      });
    }
    return c.redirect("/login/2fa", 302);
  }
  dbm.touchLastLogin(user.id);
  const session = prov.createLocalUserSession(user.id, {
    ip,
    userAgent: c.req.header("user-agent") ?? null,
  });
  prov.setLocalSessionCookie(c, session.token, session.maxAgeSec);
  const view = dbm.getUserViewById(user.id)!;
  insertAudit({
    event: "oidc.login",
    outcome: "success",
    principal: user.id,
    email: user.email,
    groups: view.groups,
    ip,
  });
  if (json) return c.json({ ok: true, user: view });
  return c.redirect(returnTo || "/account", 302);
});

oidcProvider.get("/login/2fa", (c) => {
  const json = isJsonRequest(c);
  if (!prov.isProviderEnabled()) {
    return json ? providerDisabledJson(c) : providerDisabledHtml(c);
  }
  const token = getCookie(c, TWO_FACTOR_COOKIE_NAME) || "";
  const challenge = getUsableTwoFactorChallenge(token);
  if (!challenge) {
    if (token) clearTwoFactorChallengeCookie(c);
    if (json) {
      return jsonError(
        c,
        401,
        "challenge_expired",
        "Your sign-in session has expired. Sign in again.",
      );
    }
    return c.redirect("/login", 302);
  }
  return c.html(
    twoFactorPageHtml({ email: challenge.user.email }),
  );
});

oidcProvider.post("/login/2fa", async (c) => {
  const json = isJsonRequest(c);
  const ip = clientIp(c);
  if (!prov.isProviderEnabled()) {
    return json ? providerDisabledJson(c) : providerDisabledHtml(c);
  }
  const rate = takeToken(`oidc:login2fa:${ip}`, LOGIN_2FA_LIMIT_PER_MINUTE);
  if (!rate.ok) {
    auditRateLimitedFailure(ip, "2fa rate limited");
    c.header("retry-after", String(rate.retryAfter ?? 60));
    const message = "Too many verification attempts. Try again shortly.";
    return json
      ? jsonError(c, 429, "rate_limited", message)
      : c.html(twoFactorPageHtml({ error: message }), 429 as any);
  }
  const body = await readBody(c);
  const token =
    getCookie(c, TWO_FACTOR_COOKIE_NAME) || str(body, "challenge_token");
  const challenge = getUsableTwoFactorChallenge(token);
  if (!challenge) {
    if (token) clearTwoFactorChallengeCookie(c);
    const message = "Your sign-in session has expired. Sign in again.";
    if (json) return jsonError(c, 401, "challenge_expired", message);
    return c.redirect("/login", 302);
  }
  const { user } = challenge;
  const code = (str(body, "code") || str(body, "totp") || str(body, "recovery_code")).trim();
  if (!code) {
    const message = "Enter your authentication code.";
    if (json) return jsonError(c, 400, "invalid_request", message);
    return c.html(
      twoFactorPageHtml({ email: user.email, error: message }),
      400 as any,
    );
  }

  let accepted = false;
  const compact = code.replace(/\s+/g, "");
  if (/^\d{6}$/.test(compact) && user.totp_secret) {
    const secret = decryptSecret(user.totp_secret);
    if (secret) {
      const verified = verifyTotpCode(secret, compact);
      if (verified.ok) {
        // Atomic monotonic step check rejects replayed codes.
        accepted = dbm.updateUserTotpLastUsedStep(user.id, verified.step);
      }
    }
  }
  if (!accepted) {
    const normalized = normalizeRecoveryCode(code);
    if (normalized) {
      accepted = dbm.consumeUserRecoveryCode(user.id, hashRecoveryCode(normalized));
    }
  }

  if (!accepted) {
    const attempts = dbm.incrementTwoFactorChallengeAttempts(challenge.challenge.id);
    auditRateLimitedFailure(ip, "2fa_invalid", user.email);
    if (attempts >= TWO_FACTOR_MAX_ATTEMPTS) {
      dbm.deleteTwoFactorChallengeRowByTokenHash(challenge.challenge.token_hash);
      clearTwoFactorChallengeCookie(c);
    }
    const message = "Invalid authentication code.";
    if (json) return jsonError(c, 401, "invalid_code", message);
    return c.html(
      twoFactorPageHtml({ email: user.email, error: message }),
      401 as any,
    );
  }

  dbm.deleteTwoFactorChallengeRowByTokenHash(challenge.challenge.token_hash);
  clearTwoFactorChallengeCookie(c);
  dbm.touchLastLogin(user.id);
  const session = prov.createLocalUserSession(user.id, {
    ip,
    userAgent: c.req.header("user-agent") ?? null,
  });
  prov.setLocalSessionCookie(c, session.token, session.maxAgeSec);
  const view = dbm.getUserViewById(user.id)!;
  insertAudit({
    event: "oidc.login",
    outcome: "success",
    principal: user.id,
    email: user.email,
    groups: view.groups,
    detail: "2fa",
    ip,
  });
  if (json) return c.json({ ok: true, user: view });
  return c.redirect(
    prov.safeReturnTo(challenge.challenge.return_to) || "/account",
    302,
  );
});

oidcProvider.post("/logout", (c) => {
  const token = getCookie(c, prov.USER_SESSION_COOKIE_NAME);
  if (token) {
    const session = prov.resolveLocalUserSession(token);
    prov.destroyLocalUserSession(token);
    insertAudit({
      event: "oidc.logout",
      outcome: "success",
      principal: session?.user.id,
      email: session?.view.email,
      ip: clientIp(c),
    });
  }
  prov.clearLocalSessionCookie(c);
  // Also terminate any dashboard session so one logout signs out both layers.
  const dashboardToken = getCookie(c, SESSION_COOKIE_NAME);
  if (dashboardToken) {
    revokeDashboardSessionByToken(dashboardToken);
  }
  deleteCookie(c, SESSION_COOKIE_NAME, { path: "/" });
  if (isJsonRequest(c)) return c.json({ ok: true });
  return c.redirect("/login", 302);
});

oidcProvider.get("/account", (c) => {
  if (!prov.isProviderEnabled()) return providerDisabledHtml(c);
  const json = isJsonRequest(c);
  const session = prov.getContextLocalSession(c);
  if (!session) {
    if (json) return jsonError(c, 401, "unauthorized", "Sign in required");
    return c.redirect(
      `/login?return_to=${encodeURIComponent("/account")}`,
      302,
    );
  }
  if (json) return c.json({ ok: true, user: session.view });
  const notice = (c.req.query("notice") || "").trim() || null;
  const error = (c.req.query("error") || "").trim() || null;
  const syncProfile = getUserSyncProfile(session.user.id);
  return c.html(
    accountPageHtml(
      accountPageOptions(session.view, {
        notice,
        error,
        sync: {
          instructions: syncProfile.instructions.length,
          connectors: syncProfile.connectors.length,
          skills: syncProfile.skills.length,
          memories: syncProfile.memories.length,
        },
      }),
    ),
  );
});

/* -------------------------------------------------------------------------- */
/* Account sync (per-user memories, connectors, skills)                       */
/* -------------------------------------------------------------------------- */

function parseSyncArrayField(value: unknown, label: string): unknown[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new SyncProfileError("invalid_request", `${label} must be valid JSON`);
    }
    if (!Array.isArray(parsed)) {
      throw new SyncProfileError(
        "invalid_request",
        `${label} must be a JSON array`,
      );
    }
    return parsed;
  }
  throw new SyncProfileError("invalid_request", `${label} must be an array`);
}

function parseMemoriesFromBody(body: Record<string, unknown>): unknown {
  const has = (key: string) => Object.prototype.hasOwnProperty.call(body, key);
  if (has("memories_text")) {
    const raw = body.memories_text;
    if (raw === undefined || raw === null) return [];
    if (typeof raw !== "string") {
      throw new SyncProfileError(
        "invalid_memories",
        "memories_text must be a string",
      );
    }
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }
  if (has("memories_json")) {
    return parseSyncArrayField(body.memories_json, "memories_json");
  }
  if (has("memories")) {
    return parseSyncArrayField(body.memories, "memories");
  }
  return undefined;
}

function parseAutoCaptureField(body: Record<string, unknown>): boolean | undefined {
  if (!Object.prototype.hasOwnProperty.call(body, "auto_capture")) {
    return undefined;
  }
  const value = body.auto_capture;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["", "0", "false", "off", "no"].includes(normalized)) return false;
    if (["1", "true", "on", "yes"].includes(normalized)) return true;
  }
  throw new SyncProfileError(
    "invalid_auto_capture",
    "auto_capture must be a boolean",
  );
}

function syncInputFromBody(
  body: Record<string, unknown>,
  current: {
    instructions: string;
    connectors: unknown[];
    skills: unknown[];
    memories: string[];
    auto_capture: boolean;
  },
): unknown {
  const has = (key: string) => Object.prototype.hasOwnProperty.call(body, key);
  const connectors = has("connectors_json")
    ? parseSyncArrayField(body.connectors_json, "connectors_json")
    : body.connectors;
  const skills = has("skills_json")
    ? parseSyncArrayField(body.skills_json, "skills_json")
    : body.skills;
  const memories = parseMemoriesFromBody(body);
  const autoCapture = parseAutoCaptureField(body);
  return {
    instructions:
      body.instructions === undefined || body.instructions === null
        ? ""
        : body.instructions,
    connectors,
    skills,
    memories: memories === undefined ? current.memories : memories,
    auto_capture: autoCapture === undefined ? current.auto_capture : autoCapture,
  };
}

function syncProfileEtag(revision: number): string {
  return `"${revision}"`;
}

function ifNoneMatchMatches(c: Context, etag: string): boolean {
  const header = c.req.header("if-none-match");
  if (!header) return false;
  return header.split(",").some((candidate) => {
    const value = candidate.trim();
    return value === etag || value === `W/${etag}` || value === "*";
  });
}

function providerInvalidToken(c: Context) {
  c.header("cache-control", "no-store");
  return c.json(
    {
      error: "invalid_token",
      error_description: "A valid Relay provider bearer token is required",
    },
    401,
  );
}

type ProviderWriteAuth =
  | { ok: true; providerUser: ProviderBearerUser }
  | { ok: false; response: Response };

async function requireProviderWrite(c: Context): Promise<ProviderWriteAuth> {
  const providerUser = await resolveProviderBearerUser(c);
  if (!providerUser) {
    return { ok: false, response: providerInvalidToken(c) };
  }
  if (!providerUser.canWrite) {
    c.header("cache-control", "no-store");
    c.header(
      "www-authenticate",
      'Bearer error="insufficient_scope", scope="account_sync"',
    );
    return {
      ok: false,
      response: c.json(
        {
          ok: false,
          error: {
            code: "insufficient_scope",
            message: "account_sync scope is required",
          },
        },
        403,
      ),
    };
  }
  return { ok: true, providerUser };
}

async function readSyncJsonBody(
  c: Context,
): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch {
    throw new SyncProfileError("invalid_request", "invalid JSON body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SyncProfileError(
      "invalid_request",
      "request body must be a JSON object",
    );
  }
  return parsed as Record<string, unknown>;
}

function parseExpectedRevision(
  c: Context,
  body: Record<string, unknown>,
): number | undefined {
  let bodyRevision: number | undefined;
  if (Object.prototype.hasOwnProperty.call(body, "expected_revision")) {
    const value = body.expected_revision;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 0
    ) {
      throw new SyncProfileError(
        "invalid_request",
        "expected_revision must be a non-negative integer",
      );
    }
    bodyRevision = value;
  }
  let headerRevision: number | undefined;
  const ifMatch = c.req.header("if-match");
  if (ifMatch && ifMatch.trim()) {
    const trimmed = ifMatch.trim();
    if (trimmed !== "*") {
      const match = /^(?:W\/)?"(\d+)"$/.exec(trimmed);
      if (!match) {
        throw new SyncProfileError(
          "invalid_request",
          'If-Match must be a quoted revision (for example "1")',
        );
      }
      headerRevision = Number(match[1]);
    }
  }
  if (
    bodyRevision !== undefined &&
    headerRevision !== undefined &&
    bodyRevision !== headerRevision
  ) {
    throw new SyncProfileError(
      "invalid_request",
      "expected_revision does not match If-Match",
    );
  }
  return bodyRevision ?? headerRevision;
}

function syncErrorJson(c: Context, error: SyncProfileError) {
  c.header("cache-control", "no-store");
  if (error.status === 409) {
    return c.json(
      {
        ok: false,
        error: { code: error.code, message: error.message },
        current: error.current ?? null,
      },
      409,
    );
  }
  return c.json(
    { ok: false, error: { code: error.code, message: error.message } },
    error.status as any,
  );
}

oidcProvider.get("/account-sync/profile", async (c) => {
  const providerUser = await resolveProviderBearerUser(c);
  if (!providerUser) {
    return providerInvalidToken(c);
  }
  const profile = getUserSyncProfile(providerUser.user.id);
  const etag = syncProfileEtag(profile.revision);
  c.header("cache-control", "no-store");
  c.header("etag", etag);
  if (ifNoneMatchMatches(c, etag)) {
    return new Response(null, {
      status: 304,
      headers: { "cache-control": "no-store", etag },
    });
  }
  return c.json({ ok: true, profile });
});

oidcProvider.put("/account-sync/profile", async (c) => {
  const auth = await requireProviderWrite(c);
  if (!auth.ok) return auth.response;
  c.header("cache-control", "no-store");
  try {
    const body = await readSyncJsonBody(c);
    const expectedRevision = parseExpectedRevision(c, body);
    const input: Record<string, unknown> = {};
    for (const key of Object.keys(body)) {
      if (key === "expected_revision") continue;
      input[key] = body[key];
    }
    const profile = saveUserSyncProfile(auth.providerUser.user.id, input, {
      expectedRevision,
    });
    c.header("etag", syncProfileEtag(profile.revision));
    return c.json({ ok: true, profile });
  } catch (error) {
    if (error instanceof SyncProfileError) return syncErrorJson(c, error);
    throw error;
  }
});

const PATCH_PROFILE_KEYS = new Set([
  "instructions",
  "connectors",
  "skills",
  "memories",
  "auto_capture",
]);

oidcProvider.patch("/account-sync/profile", async (c) => {
  const auth = await requireProviderWrite(c);
  if (!auth.ok) return auth.response;
  c.header("cache-control", "no-store");
  try {
    const body = await readSyncJsonBody(c);
    const expectedRevision = parseExpectedRevision(c, body);
    for (const key of Object.keys(body)) {
      if (key === "expected_revision") continue;
      if (!PATCH_PROFILE_KEYS.has(key)) {
        throw new SyncProfileError(
          "invalid_request",
          `sync profile has unknown key "${key}"`,
        );
      }
    }
    const current = getUserSyncProfile(auth.providerUser.user.id);
    const merged = {
      instructions: Object.prototype.hasOwnProperty.call(body, "instructions")
        ? body.instructions
        : current.instructions,
      connectors: Object.prototype.hasOwnProperty.call(body, "connectors")
        ? body.connectors
        : current.connectors,
      skills: Object.prototype.hasOwnProperty.call(body, "skills")
        ? body.skills
        : current.skills,
      memories: Object.prototype.hasOwnProperty.call(body, "memories")
        ? body.memories
        : current.memories,
      auto_capture: Object.prototype.hasOwnProperty.call(body, "auto_capture")
        ? body.auto_capture
        : current.auto_capture,
    };
    const profile = saveUserSyncProfile(
      auth.providerUser.user.id,
      merged,
      { expectedRevision },
    );
    c.header("etag", syncProfileEtag(profile.revision));
    return c.json({ ok: true, profile });
  } catch (error) {
    if (error instanceof SyncProfileError) return syncErrorJson(c, error);
    throw error;
  }
});

oidcProvider.post("/account-sync/memories", async (c) => {
  const auth = await requireProviderWrite(c);
  if (!auth.ok) return auth.response;
  c.header("cache-control", "no-store");
  try {
    const body = await readSyncJsonBody(c);
    for (const key of Object.keys(body)) {
      if (key !== "text" && key !== "memories") {
        throw new SyncProfileError(
          "invalid_request",
          `request has unknown key "${key}"`,
        );
      }
    }
    let texts: string[];
    if (Object.prototype.hasOwnProperty.call(body, "text")) {
      if (typeof body.text !== "string") {
        throw new SyncProfileError("invalid_memories", "text must be a string");
      }
      const trimmed = body.text.trim();
      if (!trimmed) {
        throw new SyncProfileError("invalid_memories", "text must not be empty");
      }
      if (trimmed.length > 500) {
        throw new SyncProfileError(
          "invalid_memories",
          "text must be at most 500 characters",
        );
      }
      if (trimmed.includes("\u0000")) {
        throw new SyncProfileError(
          "invalid_memories",
          "text must not contain NUL characters",
        );
      }
      texts = [trimmed];
    } else if (Object.prototype.hasOwnProperty.call(body, "memories")) {
      const memories = body.memories;
      if (!Array.isArray(memories)) {
        throw new SyncProfileError(
          "invalid_memories",
          "memories must be an array of strings",
        );
      }
      if (memories.length > 100) {
        throw new SyncProfileError(
          "invalid_memories",
          "memories supports at most 100 entries",
        );
      }
      texts = memories.map((entry) => {
        if (typeof entry !== "string") {
          throw new SyncProfileError(
            "invalid_memories",
            "memories must be an array of strings",
          );
        }
        const trimmed = entry.trim();
        if (!trimmed) {
          throw new SyncProfileError(
            "invalid_memories",
            "memories must not contain empty entries",
          );
        }
        if (trimmed.length > 500) {
          throw new SyncProfileError(
            "invalid_memories",
            "memories entries must be at most 500 characters",
          );
        }
        if (trimmed.includes("\u0000")) {
          throw new SyncProfileError(
            "invalid_memories",
            "memories must not contain NUL characters",
          );
        }
        return trimmed;
      });
    } else {
      throw new SyncProfileError(
        "invalid_request",
        "text or memories is required",
      );
    }
    const result = appendUserMemories(auth.providerUser.user.id, texts);
    c.header("etag", syncProfileEtag(result.profile.revision));
    return c.json({
      ok: true,
      added: result.added,
      profile: result.profile,
    });
  } catch (error) {
    if (error instanceof SyncProfileError) return syncErrorJson(c, error);
    throw error;
  }
});

oidcProvider.delete("/account-sync/profile", async (c) => {
  const auth = await requireProviderWrite(c);
  if (!auth.ok) return auth.response;
  c.header("cache-control", "no-store");
  deleteUserSyncProfile(auth.providerUser.user.id);
  const profile = getUserSyncProfile(auth.providerUser.user.id);
  c.header("etag", syncProfileEtag(profile.revision));
  return c.json({ ok: true, profile });
});

oidcProvider.get("/account-sync/marketplace.json", async (c) => {
  const providerUser = await resolveProviderBearerUser(c);
  if (!providerUser) {
    c.header("cache-control", "no-store");
    return c.json(
      {
        error: "invalid_token",
        error_description: "A valid Relay provider bearer token is required",
      },
      401,
    );
  }
  const profile = getUserSyncProfile(providerUser.user.id);
  const built = buildSyncMarketplaceJson(profile, publicOrigin(c));
  const body = built?.body ?? {
    name: SYNC_MARKETPLACE_NAME,
    owner: { name: "Relay" },
    plugins: [],
  };
  c.header("cache-control", "no-store");
  return c.json(body);
});

oidcProvider.get("/account-sync/plugins/:file", async (c) => {
  const providerUser = await resolveProviderBearerUser(c);
  if (!providerUser) {
    c.header("cache-control", "no-store");
    return c.json(
      {
        error: "invalid_token",
        error_description: "A valid Relay provider bearer token is required",
      },
      401,
    );
  }
  const file = c.req.param("file") || "";
  if (!file.endsWith(".zip")) {
    return c.json({ error: "not_found" }, 404);
  }
  const hash = file.slice(0, -4);
  if (!/^[a-f0-9]{64}$/.test(hash)) {
    return c.json({ error: "not_found" }, 404);
  }
  const profile = getUserSyncProfile(providerUser.user.id);
  const archive = buildSyncSkillArchive(profile);
  if (!archive || archive.hash !== hash) {
    return c.json({ error: "not_found" }, 404);
  }
  return new Response(archive.bytes, {
    status: 200,
    headers: {
      "content-type": "application/zip",
      "content-length": String(archive.bytes.byteLength),
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
});

oidcProvider.get("/account/sync", (c) => {
  if (!prov.isProviderEnabled()) return providerDisabledHtml(c);
  const json = isJsonRequest(c);
  const session = prov.getContextLocalSession(c);
  if (!session) {
    if (json) return jsonError(c, 401, "unauthorized", "Sign in required");
    return c.redirect(
      `/login?return_to=${encodeURIComponent("/account/sync")}`,
      302,
    );
  }
  const profile = getUserSyncProfile(session.user.id);
  if (json) return c.json({ ok: true, profile });
  const saved = c.req.query("saved") === "1";
  const error = (c.req.query("error") || "").trim() || null;
  return c.html(accountSyncPageHtml({ profile, saved, error }));
});

oidcProvider.post("/account/sync", async (c) => {
  if (!prov.isProviderEnabled()) {
    return isJsonRequest(c) ? providerDisabledJson(c) : providerDisabledHtml(c);
  }
  const json = isJsonRequest(c);
  const session = prov.getContextLocalSession(c);
  if (!session) {
    if (json) return jsonError(c, 401, "unauthorized", "Sign in required");
    return c.redirect(
      `/login?return_to=${encodeURIComponent("/account/sync")}`,
      302,
    );
  }
  const body = await readBody(c);
  try {
    const current = getUserSyncProfile(session.user.id);
    const input = syncInputFromBody(body, {
      instructions: current.instructions,
      connectors: current.connectors,
      skills: current.skills,
      memories: current.memories,
      auto_capture: current.auto_capture,
    });
    const profile = saveUserSyncProfile(session.user.id, input);
    insertAudit({
      event: "oidc.account_sync.update",
      outcome: "success",
      principal: session.user.id,
      email: session.view.email,
      ip: clientIp(c),
    });
    if (json) return c.json({ ok: true, profile });
    return c.redirect("/account/sync?saved=1", 302);
  } catch (error) {
    if (error instanceof SyncProfileError) {
      if (json) return jsonError(c, error.status, error.code, error.message);
      return c.html(
        accountSyncPageHtml({
          profile: getUserSyncProfile(session.user.id),
          error: error.message,
        }),
        error.status as any,
      );
    }
    throw error;
  }
});

/* -------------------------------------------------------------------------- */
/* Password reset (forgot / reset)                                            */
/* -------------------------------------------------------------------------- */

oidcProvider.get("/forgot-password", (c) => {
  if (!prov.isProviderEnabled()) return providerDisabledHtml(c);
  const returnTo = prov.safeReturnTo(c.req.query("return_to"));
  return c.html(
    forgotPasswordPageHtml({
      returnTo,
      smtpConfigured: isSmtpConfigured(),
    }),
  );
});

oidcProvider.post("/forgot-password", async (c) => {
  const json = isJsonRequest(c);
  const ip = clientIp(c);
  if (!prov.isProviderEnabled()) {
    return json ? providerDisabledJson(c) : providerDisabledHtml(c);
  }
  const rate = takeToken(
    `oidc:password_reset:${ip}`,
    PASSWORD_RESET_REQUEST_LIMIT_PER_MINUTE,
  );
  if (!rate.ok) {
    c.header("retry-after", String(rate.retryAfter ?? 60));
    const message = "Too many password reset requests. Try again shortly.";
    if (json) return jsonError(c, 429, "rate_limited", message);
    return c.html(
      forgotPasswordPageHtml({
        smtpConfigured: isSmtpConfigured(),
        error: message,
      }),
      429 as any,
    );
  }
  const body = await readBody(c);
  const email = prov.normalizeEmail(str(body, "email"));
  const returnTo = prov.safeReturnTo(
    str(body, "return_to") || c.req.query("return_to"),
  );
  if (!prov.isValidEmail(email)) {
    const message = "Enter a valid email address.";
    if (json) return jsonError(c, 400, "invalid_email", message);
    return c.html(
      forgotPasswordPageHtml({
        returnTo,
        email,
        smtpConfigured: isSmtpConfigured(),
        error: message,
      }),
      400 as any,
    );
  }
  if (!isSmtpConfigured()) {
    const message = "Password reset email is not configured (SMTP).";
    if (json) return jsonError(c, 503, "email_not_configured", message);
    return c.html(
      forgotPasswordPageHtml({
        returnTo,
        email,
        smtpConfigured: false,
        error: message,
      }),
      503 as any,
    );
  }
  const resetOrigin = trustedPublicOrigin(c);
  if (!resetOrigin) {
    console.warn(
      "[router] password reset link requires PUBLIC_URL when the request host is not loopback",
    );
    const message =
      "Password reset is unavailable because PUBLIC_URL is not configured.";
    if (json) return jsonError(c, 503, "public_url_required", message);
    return c.html(
      forgotPasswordPageHtml({
        returnTo,
        email,
        smtpConfigured: true,
        error: message,
      }),
      503 as any,
    );
  }

  const user = dbm.getUserRowByEmail(email);
  if (user && user.status === "active") {
    const token = `relay-reset-${randomToken(32)}`;
    const expiresAt = new Date(
      Date.now() + PASSWORD_RESET_TTL_MS,
    ).toISOString();
    dbm.insertPasswordResetTokenRow({
      user_id: user.id,
      token_hash: hashToken(token),
      expires_at: expiresAt,
      ip,
    });
    const resetUrl = `${resetOrigin}/reset-password?token=${encodeURIComponent(token)}`;
    try {
      await sendPasswordResetEmail({
        to: user.email,
        resetUrl,
        expiresMinutes: PASSWORD_RESET_TTL_MINUTES,
        displayName: user.display_name || user.username || null,
      });
      insertAudit({
        event: "oidc.password_reset.request",
        outcome: "success",
        principal: user.id,
        email: user.email,
        detail: "sent",
        ip,
      });
    } catch {
      dbm.deletePasswordResetTokensByUser(user.id);
      console.warn(
        "[router] password reset email delivery failed; check SMTP configuration",
      );
      insertAudit({
        event: "oidc.password_reset.request",
        outcome: "failure",
        principal: user.id,
        email: user.email,
        detail: "delivery_failed",
        ip,
      });
    }
  }

  const message =
    "If an account exists for that email, a password reset link has been sent.";
  if (json) {
    return c.json(
      { ok: true, status: "accepted", message },
      202,
    );
  }
  return c.html(
    noticePageHtml({
      title: "Check your email",
      message,
      linkHref: "/login",
      linkLabel: "Back to sign in",
    }),
    202 as any,
  );
});

oidcProvider.get("/reset-password", (c) => {
  if (!prov.isProviderEnabled()) return providerDisabledHtml(c);
  const token = (c.req.query("token") || "").trim();
  const resolved = getUsablePasswordResetToken(token);
  if (!resolved) {
    return c.html(
      resetPasswordPageHtml({
        invalid: true,
        error: "This reset link is invalid or has expired.",
      }),
      400 as any,
    );
  }
  return c.html(
    resetPasswordPageHtml({ token, email: resolved.user.email }),
  );
});

oidcProvider.post("/reset-password", async (c) => {
  const json = isJsonRequest(c);
  const ip = clientIp(c);
  if (!prov.isProviderEnabled()) {
    return json ? providerDisabledJson(c) : providerDisabledHtml(c);
  }
  const rate = takeToken(
    `oidc:password_reset:submit:${ip}`,
    PASSWORD_RESET_SUBMIT_LIMIT_PER_MINUTE,
  );
  if (!rate.ok) {
    c.header("retry-after", String(rate.retryAfter ?? 60));
    const message = "Too many password reset attempts. Try again shortly.";
    if (json) return jsonError(c, 429, "rate_limited", message);
    return c.html(
      resetPasswordPageHtml({ invalid: true, error: message }),
      429 as any,
    );
  }
  const body = await readBody(c);
  const token = str(body, "token").trim();
  const password = str(body, "password");
  const confirm = str(body, "confirm_password") || str(body, "confirm");

  const failReset = (
    status: number,
    code: string,
    message: string,
    invalidToken = false,
  ) => {
    if (json) return jsonError(c, status, code, message);
    if (invalidToken || !token) {
      return c.html(
        resetPasswordPageHtml({ invalid: true, error: message }),
        status as any,
      );
    }
    return c.html(
      resetPasswordPageHtml({ token, error: message }),
      status as any,
    );
  };

  if (!token) {
    return failReset(
      400,
      "invalid_token",
      "This reset link is invalid or has expired.",
      true,
    );
  }
  const pwdError = prov.passwordError(password);
  if (pwdError) {
    return failReset(400, "invalid_password", pwdError);
  }
  if (confirm && confirm !== password) {
    return failReset(400, "password_mismatch", "Passwords do not match.");
  }
  const tokenHash = hashToken(token);
  const row = dbm.getPasswordResetTokenRowByHash(tokenHash);
  if (!isUsablePasswordResetToken(row)) {
    return failReset(
      400,
      "invalid_token",
      "This reset link is invalid or has expired.",
      true,
    );
  }
  const user = dbm.getUserRowById(row.user_id);
  if (!user || user.status !== "active") {
    dbm.deletePasswordResetTokensByUser(row.user_id);
    return failReset(
      400,
      "invalid_token",
      "This reset link is invalid or has expired.",
      true,
    );
  }
  // Hash before the atomic consume so a concurrent/late failure cannot leave
  // a half-applied password change.
  const passwordHash = await hashPassword(password);
  if (!dbm.consumePasswordResetTokenRow(tokenHash)) {
    return failReset(
      400,
      "invalid_token",
      "This reset link is invalid or has expired.",
      true,
    );
  }
  dbm.updateUserRow(user.id, { password_hash: passwordHash });
  dbm.deleteUserSessionsByUser(user.id);
  dbm.revokeUserOidcGrants(user.id);
  revokeDeviceFlowFamiliesForUser(user.id);
  dbm.deletePasswordResetTokensByUser(user.id);
  insertAudit({
    event: "oidc.password_reset.complete",
    outcome: "success",
    principal: user.id,
    email: user.email,
    ip,
  });
  const message = "Password updated. Sign in with your new password.";
  if (json) return c.json({ ok: true, message });
  return c.html(
    noticePageHtml({
      title: "Password updated",
      message,
      linkHref: "/login",
      linkLabel: "Sign in",
    }),
  );
});

/* -------------------------------------------------------------------------- */
/* Account two-factor self-service                                            */
/* -------------------------------------------------------------------------- */

oidcProvider.get("/account/2fa/setup", (c) => {
  const json = isJsonRequest(c);
  if (!prov.isProviderEnabled()) {
    return json ? providerDisabledJson(c) : providerDisabledHtml(c);
  }
  const session = prov.getContextLocalSession(c);
  if (!session) {
    if (json) return jsonError(c, 401, "unauthorized", "Sign in required");
    return c.redirect(
      `/login?return_to=${encodeURIComponent("/account/2fa/setup")}`,
      302,
    );
  }
  const user = dbm.getUserRowById(session.user.id);
  if (!user) {
    if (json) return jsonError(c, 401, "unauthorized", "Sign in required");
    return c.redirect("/login", 302);
  }
  if (user.totp_enabled) {
    if (json) {
      return jsonError(
        c,
        409,
        "already_enabled",
        "Two-factor authentication is already enabled.",
      );
    }
    return c.redirect("/account", 302);
  }
  const secret = generateTotpSecret();
  dbm.setUserPendingTotpSecret(user.id, encryptSecret(secret));
  const otpauthUri = buildTotpUri({ secret, email: user.email });
  if (json) {
    return c.json({
      ok: true,
      email: user.email,
      secret,
      otpauth_uri: otpauthUri,
    });
  }
  return c.html(
    twoFactorSetupPageHtml({
      secret,
      otpauthUri,
      email: user.email,
    }),
  );
});

oidcProvider.post("/account/2fa/setup", async (c) => {
  const json = isJsonRequest(c);
  const ip = clientIp(c);
  if (!prov.isProviderEnabled()) {
    return json ? providerDisabledJson(c) : providerDisabledHtml(c);
  }
  const session = prov.getContextLocalSession(c);
  if (!session) {
    if (json) return jsonError(c, 401, "unauthorized", "Sign in required");
    return c.redirect(
      `/login?return_to=${encodeURIComponent("/account/2fa/setup")}`,
      302,
    );
  }
  const user = dbm.getUserRowById(session.user.id);
  if (!user) {
    if (json) return jsonError(c, 401, "unauthorized", "Sign in required");
    return c.redirect("/login", 302);
  }
  const setupRate = takeToken(`oidc:2fa:setup:${user.id}:${ip}`, 30);
  if (!setupRate.ok) {
    c.header("retry-after", String(setupRate.retryAfter ?? 60));
    const message = "Too many two-factor attempts. Try again later.";
    if (json) return jsonError(c, 429, "rate_limited", message);
    return c.html(errorHtml("Too many attempts", message), 429 as any);
  }
  if (user.totp_enabled) {
    if (json) {
      return jsonError(
        c,
        409,
        "already_enabled",
        "Two-factor authentication is already enabled.",
      );
    }
    return c.redirect("/account", 302);
  }
  const body = await readBody(c);
  const code = str(body, "code").trim();
  const pendingEncrypted = user.totp_pending_secret;
  const secret = pendingEncrypted ? decryptSecret(pendingEncrypted) : "";
  if (!secret) {
    const message =
      "Your two-factor setup expired. Start setup again to get a new key.";
    if (json) return jsonError(c, 400, "setup_expired", message);
    return c.html(
      errorHtml("Setup expired", message),
      400 as any,
    );
  }
  const otpauthUri = buildTotpUri({ secret, email: user.email });
  const invalid = (message: string) => {
    if (json) return jsonError(c, 400, "invalid_code", message);
    return c.html(
      twoFactorSetupPageHtml({
        secret,
        otpauthUri,
        email: user.email,
        error: message,
      }),
      400 as any,
    );
  };
  if (!code) {
    return invalid("Enter the 6-digit code from your authenticator app.");
  }
  const verified = verifyTotpCode(secret, code);
  if (!verified.ok) {
    return invalid("Invalid authentication code.");
  }
  dbm.enableUserTotp(user.id, encryptSecret(secret), verified.step);
  const recoveryCodes = generateRecoveryCodes(10);
  dbm.replaceUserRecoveryCodes(
    user.id,
    recoveryCodes.map((recoveryCode) => hashRecoveryCode(recoveryCode)),
  );
  insertAudit({
    event: "oidc.2fa.enable",
    outcome: "success",
    principal: user.id,
    email: user.email,
    ip,
  });
  if (json) {
    return c.json({
      ok: true,
      two_factor_enabled: true,
      recovery_codes: recoveryCodes,
    });
  }
  return c.html(
    recoveryCodesPageHtml({ codes: recoveryCodes, email: user.email }),
  );
});

oidcProvider.post("/account/2fa/disable", async (c) => {
  const json = isJsonRequest(c);
  const ip = clientIp(c);
  if (!prov.isProviderEnabled()) {
    return json ? providerDisabledJson(c) : providerDisabledHtml(c);
  }
  const session = prov.getContextLocalSession(c);
  if (!session) {
    if (json) return jsonError(c, 401, "unauthorized", "Sign in required");
    return c.redirect(`/login?return_to=${encodeURIComponent("/account")}`, 302);
  }
  const user = dbm.getUserRowById(session.user.id);
  if (!user) {
    if (json) return jsonError(c, 401, "unauthorized", "Sign in required");
    return c.redirect("/login", 302);
  }
  const body = await readBody(c);
  const password = str(body, "password");
  const disableRate = takeToken(`oidc:2fa:disable:${user.id}:${ip}`, 10);
  if (!disableRate.ok) {
    c.header("retry-after", String(disableRate.retryAfter ?? 60));
    const message = "Too many password attempts. Try again later.";
    if (json) return jsonError(c, 429, "rate_limited", message);
    return c.html(errorHtml("Too many attempts", message), 429 as any);
  }
  const valid = password ? await prov.verifyUserPassword(user, password) : false;
  if (!valid) {
    const message = "Password is incorrect.";
    if (json) return jsonError(c, 400, "invalid_password", message);
    return c.html(errorHtml("Invalid password", message), 400 as any);
  }
  dbm.disableUserTotp(user.id);
  insertAudit({
    event: "oidc.2fa.disable",
    outcome: "success",
    principal: user.id,
    email: user.email,
    ip,
  });
  if (json) return c.json({ ok: true, two_factor_enabled: false });
  return c.redirect("/account", 302);
});

oidcProvider.post("/account/2fa/recovery-codes", async (c) => {
  const json = isJsonRequest(c);
  const ip = clientIp(c);
  if (!prov.isProviderEnabled()) {
    return json ? providerDisabledJson(c) : providerDisabledHtml(c);
  }
  const session = prov.getContextLocalSession(c);
  if (!session) {
    if (json) return jsonError(c, 401, "unauthorized", "Sign in required");
    return c.redirect(`/login?return_to=${encodeURIComponent("/account")}`, 302);
  }
  const user = dbm.getUserRowById(session.user.id);
  if (!user) {
    if (json) return jsonError(c, 401, "unauthorized", "Sign in required");
    return c.redirect("/login", 302);
  }
  if (!user.totp_enabled) {
    const message = "Two-factor authentication is not enabled.";
    if (json) return jsonError(c, 400, "two_factor_disabled", message);
    return c.html(errorHtml("Two-factor disabled", message), 400 as any);
  }
  const body = await readBody(c);
  const password = str(body, "password");
  const recoveryRate = takeToken(`oidc:2fa:recovery:${user.id}:${ip}`, 10);
  if (!recoveryRate.ok) {
    c.header("retry-after", String(recoveryRate.retryAfter ?? 60));
    const message = "Too many password attempts. Try again later.";
    if (json) return jsonError(c, 429, "rate_limited", message);
    return c.html(errorHtml("Too many attempts", message), 429 as any);
  }
  const valid = password ? await prov.verifyUserPassword(user, password) : false;
  if (!valid) {
    const message = "Password is incorrect.";
    if (json) return jsonError(c, 400, "invalid_password", message);
    return c.html(errorHtml("Invalid password", message), 400 as any);
  }
  const recoveryCodes = generateRecoveryCodes(10);
  dbm.replaceUserRecoveryCodes(
    user.id,
    recoveryCodes.map((recoveryCode) => hashRecoveryCode(recoveryCode)),
  );
  insertAudit({
    event: "oidc.2fa.recovery_codes",
    outcome: "success",
    principal: user.id,
    email: user.email,
    ip,
  });
  if (json) {
    return c.json({ ok: true, recovery_codes: recoveryCodes });
  }
  return c.html(
    recoveryCodesPageHtml({ codes: recoveryCodes, email: user.email }),
  );
});

/* -------------------------------------------------------------------------- */
/* Waitlist helpers                                                           */
/* -------------------------------------------------------------------------- */

function approveWaitlistAutomatically(
  entry: dbm.WaitlistEntry,
  policy: dbm.RegistrationPolicy,
  origin: string,
  decidedBy: string,
): prov.IssuedInvite | null {
  const issued = prov.issueInvite(
    {
      email: entry.email,
      role_id: prov.defaultRoleId(policy),
      group_ids: prov.defaultGroupIds(policy),
      created_by: decidedBy,
      expires_in_days: 7,
      max_uses: 1,
    },
    origin,
  );
  if (!dbm.decideWaitlistRow(entry.id, "approved", issued.invite.id, decidedBy)) {
    dbm.revokeInviteRow(issued.invite.id);
    return null;
  }
  return issued;
}

function waitlistApprovedResponse(
  c: Context,
  json: boolean,
  issued: prov.IssuedInvite,
  message: string,
) {
  if (json) {
    return c.json(
      {
        ok: true,
        status: "approved",
        message,
        invite_token: issued.token,
        accept_url: issued.accept_url,
      },
      201,
    );
  }
  return c.html(
    noticePageHtml({
      title: "You're approved",
      message:
        "Your request was approved. Use the secure invite link below to finish creating your account.",
      linkHref: issued.accept_url,
      linkLabel: "Complete registration",
    }),
    201 as any,
  );
}

function waitlistPendingResponse(c: Context, json: boolean, message: string) {
  if (json) return c.json({ ok: true, status: "pending", message }, 202);
  return c.html(
    noticePageHtml({
      title: "You're on the waitlist",
      message,
      linkHref: "/login",
      linkLabel: "Back to sign in",
    }),
    202 as any,
  );
}

/* -------------------------------------------------------------------------- */
/* Registration                                                               */
/* -------------------------------------------------------------------------- */

oidcProvider.get("/register", (c) => {
  if (!prov.isProviderEnabled()) return providerDisabledHtml(c);
  const policy = dbm.getRegistrationPolicy();
  const firstRun = prov.needsFirstAdminSetup();
  const inviteToken = firstRun ? "" : (c.req.query("invite") || "");
  const returnTo = prov.safeReturnTo(c.req.query("return_to"));
  let inviteEmail: string | null = null;
  let error: string | null = null;
  if (inviteToken) {
    const invite = prov.findUsableInvite(inviteToken);
    if (invite) {
      inviteEmail = invite.email;
    } else {
      error = "That invite link is invalid, expired, or already used.";
    }
  }
  return c.html(
    registerPageHtml({
      policy,
      inviteToken: inviteToken || null,
      returnTo,
      inviteEmail,
      error,
      firstRun,
    }),
  );
});

function completeRegistration(
  c: Context,
  json: boolean,
  user: dbm.UserView,
  returnTo: string | null,
  ip: string,
  detail: string,
) {
  const session = prov.createLocalUserSession(user.id, {
    ip,
    userAgent: c.req.header("user-agent") ?? null,
  });
  prov.setLocalSessionCookie(c, session.token, session.maxAgeSec);
  insertAudit({
    event: "oidc.register",
    outcome: "success",
    principal: user.id,
    email: user.email,
    groups: user.groups,
    detail,
    ip,
  });
  if (json) return c.json({ ok: true, status: "active", user }, 201);
  return c.redirect(returnTo || "/account", 302);
}

oidcProvider.post("/register", async (c) => {
  const json = isJsonRequest(c);
  const ip = clientIp(c);
  if (!prov.isProviderEnabled()) {
    return json
      ? providerDisabledJson(c)
      : htmlError(c, 404, "Provider unavailable", "The OpenID Connect provider is disabled.");
  }
  const policy = dbm.getRegistrationPolicy();
  const firstRun = prov.needsFirstAdminSetup();
  const body = await readBody(c);
  const email = prov.normalizeEmail(str(body, "email") || c.req.query("email"));
  const password = str(body, "password");
  const displayNameRaw = str(body, "display_name");
  const usernameRaw = str(body, "username");
  const inviteToken = str(body, "invite_token") || c.req.query("invite") || "";
  const returnTo = prov.safeReturnTo(
    str(body, "return_to") || c.req.query("return_to"),
  );

  const respondError = (
    status: number,
    code: string,
    message: string,
    extra?: Record<string, unknown>,
  ) => {
    if (json) return jsonError(c, status, code, message, extra);
    return c.html(
      registerPageHtml({
        policy,
        inviteToken: inviteToken || null,
        returnTo,
        email,
        displayName: displayNameRaw,
        username: usernameRaw,
        error: message,
        firstRun,
      }),
      status as any,
    );
  };

  const rate = takeToken(`oidc:register:${ip}`, REGISTER_LIMIT_PER_MINUTE);
  if (!rate.ok) {
    c.header("retry-after", String(rate.retryAfter ?? 60));
    return respondError(
      429,
      "rate_limited",
      "Too many registration attempts. Try again later.",
    );
  }

  if (!prov.isValidEmail(email)) {
    return respondError(400, "invalid_email", "Enter a valid email address.");
  }
  const pwdError = prov.passwordError(password);
  if (pwdError) {
    return respondError(400, "invalid_password", pwdError);
  }
  const displayName = prov.normalizeDisplayName(displayNameRaw);
  if (!displayName.ok) {
    return respondError(400, "invalid_display_name", displayName.error);
  }
  const username = prov.normalizeUsername(usernameRaw, email);
  if (!username.ok) {
    return respondError(400, "invalid_username", username.error);
  }

  const origin = publicOrigin(c);

  /*
   * First run: no local accounts exist. The first registration is the
   * administrator and bypasses invite/waitlist/domain policy (and there is no
   * email verification in Relay). Once any account exists, normal policy
   * applies.
   */
  if (firstRun) {
    try {
      const user = await prov.createLocalUser({
        email,
        password,
        username: username.value,
        display_name: displayName.value,
        role_id: dbm.ROLE_ADMIN_ID,
        group_ids: [],
        status: "active",
        require_no_users: true,
      });
      return completeRegistration(c, json, user, returnTo, ip, "first-admin");
    } catch (error) {
      if (error instanceof prov.LocalUserError) {
        return respondError(error.status, error.code, error.message);
      }
      throw error;
    }
  }

  /* Invite path: bypasses mode + domain restrictions, but not duplicate check. */
  if (inviteToken) {
    const invite = prov.findUsableInvite(inviteToken, email);
    if (!invite) {
      return respondError(
        403,
        "invite_invalid",
        "This invite link is invalid, expired, already used, or bound to another email.",
      );
    }
    if (dbm.getUserRowByEmail(email)) {
      return respondError(
        409,
        "email_taken",
        "An account with this email already exists.",
      );
    }
    const inviteView = dbm.inviteRowToView(invite);
    const roleId =
      invite.role_id && dbm.getRoleById(invite.role_id)
        ? invite.role_id
        : prov.defaultRoleId(policy);
    const groupIds = inviteView.group_ids.filter((id) => !!dbm.getGroupById(id));
    if (!dbm.consumeInviteRow(invite.id)) {
      return respondError(
        403,
        "invite_invalid",
        "This invite link is invalid, expired, or already used.",
      );
    }
    let user: dbm.UserView;
    try {
      user = await prov.createLocalUser({
        email,
        password,
        username: username.value,
        display_name: displayName.value,
        role_id: roleId,
        group_ids: groupIds,
        status: "active",
      });
    } catch (error) {
      dbm.releaseInviteUse(invite.id);
      if (error instanceof prov.LocalUserError) {
        return respondError(error.status, error.code, error.message);
      }
      throw error;
    }
    return completeRegistration(c, json, user, returnTo, ip, "invite");
  }

  const mode = policy.mode;
  if (mode === "closed") {
    return respondError(
      403,
      "registration_closed",
      "Registration is currently closed.",
    );
  }
  const domain = email.split("@")[1] || "";
  if (policy.blocked_email_domains.includes(domain)) {
    return respondError(
      403,
      "domain_blocked",
      "Registration is not available for this email domain.",
    );
  }
  if (
    policy.allowed_email_domains.length > 0 &&
    !policy.allowed_email_domains.includes(domain)
  ) {
    return respondError(
      403,
      "domain_not_allowed",
      "This email domain is not allowed to register. You can request access via the waitlist.",
      {
        waitlist_available: policy.allow_public_waitlist,
      },
    );
  }
  if (mode === "invite_only") {
    return respondError(
      403,
      "invite_required",
      "Registration requires an invite. Ask an administrator for an invite link.",
    );
  }

  if (mode === "waitlist") {
    const { entry, created } = dbm.insertWaitlistRow({
      email,
      name: displayName.value || username.value,
      reason: null,
    });
    if (!created) {
      if (policy.auto_approve_waitlist && entry.status === "pending") {
        const issued = approveWaitlistAutomatically(
          entry,
          policy,
          origin,
          "auto",
        );
        if (issued) {
          insertAudit({
            event: "oidc.waitlist.approve",
            outcome: "success",
            email: entry.email,
            detail: "auto",
            ip,
          });
          return waitlistApprovedResponse(
            c,
            json,
            issued,
            "Your waitlist request was automatically approved. Use the invite link to finish creating your account.",
          );
        }
      }
      return waitlistPendingResponse(
        c,
        json,
        entry.status === "pending"
          ? "You are already on the waitlist."
          : "Your waitlist request has already been decided.",
      );
    }
    insertAudit({
      event: "oidc.waitlist.signup",
      outcome: "success",
      email: entry.email,
      ip,
    });
    if (policy.auto_approve_waitlist) {
      const issued = approveWaitlistAutomatically(entry, policy, origin, "auto");
      if (issued) {
        insertAudit({
          event: "oidc.waitlist.approve",
          outcome: "success",
          email: entry.email,
          detail: "auto",
          ip,
        });
        return waitlistApprovedResponse(
          c,
          json,
          issued,
          "Your waitlist request was automatically approved. Use the invite link to finish creating your account.",
        );
      }
    }
    return waitlistPendingResponse(
      c,
      json,
      "You have been added to the waitlist. An administrator will review your request.",
    );
  }

  /* mode === "open" */
  let user: dbm.UserView;
  try {
    user = await prov.createLocalUser({
      email,
      password,
      username: username.value,
      display_name: displayName.value,
      role_id: prov.defaultRoleId(policy),
      group_ids: prov.defaultGroupIds(policy),
      status: "active",
    });
  } catch (error) {
    if (error instanceof prov.LocalUserError) {
      return respondError(error.status, error.code, error.message);
    }
    throw error;
  }
  return completeRegistration(c, json, user, returnTo, ip, "open");
});

oidcProvider.post("/waitlist", async (c) => {
  const json = isJsonRequest(c);
  const ip = clientIp(c);
  if (!prov.isProviderEnabled()) {
    return json
      ? providerDisabledJson(c)
      : htmlError(c, 404, "Provider unavailable", "The OpenID Connect provider is disabled.");
  }
  const policy = dbm.getRegistrationPolicy();
  if (!policy.allow_public_waitlist) {
    const message = "The public waitlist is not available.";
    if (json) return jsonError(c, 403, "waitlist_disabled", message);
    return htmlError(c, 403, "Waitlist unavailable", message);
  }
  const rate = takeToken(`oidc:waitlist:${ip}`, WAITLIST_LIMIT_PER_MINUTE);
  if (!rate.ok) {
    c.header("retry-after", String(rate.retryAfter ?? 60));
    const message = "Too many waitlist requests. Try again later.";
    if (json) return jsonError(c, 429, "rate_limited", message);
    return htmlError(c, 429, "Slow down", message);
  }
  const body = await readBody(c);
  const email = prov.normalizeEmail(str(body, "email"));
  if (!prov.isValidEmail(email)) {
    const message = "Enter a valid email address.";
    if (json) return jsonError(c, 400, "invalid_email", message);
    return htmlError(c, 400, "Invalid email", message);
  }
  const domain = email.split("@")[1] || "";
  if (policy.blocked_email_domains.includes(domain)) {
    const message = "Registration is not available for this email domain.";
    if (json) return jsonError(c, 403, "domain_blocked", message);
    return htmlError(c, 403, "Domain blocked", message);
  }
  const canAutoApprove =
    policy.auto_approve_waitlist &&
    (policy.allowed_email_domains.length === 0 ||
      policy.allowed_email_domains.includes(domain));
  const name = str(body, "name").trim().slice(0, 120) || null;
  const reason = str(body, "reason").trim().slice(0, 1000) || null;
  const origin = publicOrigin(c);
  const { entry, created } = dbm.insertWaitlistRow({ email, name, reason });
  if (created) {
    insertAudit({
      event: "oidc.waitlist.signup",
      outcome: "success",
      email: entry.email,
      ip,
    });
  }
  if (created && canAutoApprove) {
    const issued = approveWaitlistAutomatically(entry, policy, origin, "auto");
    if (issued) {
      insertAudit({
        event: "oidc.waitlist.approve",
        outcome: "success",
        email: entry.email,
        detail: "auto",
        ip,
      });
      return waitlistApprovedResponse(
        c,
        json,
        issued,
        "Your request was automatically approved. Use the invite link to finish creating your account.",
      );
    }
  }
  if (!created && canAutoApprove && entry.status === "pending") {
    const issued = approveWaitlistAutomatically(entry, policy, origin, "auto");
    if (issued) {
      insertAudit({
        event: "oidc.waitlist.approve",
        outcome: "success",
        email: entry.email,
        detail: "auto",
        ip,
      });
      return waitlistApprovedResponse(
        c,
        json,
        issued,
        "Your request was automatically approved. Use the invite link to finish creating your account.",
      );
    }
  }
  return waitlistPendingResponse(
    c,
    json,
    created
      ? "You have been added to the waitlist. An administrator will review your request."
      : "You are already on the waitlist.",
  );
});

/* -------------------------------------------------------------------------- */
/* Authorization endpoint + consent                                           */
/* -------------------------------------------------------------------------- */

function authorizeHardError(
  c: Context,
  status: number,
  error: string,
  description: string,
) {
  if (isJsonRequest(c)) {
    return c.json(
      { ok: false, error: { code: error, message: description } },
      status as any,
    );
  }
  return c.html(
    errorHtml("Authorization error", `${error}: ${description}`),
    status as any,
  );
}

oidcProvider.get("/oauth/authorize", (c) => {
  if (!prov.isProviderEnabled()) {
    return authorizeHardError(
      c,
      404,
      "provider_disabled",
      "The OpenID Connect provider is disabled.",
    );
  }
  const clientId = c.req.query("client_id") || "";
  const redirectUri = c.req.query("redirect_uri") || "";
  if (!clientId || !redirectUri) {
    return authorizeHardError(
      c,
      400,
      "invalid_request",
      "client_id and redirect_uri are required.",
    );
  }
  const clientRow = dbm.getClientRowByClientId(clientId);
  if (!clientRow || !clientRow.enabled) {
    return authorizeHardError(
      c,
      400,
      "invalid_client",
      "Unknown or disabled client.",
    );
  }
  const client = dbm.clientRowToView(clientRow);
  if (!client.redirect_uris.includes(redirectUri)) {
    return authorizeHardError(
      c,
      400,
      "invalid_request",
      "redirect_uri is not registered for this client.",
    );
  }

  const stateParam = c.req.query("state");
  const state = stateParam === undefined ? null : stateParam;
  const nonceParam = c.req.query("nonce");
  const nonce = nonceParam === undefined ? null : nonceParam;

  const redirectError = (error: string, description: string) =>
    c.redirect(
      prov.buildRedirectUrl(redirectUri, {
        error,
        error_description: description,
        state,
      }),
      302,
    );

  const responseType = c.req.query("response_type") || "";
  if (responseType !== "code") {
    return redirectError(
      "unsupported_response_type",
      "response_type must be code",
    );
  }
  const rawScope = c.req.query("scope") || "openid";
  const scopes = rawScope.split(/\s+/).filter(Boolean);
  if (!scopes.includes("openid")) {
    return redirectError("invalid_scope", "openid scope is required");
  }
  const unsupported = scopes.filter(
    (scope) =>
      !(prov.OIDC_SUPPORTED_SCOPES as readonly string[]).includes(scope),
  );
  if (unsupported.length > 0) {
    return redirectError(
      "invalid_scope",
      `unsupported scope(s): ${unsupported.join(", ")}`,
    );
  }
  const notAllowed = scopes.filter((scope) => !client.scopes.includes(scope));
  if (notAllowed.length > 0) {
    return redirectError(
      "invalid_scope",
      `scope(s) not allowed for this client: ${notAllowed.join(", ")}`,
    );
  }
  const codeChallenge = c.req.query("code_challenge") || "";
  const codeChallengeMethod = c.req.query("code_challenge_method") || "";
  if (!codeChallenge || codeChallengeMethod !== "S256") {
    return redirectError(
      "invalid_request",
      "PKCE is required: code_challenge with code_challenge_method=S256",
    );
  }
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
    return redirectError("invalid_request", "invalid code_challenge format");
  }

  const session = prov.getContextLocalSession(c);
  if (!session) {
    const url = new URL(c.req.url);
    const currentPath = `${url.pathname}${url.search}`;
    return c.redirect(
      `/login?return_to=${encodeURIComponent(currentPath)}`,
      302,
    );
  }
  const normalizedScope = scopes.join(" ");
  const request = dbm.insertAuthRequestRow({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: normalizedScope,
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: codeChallengeMethod,
    user_id: session.user.id,
    expires_at: new Date(Date.now() + CONSENT_TTL_MS).toISOString(),
  });
  return c.html(
    consentPageHtml({
      clientName: client.name,
      clientId: client.client_id,
      scopes,
      userEmail: session.view.email,
      requestId: request.id,
    }),
  );
});

oidcProvider.post("/oauth/authorize/decision", async (c) => {
  const json = isJsonRequest(c);
  if (!prov.isProviderEnabled()) {
    return json
      ? providerDisabledJson(c)
      : htmlError(c, 404, "Provider unavailable", "The OpenID Connect provider is disabled.");
  }
  const body = await readBody(c);
  const requestId = str(body, "request_id");
  let decision = str(body, "decision").toLowerCase();
  if (decision === "approve") decision = "allow";
  if (decision !== "allow" && decision !== "deny") {
    return json
      ? jsonError(c, 400, "invalid_request", "decision must be allow or deny")
      : htmlError(c, 400, "Invalid request", "decision must be allow or deny.");
  }
  if (!requestId) {
    return json
      ? jsonError(c, 400, "invalid_request", "request_id is required")
      : htmlError(c, 400, "Invalid request", "request_id is required.");
  }
  const session = prov.getContextLocalSession(c);
  if (!session) {
    return json
      ? jsonError(c, 401, "unauthorized", "Sign in required")
      : htmlError(c, 401, "Sign in required", "Your session has expired. Sign in again and retry.");
  }
  const request = dbm.getAuthRequestRow(requestId);
  if (!request) {
    return json
      ? jsonError(c, 400, "invalid_request", "Unknown or expired authorization request")
      : htmlError(c, 400, "Invalid request", "Unknown or expired authorization request.");
  }
  if (request.expires_at <= new Date().toISOString()) {
    dbm.deleteAuthRequestRow(requestId);
    return json
      ? jsonError(c, 400, "invalid_request", "Authorization request expired")
      : htmlError(c, 400, "Request expired", "The authorization request has expired. Please try again.");
  }
  if (request.user_id !== session.user.id) {
    return json
      ? jsonError(c, 403, "forbidden", "Authorization request belongs to another user")
      : htmlError(c, 403, "Forbidden", "This authorization request belongs to another user.");
  }
  const ip = clientIp(c);
  if (decision === "deny") {
    dbm.deleteAuthRequestRow(requestId);
    insertAudit({
      event: "oidc.authorize",
      outcome: "denied",
      principal: session.user.id,
      email: session.view.email,
      groups: session.view.groups,
      detail: request.client_id,
      ip,
    });
    c.header("cache-control", "no-store");
    return c.redirect(
      prov.buildRedirectUrl(request.redirect_uri, {
        error: "access_denied",
        error_description: "The user denied the request",
        state: request.state,
      }),
      302,
    );
  }

  if (!request.code_challenge || request.code_challenge_method !== "S256") {
    return json
      ? jsonError(c, 400, "invalid_request", "Authorization request is missing PKCE data")
      : htmlError(c, 400, "Invalid request", "Authorization request is missing PKCE data.");
  }
  const cfg = dbm.getProviderConfig();
  const code = `code_${randomToken(32)}`;
  dbm.insertAuthCodeRow({
    code_hash: hashToken(code),
    client_id: request.client_id,
    user_id: request.user_id || session.user.id,
    redirect_uri: request.redirect_uri,
    scope: request.scope,
    nonce: request.nonce,
    code_challenge: request.code_challenge,
    code_challenge_method: request.code_challenge_method,
    expires_at: new Date(Date.now() + cfg.auth_code_ttl_sec * 1000).toISOString(),
  });
  dbm.deleteAuthRequestRow(requestId);
  insertAudit({
    event: "oidc.authorize",
    outcome: "success",
    principal: session.user.id,
    email: session.view.email,
    groups: session.view.groups,
    detail: request.client_id,
    ip,
  });
  c.header("cache-control", "no-store");
  return c.redirect(
    prov.buildRedirectUrl(request.redirect_uri, {
      code,
      state: request.state,
    }),
    302,
  );
});

/* -------------------------------------------------------------------------- */
/* UserInfo                                                                   */
/* -------------------------------------------------------------------------- */

async function userInfoHandler(c: Context) {
  const unauthorized = (message: string) => {
    c.header("www-authenticate", 'Bearer error="invalid_token"');
    c.header("cache-control", "no-store");
    return c.json(
      { error: "invalid_token", error_description: message },
      401 as any,
    );
  };
  if (!prov.isProviderEnabled()) {
    return unauthorized("provider is disabled");
  }
  const authHeader = c.req.header("authorization") || "";
  const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  let token = bearerMatch ? bearerMatch[1]!.trim() : "";
  if (!token && c.req.method === "POST") {
    const contentType = (c.req.header("content-type") || "").toLowerCase();
    if (
      contentType.includes("application/x-www-form-urlencoded") ||
      contentType.includes("application/json")
    ) {
      const body = await readBody(c);
      const candidate = body.access_token;
      if (typeof candidate === "string") token = candidate.trim();
    }
  }
  if (!token) return unauthorized("missing access token");
  try {
    const issuer = prov.getProviderIssuer(c);
    const info = await prov.getUserInfoForAccessToken(token, issuer);
    c.header("cache-control", "no-store");
    return c.json(info);
  } catch (error) {
    if (error instanceof prov.ProviderTokenError) {
      return unauthorized(error.description);
    }
    throw error;
  }
}

oidcProvider.get("/oauth/userinfo", userInfoHandler);
oidcProvider.post("/oauth/userinfo", userInfoHandler);
