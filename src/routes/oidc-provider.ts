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
import { deleteCookie, getCookie } from "hono/cookie";
import * as dbm from "../oidc-provider-db";
import * as prov from "../oidc-provider";
import { hashPassword, hashToken, randomToken, verifyPassword } from "../oidc-provider-crypto";
import { SESSION_COOKIE_NAME } from "../auth";
import {
  accountPageHtml,
  consentPageHtml,
  errorHtml,
  loginPageHtml,
  noticePageHtml,
  registerPageHtml,
} from "../oidc-provider-pages";
import { publicOrigin } from "../oidc-login";
import { clientIp } from "../middleware";
import { takeToken } from "../limits";
import {
  insertAudit,
  revokeDashboardSessionByToken,
} from "../store";

export const oidcProvider = new Hono();

const LOGIN_LIMIT_PER_MINUTE = 30;
const REGISTER_LIMIT_PER_MINUTE = 10;
const WAITLIST_LIMIT_PER_MINUTE = 30;
const CONSENT_TTL_MS = 10 * 60 * 1000;

/* -------------------------------------------------------------------------- */
/* Request helpers                                                            */
/* -------------------------------------------------------------------------- */

async function readBody(c: Context): Promise<Record<string, unknown>> {
  const contentType = (c.req.header("content-type") || "").toLowerCase();
  try {
    if (contentType.includes("application/json")) {
      const parsed = await c.req.json();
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
      const text = await c.req.text();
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
  return c.html(
    accountPageHtml({
      email: session.view.email,
      displayName: session.view.display_name,
      username: session.view.username,
      roleName: session.view.role_name || "Member",
      roleSlug: session.view.role_slug || "member",
      groups: session.view.groups,
      admin: session.view.admin,
    }),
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
  const inviteToken = c.req.query("invite") || "";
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
