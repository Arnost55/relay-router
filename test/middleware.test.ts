import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  corsMiddleware,
  isSecureCookieEnabled,
  loginBlocked,
  loginMaxFailures,
  loginWindowMs,
  matchCorsOrigin,
  parseCorsOrigins,
  recordLoginFailure,
  recordLoginSuccess,
  resetLoginThrottle,
  securityHeaders,
} from "../src/middleware";

const ENV_KEYS = [
  "CORS_ORIGINS",
  "LOGIN_MAX_FAILURES",
  "LOGIN_WINDOW_MS",
  "COOKIE_SECURE",
  "TRUST_PROXY",
] as const;

let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  resetLoginThrottle();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetLoginThrottle();
});

function buildApp(): Hono {
  const app = new Hono();
  app.use("*", corsMiddleware);
  app.get("/v1/messages", (c) => c.json({ ok: true }));
  app.get("/health", (c) => c.json({ status: "ok" }));
  return app;
}

describe("login throttle", () => {
  test("blocks after the default failure threshold", () => {
    const ip = "203.0.113.7";
    expect(loginMaxFailures()).toBe(5);
    for (let i = 0; i < 4; i++) recordLoginFailure(ip);
    expect(loginBlocked(ip)).toBe(false);
    recordLoginFailure(ip);
    expect(loginBlocked(ip)).toBe(true);
  });

  test("successful login clears the failure counter", () => {
    const ip = "203.0.113.8";
    for (let i = 0; i < 5; i++) recordLoginFailure(ip);
    expect(loginBlocked(ip)).toBe(true);
    recordLoginSuccess(ip);
    expect(loginBlocked(ip)).toBe(false);
    recordLoginFailure(ip);
    expect(loginBlocked(ip)).toBe(false);
  });

  test("unblocks once the window expires", () => {
    const ip = "203.0.113.9";
    const start = 1_000_000;
    for (let i = 0; i < 5; i++) recordLoginFailure(ip, start + i);
    expect(loginWindowMs()).toBe(300_000);
    expect(loginBlocked(ip, start + 299_999)).toBe(true);
    expect(loginBlocked(ip, start + 300_000)).toBe(false);
  });

  test("failures outside the window start a fresh counter", () => {
    const ip = "203.0.113.10";
    const start = 5_000_000;
    recordLoginFailure(ip, start);
    recordLoginFailure(ip, start);
    expect(loginBlocked(ip, start + 100)).toBe(false);
    recordLoginFailure(ip, start + 300_001);
    expect(loginBlocked(ip, start + 300_002)).toBe(false);
    for (let i = 0; i < 4; i++) recordLoginFailure(ip, start + 300_003);
    expect(loginBlocked(ip, start + 300_004)).toBe(true);
  });

  test("honours LOGIN_MAX_FAILURES and LOGIN_WINDOW_MS", () => {
    process.env.LOGIN_MAX_FAILURES = "2";
    process.env.LOGIN_WINDOW_MS = "60000";
    const ip = "203.0.113.11";
    expect(loginMaxFailures()).toBe(2);
    expect(loginWindowMs()).toBe(60_000);
    recordLoginFailure(ip, 1_000);
    expect(loginBlocked(ip, 1_000)).toBe(false);
    recordLoginFailure(ip, 2_000);
    expect(loginBlocked(ip, 2_000)).toBe(true);
    expect(loginBlocked(ip, 60_999)).toBe(true);
    expect(loginBlocked(ip, 61_000)).toBe(false);
  });

  test("tracks IPs independently", () => {
    recordLoginFailure("198.51.100.1");
    recordLoginFailure("198.51.100.1");
    expect(loginBlocked("198.51.100.2")).toBe(false);
  });
});

