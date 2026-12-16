import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { config } from "./config";
import { resolveApiKey, type ResolvedAuth } from "./keys";
import { getOidcConfig, looksLikeJwt, verifyOidcToken } from "./oidc";
import { resolveOidcAccess } from "./policies";
import { resolveDashboardSession } from "./store";
import {
  resolveLocalUserAdminSession,
  USER_SESSION_COOKIE_NAME,
} from "./oidc-provider";
import {
  getEmailMatchedLocalUserId,
  resolveProviderBearerUser,
} from "./account-sync";

const SESSION_COOKIE = "rc_session";

/** Constant-time-ish string comparison to avoid trivially leaking key length/prefix. */
function safeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : null;
}

/** Extract the master key from either `x-api-key` or `Authorization: Bearer`. */
export function presentedKey(c: Context): string | null {
  const apiKey = c.req.header("x-api-key");
  if (apiKey && apiKey.trim()) return apiKey.trim();
  return bearerToken(c.req.header("authorization"));
}

export function isValidMasterKey(key: string | null): boolean {
  return !!key && safeEqual(key, config.masterKey);
}

export const SESSION_COOKIE_NAME = SESSION_COOKIE;

export const MASTER_AUTH: ResolvedAuth = {
  id: "master",
  name: "Master key",
  scope: "admin",
  allowedModels: [],
  isMaster: true,
  budgetUsd: 0,
  budgetPeriod: "total",
  configDelivery: true,
};

/** Resolve an OIDC JWT into a Relay auth principal using group policies. */
async function authenticateOidc(token: string): Promise<ResolvedAuth | null> {
  if (!getOidcConfig().enabled) return null;
  try {
    const verified = await verifyOidcToken(token);
    const access = resolveOidcAccess(verified.groups, verified.email);
    const subject = verified.subject;
    const localUserId = getEmailMatchedLocalUserId(verified.email);
    return {
      id: `oidc:${subject}`,
      name:
        verified.email ||
        (typeof verified.claims.name === "string"
          ? verified.claims.name
          : subject),
      scope: access.admin ? "admin" : "inference",
      allowedModels: access.allowedModels,
      deniedModels: access.deniedModels,
      isMaster: false,
      budgetUsd: access.budgetUsd,
      budgetPeriod: access.budgetPeriod,
      configDelivery: !!access.admin,
      oidc: {
        sub: subject,
        email: verified.email || undefined,
        groups: verified.groups,
      },
      oidcPolicy: access.policy ?? undefined,
      ...(localUserId ? { localUserId } : {}),
    };
  } catch {
    return null;
  }
}

async function authenticateProviderToken(c: Context): Promise<ResolvedAuth | null> {
  const provider = await resolveProviderBearerUser(c);
  if (!provider) return null;
  const access = resolveOidcAccess(provider.view.groups, provider.view.email);
  // Local accounts get admin only from their local Relay role, and only with
  // an access token. Relying-party OIDC policies still govern model access.
  const isLocalAdmin =
    provider.tokenUse === "access" && provider.view.admin === true;
  return {
    id: `local:${provider.user.id}`,
    name:
      provider.view.display_name ||
      provider.view.username ||
      provider.view.email,
    scope: isLocalAdmin ? "admin" : "inference",
    allowedModels: access.allowedModels,
    deniedModels: access.deniedModels,
    isMaster: false,
    budgetUsd: access.budgetUsd,
    budgetPeriod: access.budgetPeriod,
    configDelivery: isLocalAdmin,
    oidc: {
      sub: provider.user.id,
      email: provider.user.email,
      groups: provider.view.groups,
    },
    oidcPolicy: access.policy ?? undefined,
    localUserId: provider.user.id,
  };
}

/** Resolve a presented credential to master key, client key, or OIDC JWT. */
export async function authenticate(c: Context): Promise<ResolvedAuth | null> {
  const key = presentedKey(c);
  if (!key) return null;
  if (isValidMasterKey(key)) return MASTER_AUTH;
  const relay = resolveApiKey(key);
  if (relay) return relay;
  if (looksLikeJwt(key)) {
    const oidc = await authenticateOidc(key);
    if (oidc) return oidc;
    return authenticateProviderToken(c);
  }
  return null;
}

/** Middleware for `/v1/*` — requires master key, client key, or valid OIDC JWT. */
export const apiKeyAuth: MiddlewareHandler = async (c, next) => {
  // The v1 and openai sub-apps are both mounted under /v1, so their `use("*")`
  // middlewares both match. Skip re-authenticating once a principal is set.
  if (c.get("auth")) {
    await next();
    return;
  }
  const auth = await authenticate(c);
  if (!auth) {
    return c.json(
      {
        type: "error",
        error: {
          type: "authentication_error",
          message: "invalid x-api-key",
        },
      },
      401,
    );
  }
  c.set("auth", auth);
  await next();
};

/** Admin auth: valid session cookie, master key, or an admin-scope principal. */
export async function isAdmin(c: Context): Promise<boolean> {
  const cookie = getCookie(c, SESSION_COOKIE);
  if (cookie) {
    const session = resolveDashboardSession(cookie);
    if (session?.admin) return true;
  }
  const userSession = getCookie(c, USER_SESSION_COOKIE_NAME);
  if (userSession && resolveLocalUserAdminSession(userSession)) return true;
  const auth = await authenticate(c);
  return !!auth && auth.scope === "admin";
}

export const adminAuth: MiddlewareHandler = async (c, next) => {
  if (!(await isAdmin(c))) {
    return c.json({ error: { message: "unauthorized" } }, 401);
  }
  await next();
};
