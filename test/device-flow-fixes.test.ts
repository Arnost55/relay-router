import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";

const { v1 } = await import("../src/routes/v1");
const { admin } = await import("../src/routes/admin");
const { oauth } = await import("../src/routes/oauth");
const deviceFlow = await import("../src/device-flow");
const keys = await import("../src/keys");
const limits = await import("../src/limits");
const store = await import("../src/store");
const { resolveOidcAccess, setOidcPolicies } = await import("../src/policies");
const dbm = await import("../src/oidc-provider-db");
const prov = await import("../src/oidc-provider");

const app = new Hono();
app.route("/v1", v1);
app.route("/admin", admin);
app.route("/", oauth);

const master = { "x-api-key": "test-key" };

function form(path: string, params: Record<string, string>) {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
}

async function startDevice() {
  const res = await form("/oauth/device_authorization", {
    client_id: "device-fixes-test",
    scope: "inference",
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    device_code: string;
    user_code: string;
  };
}

async function pollToken(deviceCode: string) {
  const res = await form("/oauth/token", {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: deviceCode,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    access_token: string;
    refresh_token: string;
  };
}

afterEach(() => {
  setOidcPolicies([]);
  deviceFlow.resetDeviceFlow();
  limits.resetRateLimits();
});

afterAll(() => {
  setOidcPolicies([]);
  deviceFlow.resetDeviceFlow();
  limits.resetRateLimits();
});

describe("device-flow policy propagation and refresh hardening", () => {
  test("OIDC session approval copies deny_models and budget into the issued key", async () => {
    setOidcPolicies([
      {
        name: "restricted",
        groups: ["restricted"],
        allowed_models: ["*"],
        deny_models: ["claude-*"],
        budget_usd: 10,
        budget_period: "daily",
      },
    ]);
    const { token } = store.createDashboardSession({
      principal: "alice@acme.test",
      email: "alice@acme.test",
      groups: ["restricted"],
      admin: true,
      ttlMs: 3_600_000,
    });

    const device = await startDevice();
    const approve = await app.request("/oauth/device/approve", {
      method: "POST",
      headers: {
        cookie: `rc_session=${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ user_code: device.user_code, decision: "approve" }),
    });
    expect(approve.status).toBe(200);

    const tokens = await pollToken(device.device_code);
    const resolved = keys.resolveApiKey(tokens.access_token);
    expect(resolved).not.toBeNull();
    expect(resolved!.deniedModels).toEqual(["claude-*"]);
    expect(resolved!.budgetUsd).toBe(10);
    expect(resolved!.budgetPeriod).toBe("daily");

    const listed = keys
      .listApiKeys()
      .find((key) => key.id === resolved!.id);
    expect(listed?.denied_models).toEqual(["claude-*"]);

    // End-to-end: a denied model is rejected with 403 before any upstream.
    const denied = await app.request("/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-mock",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as any).error.type).toBe("permission_error");

    setOidcPolicies([]);
  });

  test("refresh re-evaluates OIDC policy and refuses when the policy no longer matches", async () => {
    deviceFlow.resetDeviceFlow();
    setOidcPolicies([
      {
        name: "eng",
        groups: ["eng"],
        allowed_models: ["*"],
        deny_models: ["claude-opus-*"],
        budget_usd: 2,
        budget_period: "total",
      },
    ]);

    const device = deviceFlow.startDeviceAuthorization({
      verificationUri: "/device",
    });
    const access = resolveOidcAccess(["eng"], "bob@acme.test");
    deviceFlow.approveDevice(device.user_code, {
      sub: "bob",
      name: "Bob",
      email: "bob@acme.test",
      groups: ["eng"],
      allowedModels: access.allowedModels,
      deniedModels: access.deniedModels,
      budgetUsd: access.budgetUsd,
      budgetPeriod: access.budgetPeriod,
      scope: "inference",
    });
    const tokens = deviceFlow.pollDeviceToken(device.device_code);
    const initial = keys.resolveApiKey(tokens.access_token);
    expect(initial!.deniedModels).toEqual(["claude-opus-*"]);
    expect(initial!.budgetUsd).toBe(2);
    expect(initial!.budgetPeriod).toBe("total");

    // Policy is narrowed: the next refresh must pick up the new grant.
    setOidcPolicies([
      {
        name: "eng-narrow",
        groups: ["eng"],
        allowed_models: ["glm-*"],
        budget_usd: 0.5,
        budget_period: "daily",
      },
    ]);
    const refreshed = deviceFlow.refreshAccessToken(tokens.refresh_token);
    expect(keys.resolveApiKey(tokens.access_token)).toBeNull();
    const narrowed = keys.resolveApiKey(refreshed.access_token);
    expect(narrowed!.allowedModels).toEqual(["glm-*"]);
    expect(narrowed!.deniedModels).toEqual([]);
    expect(narrowed!.budgetUsd).toBe(0.5);
    expect(narrowed!.budgetPeriod).toBe("daily");

    // Group removed from all policies: refresh must fail with invalid_grant.
    setOidcPolicies([
      {
        name: "finance-only",
        groups: ["finance"],
        allowed_models: ["*"],
      },
    ]);
    let error: unknown = null;
    try {
      deviceFlow.refreshAccessToken(refreshed.refresh_token);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(deviceFlow.DeviceFlowError);
    expect((error as InstanceType<typeof deviceFlow.DeviceFlowError>).code).toBe(
      "invalid_grant",
    );
    // The previously issued key is revoked on refusal.
    expect(keys.resolveApiKey(refreshed.access_token)).toBeNull();

    setOidcPolicies([]);
  });

  test("unnamed OIDC policy still refreshes (matched is not policy name)", () => {
    deviceFlow.resetDeviceFlow();
    setOidcPolicies([
      {
        groups: ["unnamed"],
        allowed_models: ["*"],
      },
    ]);
    const device = deviceFlow.startDeviceAuthorization({
      verificationUri: "/device",
    });
    const access = resolveOidcAccess(["unnamed"], "carol@acme.test");
    expect(access.matched).toBe(true);
    expect(access.policy).toBeNull();
    deviceFlow.approveDevice(device.user_code, {
      sub: "carol",
      name: "Carol",
      email: "carol@acme.test",
      groups: ["unnamed"],
      allowedModels: access.allowedModels,
      deniedModels: access.deniedModels,
      budgetUsd: access.budgetUsd,
      budgetPeriod: access.budgetPeriod,
      grantedBy: "oidc",
      scope: "inference",
    });
    const tokens = deviceFlow.pollDeviceToken(device.device_code);
    const refreshed = deviceFlow.refreshAccessToken(tokens.refresh_token);
    expect(keys.resolveApiKey(refreshed.access_token)).not.toBeNull();
  });

  test("refresh family expires after an absolute 30-day lifetime despite rotation", async () => {
    deviceFlow.resetDeviceFlow();
    const device = deviceFlow.startDeviceAuthorization({
      verificationUri: "/device",
    });
    // Master-approved grant (`sub === "admin"`) is not OIDC-derived.
    deviceFlow.approveDevice(device.user_code, {
      sub: "admin",
      name: "Admin device session",
      groups: [],
      allowedModels: [],
      scope: "inference",
    });
    const tokens = deviceFlow.pollDeviceToken(device.device_code);

    const realNow = Date.now;
    try {
      const future = realNow() + 31 * 24 * 60 * 60 * 1000;
      Date.now = () => future;
      let error: unknown = null;
      try {
        deviceFlow.refreshAccessToken(tokens.refresh_token);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(deviceFlow.DeviceFlowError);
      expect((error as InstanceType<typeof deviceFlow.DeviceFlowError>).code).toBe(
        "invalid_grant",
      );
    } finally {
      Date.now = realNow;
    }
  });

  test("master-approved device grants keep unrestricted access across refresh", async () => {
    deviceFlow.resetDeviceFlow();
    const device = await startDevice();
    const approve = await app.request("/oauth/device/approve", {
      method: "POST",
      headers: { ...master, "content-type": "application/json" },
      body: JSON.stringify({ user_code: device.user_code, decision: "approve" }),
    });
    expect(approve.status).toBe(200);
    const tokens = await pollToken(device.device_code);
    const refreshed = deviceFlow.refreshAccessToken(tokens.refresh_token);
    const resolved = keys.resolveApiKey(refreshed.access_token);
    expect(resolved!.allowedModels).toEqual([]);
    expect(resolved!.deniedModels).toEqual([]);
    expect(resolved!.budgetUsd).toBe(0);
  });

  test("replaying a rotated refresh token revokes the entire refresh family", () => {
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
    const first = deviceFlow.pollDeviceToken(device.device_code);
    const firstResolved = keys.resolveApiKey(first.access_token);
    expect(firstResolved).not.toBeNull();

    const second = deviceFlow.refreshAccessToken(first.refresh_token);
    const secondResolved = keys.resolveApiKey(second.access_token);
    expect(secondResolved).not.toBeNull();
    // Ordinary rotation already revoked the old access key.
    expect(keys.resolveApiKey(first.access_token)).toBeNull();

    // Replay of the consumed refresh token is detected as reuse.
    let reuseError: unknown = null;
    try {
      deviceFlow.refreshAccessToken(first.refresh_token);
    } catch (caught) {
      reuseError = caught;
    }
    expect(reuseError).toBeInstanceOf(deviceFlow.DeviceFlowError);
    expect(
      (reuseError as InstanceType<typeof deviceFlow.DeviceFlowError>).code,
    ).toBe("invalid_grant");
    expect((reuseError as Error).message).toContain("reuse");

    // The whole family is revoked: current access key, current refresh token
    // and the rotated key are all invalid.
    expect(keys.resolveApiKey(second.access_token)).toBeNull();
    expect(keys.resolveApiKey(first.access_token)).toBeNull();
    let nextError: unknown = null;
    try {
      deviceFlow.refreshAccessToken(second.refresh_token);
    } catch (caught) {
      nextError = caught;
    }
    expect(nextError).toBeInstanceOf(deviceFlow.DeviceFlowError);
    expect(
      (nextError as InstanceType<typeof deviceFlow.DeviceFlowError>).code,
    ).toBe("invalid_grant");
  });

  test("revokeToken(refreshToken) revokes the linked access key immediately", () => {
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
    expect(keys.resolveApiKey(tokens.access_token)).not.toBeNull();

    expect(deviceFlow.revokeToken(tokens.refresh_token)).toBe(true);
    expect(keys.resolveApiKey(tokens.access_token)).toBeNull();

    let error: unknown = null;
    try {
      deviceFlow.refreshAccessToken(tokens.refresh_token);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(deviceFlow.DeviceFlowError);
    expect((error as InstanceType<typeof deviceFlow.DeviceFlowError>).code).toBe(
      "invalid_grant",
    );
  });

  test("revoking the access token also ends its refresh family", () => {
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
    const refreshed = deviceFlow.refreshAccessToken(tokens.refresh_token);
    expect(keys.resolveApiKey(refreshed.access_token)).not.toBeNull();

    expect(deviceFlow.revokeToken(refreshed.access_token)).toBe(true);
    expect(keys.resolveApiKey(refreshed.access_token)).toBeNull();
    let error: unknown = null;
    try {
      deviceFlow.refreshAccessToken(refreshed.refresh_token);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(deviceFlow.DeviceFlowError);
    expect((error as InstanceType<typeof deviceFlow.DeviceFlowError>).code).toBe(
      "invalid_grant",
    );
  });

  test("pending device authorization and refresh tokens survive a process restart", async () => {
    deviceFlow.resetDeviceFlow();
    const device = await startDevice();

    // Simulate a server restart: a fresh module instance has no in-memory
    // device-flow state and must continue the flow from the database.
    const restarted = await import(
      `../src/device-flow?restart=${Date.now()}`
    );
    restarted.approveDevice(device.user_code, {
      sub: "admin",
      name: "Admin device session",
      groups: [],
      allowedModels: [],
      scope: "inference",
    });
    const tokens = restarted.pollDeviceToken(device.device_code);
    expect(keys.resolveApiKey(tokens.access_token)).not.toBeNull();

    // Refresh after another restart must rotate and revoke the old key.
    const restartedAgain = await import(
      `../src/device-flow?restart=${Date.now()}-2`
    );
    const refreshed = restartedAgain.refreshAccessToken(tokens.refresh_token);
    expect(refreshed.access_token).not.toBe(tokens.access_token);
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);
    expect(keys.resolveApiKey(refreshed.access_token)).not.toBeNull();
    expect(keys.resolveApiKey(tokens.access_token)).toBeNull();

    // Reuse detection still spans restarts: replaying the consumed refresh
    // token must revoke the whole family, including the rotated key.
    let reuseError: unknown = null;
    try {
      restartedAgain.refreshAccessToken(tokens.refresh_token);
    } catch (caught) {
      reuseError = caught;
    }
    expect((reuseError as any)?.code).toBe("invalid_grant");
    expect(String((reuseError as any)?.message)).toContain("reuse");
    expect(keys.resolveApiKey(refreshed.access_token)).toBeNull();
    let revokedError: unknown = null;
    try {
      restartedAgain.refreshAccessToken(refreshed.refresh_token);
    } catch (caught) {
      revokedError = caught;
    }
    expect((revokedError as any)?.code).toBe("invalid_grant");
  });

  test("local-user device grants are revoked when the local account is disabled", async () => {
    const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const user = await prov.createLocalUser({
      email: `device-local-${stamp}@example.com`,
      password: "password123",
      role_id: dbm.ROLE_ADMIN_ID,
      status: "active",
    });
    const session = prov.createLocalUserSession(user.id);
    try {
      const device = await startDevice();
      const approve = await app.request("/oauth/device/approve", {
        method: "POST",
        headers: {
          cookie: `${prov.USER_SESSION_COOKIE_NAME}=${session.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          user_code: device.user_code,
          decision: "approve",
        }),
      });
      expect(approve.status).toBe(200);
      const tokens = await pollToken(device.device_code);
      expect(keys.resolveApiKey(tokens.access_token)).not.toBeNull();

      dbm.updateUserRow(user.id, { status: "disabled" });
      expect(() => deviceFlow.refreshAccessToken(tokens.refresh_token)).toThrow(
        /local account is no longer active/,
      );
      expect(keys.resolveApiKey(tokens.access_token)).toBeNull();
    } finally {
      dbm.deleteUserCascade(user.id);
    }
  });

  test("device authorization endpoint is rate limited per client IP", async () => {
    limits.resetRateLimits();
    try {
      for (let i = 0; i < 30; i++) {
        const res = await form("/oauth/device_authorization", {
          client_id: "rate-limit-test",
        });
        expect(res.status).toBe(200);
      }
      const limited = await form("/oauth/device_authorization", {
        client_id: "rate-limit-test",
      });
      expect(limited.status).toBe(429);
      expect(((await limited.json()) as any).error).toBe("slow_down");
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    } finally {
      limits.resetRateLimits();
    }
  });
});
