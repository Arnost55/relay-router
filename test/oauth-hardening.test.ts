import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";

const { oauth } = await import("../src/routes/oauth");
const deviceFlow = await import("../src/device-flow");
const limits = await import("../src/limits");
const store = await import("../src/store");

const app = new Hono();
app.route("/", oauth);

const TEST_IP = "203.0.113.77";

function form(path: string, params: Record<string, string>, ip = TEST_IP) {
  return app.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-forwarded-for": ip,
    },
    body: new URLSearchParams(params).toString(),
  });
}

function failureAuditCount(): number {
  return store.queryAudit({
    event: "oauth.token",
    outcome: "failure",
    limit: 1000,
  }).length;
}

const originalTrustProxy = process.env.TRUST_PROXY;

afterEach(() => {
  process.env.TRUST_PROXY = originalTrustProxy;
  limits.resetRateLimits();
  deviceFlow.resetDeviceFlow();
});

afterAll(() => {
  process.env.TRUST_PROXY = originalTrustProxy;
  limits.resetRateLimits();
  deviceFlow.resetDeviceFlow();
});

describe("OAuth token endpoint hardening", () => {
  test("token endpoint rate limits per IP with 429 and Retry-After", async () => {
    process.env.TRUST_PROXY = "1";
    limits.resetRateLimits();

    // 120 requests within the window are allowed through to normal token
    // validation (400 invalid_grant for the bogus device_code).
    for (let i = 0; i < 120; i++) {
      const res = await form("/oauth/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: `bogus-${i}`,
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error).toBe("invalid_grant");
    }

    const limited = await form("/oauth/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "bogus-over-limit",
    });
    expect(limited.status).toBe(429);
    const body = (await limited.json()) as any;
    expect(body.error).toBe("slow_down");
    expect(body.error_description).toBe("too many token requests");
    expect(Number(body.retry_after)).toBeGreaterThan(0);
    const retryAfter = Number(limited.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);

    // A different client IP is unaffected.
    const otherIp = await form(
      "/oauth/token",
      {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: "bogus-other-ip",
      },
      "203.0.113.78",
    );
    expect(otherIp.status).toBe(400);
  });

  test("failed token attempts do not amplify audit writes", async () => {
    process.env.TRUST_PROXY = "1";
    limits.resetRateLimits();
    const before = failureAuditCount();

    for (let i = 0; i < 25; i++) {
      const res = await form("/oauth/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: `missing-${i}`,
      });
      expect(res.status).toBe(400);
      await res.text();
    }
    for (let i = 0; i < 25; i++) {
      const res = await form("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: `missing-refresh-${i}`,
      });
      expect(res.status).toBe(400);
      await res.text();
    }

    const after = failureAuditCount();
    // 50 failed attempts, but at most one failure audit row for this IP in
    // the minute window.
    expect(after - before).toBeLessThanOrEqual(1);
  });

  test("successful token issuance is still audited", async () => {
    process.env.TRUST_PROXY = "1";
    limits.resetRateLimits();
    deviceFlow.resetDeviceFlow();

    const device = deviceFlow.startDeviceAuthorization({
      verificationUri: "/device",
    });
    deviceFlow.approveDevice(device.user_code, {
      sub: "admin",
      name: "Admin device session",
      groups: [],
      allowedModels: [],
      scope: "inference",
    });
    const tokens = deviceFlow.pollDeviceToken(device.device_code);

    const before = failureAuditCount();
    const res = await form("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
    });
    expect(res.status).toBe(200);
    const refreshed = (await res.json()) as any;
    expect(refreshed.access_token).toBeTruthy();
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);

    const events = store.queryAudit({
      event: "oauth.token",
      outcome: "success",
      limit: 20,
    });
    expect(
      events.some(
        (event) =>
          event.outcome === "success" &&
          event.detail === "refresh_token" &&
          event.ip === TEST_IP,
      ),
    ).toBe(true);
    expect(failureAuditCount()).toBe(before);
  });
});
