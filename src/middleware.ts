import type { MiddlewareHandler } from "hono";

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
].join("; ");

const CORS_ALLOW_HEADERS =
  "content-type, authorization, x-api-key, anthropic-version, anthropic-beta, x-request-id";

const CORS_ALLOW_METHODS = "GET,POST,OPTIONS";

const CORS_MAX_AGE = "86400";

/* -------------------------------------------------------------------------- */
/* Security headers                                                           */
/* -------------------------------------------------------------------------- */

export const securityHeaders: MiddlewareHandler = async (c, next) => {
  c.header("x-content-type-options", "nosniff");
  c.header("x-frame-options", "DENY");
  c.header("referrer-policy", "no-referrer");
  c.header("permissions-policy", "camera=(), microphone=(), geolocation=()");
  c.header("content-security-policy", CONTENT_SECURITY_POLICY);
  if (isSecureCookieEnabled(c)) {
    c.header("strict-transport-security", "max-age=31536000");
  }
  await next();
};

/* -------------------------------------------------------------------------- */
/* CORS                                                                       */
/* -------------------------------------------------------------------------- */

function normalizeOrigin(value: string): string {
  return value.trim().replace(/\/+$/, "").toLowerCase();
}

/** Parse `CORS_ORIGINS` (comma-separated, `*` allowed) into a normalized list. */
export function parseCorsOrigins(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const origin = normalizeOrigin(part);
    if (origin && !out.includes(origin)) out.push(origin);
  }
  return out;
}

/**
 * Resolve the `Access-Control-Allow-Origin` value for a request origin.
 * Returns `"*"` for a wildcard allowlist, the echoed origin when allowed, else `null`.
 */
let corsOriginsRaw: string | undefined;
let corsOriginsParsed: string[] = [];
let corsOriginsInitialized = false;

/** Cached parse of `CORS_ORIGINS`; re-parses only when the env value changes. */
function currentCorsOrigins(): string[] {
  const raw = process.env.CORS_ORIGINS;
  if (!corsOriginsInitialized || raw !== corsOriginsRaw) {
    corsOriginsInitialized = true;
    corsOriginsRaw = raw;
    corsOriginsParsed = parseCorsOrigins(raw);
  }
  return corsOriginsParsed;
}

export function matchCorsOrigin(
  origin: string | undefined | null,
  allowed: readonly string[],
): string | null {
  if (!allowed.length) return null;
  if (allowed.includes("*")) return "*";
  if (!origin) return null;
  const normalized = normalizeOrigin(origin);
  if (!normalized) return null;
  return allowed.includes(normalized) ? origin!.trim() : null;
}

export const corsMiddleware: MiddlewareHandler = async (c, next) => {
  const allowed = currentCorsOrigins();
  if (allowed.length === 0) {
    await next();
    return;
  }

  const allowOrigin = matchCorsOrigin(c.req.header("origin"), allowed);
  const path = c.req.path;
  const isV1 = path === "/v1" || path.startsWith("/v1/");

  if (isV1) {
    if (allowOrigin) {
      c.header("access-control-allow-origin", allowOrigin);
      c.header("vary", "origin");
    }
    c.header("access-control-allow-methods", CORS_ALLOW_METHODS);
    c.header("access-control-allow-headers", CORS_ALLOW_HEADERS);
    c.header("access-control-max-age", CORS_MAX_AGE);
    if (c.req.method === "OPTIONS") {
      return c.body(null, 204);
    }
  } else if (allowOrigin) {
    c.header("access-control-allow-origin", allowOrigin);
    c.header("vary", "origin");
  }

  await next();
};

/* -------------------------------------------------------------------------- */
/* Login throttling (in-memory, per client IP)                                 */
/* -------------------------------------------------------------------------- */

interface LoginThrottleEntry {
  failures: number;
  firstAt: number;
  lastAt: number;
}

