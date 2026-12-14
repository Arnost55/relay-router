import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { config } from "./config";
import { resolveApiKey, type ResolvedAuth } from "./keys";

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

/** Session token is derived from the master key; rotating the key rotates sessions. */
export const sessionToken = (() => {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update("relay-session::" + config.masterKey);
  return hasher.digest("hex");
})();

export const SESSION_COOKIE_NAME = SESSION_COOKIE;

export const MASTER_AUTH: ResolvedAuth = {
  id: "master",
  name: "Master key",
  scope: "admin",
  allowedModels: [],
  isMaster: true,
  budgetUsd: 0,
  budgetPeriod: "total",
};

/** Resolve a presented credential to the master key or a stored client key. */
export function authenticate(c: Context): ResolvedAuth | null {
  const key = presentedKey(c);
  if (!key) return null;
  if (isValidMasterKey(key)) return MASTER_AUTH;
  return resolveApiKey(key);
}

/** Middleware for `/v1/*` — requires the master key or a valid client key. */
export const apiKeyAuth: MiddlewareHandler = async (c, next) => {
  const auth = authenticate(c);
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

/** Admin auth: valid session cookie, master key, or an admin-scope client key. */
export function isAdmin(c: Context): boolean {
  const cookie = getCookie(c, SESSION_COOKIE);
  if (cookie && safeEqual(cookie, sessionToken)) return true;
  const auth = authenticate(c);
  return !!auth && auth.scope === "admin";
}

export const adminAuth: MiddlewareHandler = async (c, next) => {
  if (!isAdmin(c)) {
    return c.json({ error: { message: "unauthorized" } }, 401);
  }
  await next();
};