describe("cors origin matching", () => {
  test("parses and normalizes comma-separated origins", () => {
    expect(parseCorsOrigins("https://a.example, https://b.example/")).toEqual([
      "https://a.example",
      "https://b.example",
    ]);
    expect(parseCorsOrigins("*")).toEqual(["*"]);
    expect(parseCorsOrigins("")).toEqual([]);
    expect(parseCorsOrigins(undefined)).toEqual([]);
  });

  test("matches wildcard, exact and case-insensitive origins", () => {
    expect(matchCorsOrigin("https://a.example", ["*"])).toBe("*");
    expect(matchCorsOrigin("https://A.Example", ["https://a.example"])).toBe(
      "https://A.Example",
    );
    expect(matchCorsOrigin("https://a.example/", ["https://a.example"])).toBe(
      "https://a.example/",
    );
    expect(matchCorsOrigin("https://evil.example", ["https://a.example"])).toBeNull();
    expect(matchCorsOrigin(undefined, ["https://a.example"])).toBeNull();
    expect(matchCorsOrigin("https://a.example", [])).toBeNull();
  });
});

describe("cors middleware", () => {
  test("does nothing when CORS_ORIGINS is unset", async () => {
    const res = await buildApp().request("/v1/messages", {
      method: "OPTIONS",
      headers: { origin: "https://a.example" },
    });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(res.headers.get("access-control-allow-methods")).toBeNull();
    expect(res.status).toBe(404);
  });

  test("answers preflight on /v1 with 204 and the full allow list", async () => {
    process.env.CORS_ORIGINS = "https://a.example,https://b.example";
    const res = await buildApp().request("/v1/messages", {
      method: "OPTIONS",
      headers: { origin: "https://b.example" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://b.example");
    expect(res.headers.get("access-control-allow-methods")).toBe("GET,POST,OPTIONS");
    expect(res.headers.get("access-control-allow-headers")).toContain("x-api-key");
    expect(res.headers.get("access-control-allow-headers")).toContain("anthropic-beta");
    expect(res.headers.get("access-control-max-age")).toBe("86400");
  });

  test("echoes allowed origin on non-OPTIONS /v1 requests", async () => {
    process.env.CORS_ORIGINS = "https://a.example";
    const res = await buildApp().request("/v1/messages", {
      headers: { origin: "https://a.example" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://a.example");
  });

  test("omits allow-origin for unlisted origins but still allows the request", async () => {
    process.env.CORS_ORIGINS = "https://a.example";
    const res = await buildApp().request("/v1/messages", {
      headers: { origin: "https://evil.example" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("supports a wildcard allowlist", async () => {
    process.env.CORS_ORIGINS = "*";
    const res = await buildApp().request("/v1/messages", {
      method: "OPTIONS",
      headers: { origin: "https://anything.example" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  test("sets allow-origin on non-/v1 paths when the origin is allowed", async () => {
    process.env.CORS_ORIGINS = "https://a.example";
    const allowed = await buildApp().request("/health", {
      headers: { origin: "https://a.example" },
    });
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://a.example");

    const blocked = await buildApp().request("/health", {
      headers: { origin: "https://evil.example" },
    });
    expect(blocked.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("security headers", () => {
  test("sets the hardening headers on every response", async () => {
    const app = new Hono();
    app.use("*", securityHeaders);
    app.get("/health", (c) => c.json({ status: "ok" }));

    const res = await app.request("/health");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("permissions-policy")).toBe(
      "camera=(), microphone=(), geolocation=()",
    );
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("style-src 'self' 'unsafe-inline' https://fonts.googleapis.com");
    expect(csp).toContain("font-src 'self' https://fonts.gstatic.com");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("connect-src 'self'");
  });
});

describe("isSecureCookieEnabled", () => {
  test("is off by default", () => {
    expect(isSecureCookieEnabled()).toBe(false);
  });

  test("is on for COOKIE_SECURE=1 or TRUST_PROXY=1", () => {
    process.env.COOKIE_SECURE = "1";
    expect(isSecureCookieEnabled()).toBe(true);
    delete process.env.COOKIE_SECURE;
    process.env.TRUST_PROXY = "1";
    expect(isSecureCookieEnabled()).toBe(true);
  });
});