const LOGIN_THROTTLE_MAX_ENTRIES = 5000;

const loginFailures = new Map<string, LoginThrottleEntry>();

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

export function loginMaxFailures(): number {
  return Math.max(1, envInt("LOGIN_MAX_FAILURES", 5));
}

export function loginWindowMs(): number {
  return Math.max(1, envInt("LOGIN_WINDOW_MS", 5 * 60_000));
}

function pruneLoginThrottle(now: number): void {
  const windowMs = loginWindowMs();
  for (const [ip, entry] of loginFailures) {
    if (now - entry.firstAt >= windowMs) loginFailures.delete(ip);
  }
  if (loginFailures.size < LOGIN_THROTTLE_MAX_ENTRIES) return;
  const excess = loginFailures.size - LOGIN_THROTTLE_MAX_ENTRIES + 1;
  let removed = 0;
  for (const ip of loginFailures.keys()) {
    if (removed >= excess) break;
    loginFailures.delete(ip);
    removed++;
  }
}

/** True while this IP has at least `LOGIN_MAX_FAILURES` failures inside the window. */
export function loginBlocked(ip: string, now: number = Date.now()): boolean {
  const entry = loginFailures.get(ip);
  if (!entry) return false;
  if (now - entry.firstAt >= loginWindowMs()) {
    loginFailures.delete(ip);
    return false;
  }
  return entry.failures >= loginMaxFailures();
}

export function recordLoginFailure(ip: string, now: number = Date.now()): void {
  const windowMs = loginWindowMs();
  const entry = loginFailures.get(ip);

  if (!entry || now - entry.firstAt >= windowMs) {
    if (!entry) pruneLoginThrottle(now);
    loginFailures.set(ip, { failures: 1, firstAt: now, lastAt: now });
    return;
  }

  entry.failures += 1;
  entry.lastAt = now;
  loginFailures.set(ip, entry);
}

export function recordLoginSuccess(ip: string): void {
  loginFailures.delete(ip);
}

export function resetLoginThrottle(): void {
  loginFailures.clear();
}

/* -------------------------------------------------------------------------- */
/* Cookie transport                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Resolve the peer address used for login throttling and audit rows.
 * Direct connections use Bun's socket peer address; behind a trusted proxy we
 * take the RIGHTMOST `x-forwarded-for` entry (the hop appended by our proxy),
 * never the client-controlled leftmost value.
 */
export function clientIp(c: any): string {
  if ((process.env.TRUST_PROXY || "").trim() === "1") {
    const xff = c.req.header("x-forwarded-for");
    if (xff) {
      const parts = String(xff)
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      if (parts.length) return parts[parts.length - 1]!;
    }
    return c.req.header("x-real-ip")?.trim() || "unknown";
  }
  try {
    const ip = c.env?.server?.requestIP?.(c.req.raw);
    if (ip && typeof ip.address === "string" && ip.address) return ip.address;
  } catch {
    /* ignore */
  }
  return "unknown";
}

/** Secure session cookies: explicit `COOKIE_SECURE`, else HTTPS/proxy TLS. */
export function isSecureCookieEnabled(c?: any): boolean {
  const explicit = (process.env.COOKIE_SECURE || "").trim();
  if (explicit === "1") return true;
  if (explicit === "0") return false;
  if (c) {
    if ((process.env.TRUST_PROXY || "").trim() === "1") {
      const forwarded = (c.req.header("x-forwarded-proto") || "")
        .split(",")
        .map((part: string) => part.trim())
        .filter(Boolean);
      const proto = forwarded[forwarded.length - 1];
      // A trusted TLS-terminating proxy may omit X-Forwarded-Proto; fail safe.
      if (!proto) return true;
      return proto.toLowerCase() === "https";
    }
    try {
      return new URL(c.req.url).protocol === "https:";
    } catch {
      /* ignore */
    }
  }
  return process.env.TRUST_PROXY === "1";
}
