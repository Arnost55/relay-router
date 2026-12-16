import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

const { v1 } = await import("../src/routes/v1");
const { admin } = await import("../src/routes/admin");
const { oauth } = await import("../src/routes/oauth");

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
    client_id: "claude-desktop",
    scope: "inference",
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
  };
}

describe("OAuth device flow", () => {
  test("advertises RFC 8414 metadata", async () => {
    const res = await app.request("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.device_authorization_endpoint).toEndWith(
      "/oauth/device_authorization",
    );
    expect(body.token_endpoint).toEndWith("/oauth/token");
    expect(body.grant_types_supported).toContain(
      "urn:ietf:params:oauth:grant-type:device_code",
    );
    expect(body.token_endpoint_auth_methods_supported).toEqual(["none"]);
  });

  test("device authorization returns pending, then tokens after approval", async () => {
    const device = await startDevice();
    expect(device.user_code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(device.verification_uri).toEndWith("/device");
    expect(device.verification_uri_complete).toContain("user_code=");
    expect(device.expires_in).toBeGreaterThan(0);

    const pending = await form("/oauth/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: device.device_code,
    });
    expect(pending.status).toBe(400);
    expect(((await pending.json()) as any).error).toBe("authorization_pending");

    const approve = await app.request("/oauth/device/approve", {
      method: "POST",
      headers: { ...master, "content-type": "application/json" },
      body: JSON.stringify({ user_code: device.user_code, decision: "approve" }),
    });
    expect(approve.status).toBe(200);

    const tokenRes = await form("/oauth/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: device.device_code,
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as any;
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.access_token).toStartWith("sk-relay-");
    expect(tokens.refresh_token).toBeTruthy();
    expect(tokens.expires_in).toBe(3600);

    const models = await app.request("/v1/models", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(models.status).toBe(200);

    const refreshed = await form("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
    });
    expect(refreshed.status).toBe(200);
    const rotated = (await refreshed.json()) as any;
    expect(rotated.access_token).not.toBe(tokens.access_token);
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);

    const oldToken = await app.request("/v1/models", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(oldToken.status).toBe(401);

    const newToken = await app.request("/v1/models", {
      headers: { authorization: `Bearer ${rotated.access_token}` },
    });
    expect(newToken.status).toBe(200);

    const revoke = await form("/oauth/revoke", {
      token: rotated.access_token,
    });
    expect(revoke.status).toBe(200);
    const revoked = await app.request("/v1/models", {
      headers: { authorization: `Bearer ${rotated.access_token}` },
    });
    expect(revoked.status).toBe(401);
    const refreshAfterRevoke = await form("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: rotated.refresh_token,
    });
    expect(refreshAfterRevoke.status).toBe(400);
  });

  test("rapid pending polls return slow_down (RFC 8628)", async () => {
    const device = await startDevice();
    const first = await form("/oauth/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: device.device_code,
    });
    expect(first.status).toBe(400);
    expect(((await first.json()) as any).error).toBe("authorization_pending");

    const second = await form("/oauth/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: device.device_code,
    });
    expect(second.status).toBe(400);
    expect(((await second.json()) as any).error).toBe("slow_down");

    await app.request("/oauth/device/approve", {
      method: "POST",
      headers: { ...master, "content-type": "application/json" },
      body: JSON.stringify({ user_code: device.user_code, decision: "approve" }),
    });
    const approved = await form("/oauth/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: device.device_code,
    });
    expect(approved.status).toBe(200);
  });

  test("denied device requests return access_denied", async () => {
    const device = await startDevice();
    const deny = await app.request("/oauth/device/approve", {
      method: "POST",
      headers: { ...master, "content-type": "application/json" },
      body: JSON.stringify({ user_code: device.user_code, decision: "deny" }),
    });
    expect(deny.status).toBe(200);

    const tokenRes = await form("/oauth/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: device.device_code,
    });
    expect(tokenRes.status).toBe(400);
    expect(((await tokenRes.json()) as any).error).toBe("access_denied");
  });

  test("rejects unknown codes and unsupported grants", async () => {
    const unknown = await form("/oauth/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "not-a-real-code",
    });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as any).error).toBe("invalid_grant");

    const badUserCode = await app.request("/oauth/device/approve", {
      method: "POST",
      headers: { ...master, "content-type": "application/json" },
      body: JSON.stringify({ user_code: "ZZZZ-ZZZZ", decision: "approve" }),
    });
    expect(badUserCode.status).toBe(400);

    const unsupported = await form("/oauth/token", {
      grant_type: "client_credentials",
    });
    expect(unsupported.status).toBe(400);
    expect(((await unsupported.json()) as any).error).toBe(
      "unsupported_grant_type",
    );
  });

  test("admin can revoke all device sessions", async () => {
    const device = await startDevice();
    await app.request("/oauth/device/approve", {
      method: "POST",
      headers: { ...master, "content-type": "application/json" },
      body: JSON.stringify({ user_code: device.user_code, decision: "approve" }),
    });
    const tokenRes = await form("/oauth/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: device.device_code,
    });
    const tokens = (await tokenRes.json()) as any;

    const revokeAll = await app.request("/admin/oauth/revoke-all", {
      method: "POST",
      headers: master,
    });
    expect(revokeAll.status).toBe(200);
    expect(((await revokeAll.json()) as any).revoked).toBeGreaterThanOrEqual(1);

    const after = await app.request("/v1/models", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(after.status).toBe(401);
    const refresh = await form("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
    });
    expect(refresh.status).toBe(400);
  });

  test("device flow writes audit events", async () => {
    const device = await startDevice();
    await app.request("/oauth/device/approve", {
      method: "POST",
      headers: { ...master, "content-type": "application/json" },
      body: JSON.stringify({ user_code: device.user_code, decision: "approve" }),
    });
    const tokenRes = await form("/oauth/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: device.device_code,
    });
    const tokens = (await tokenRes.json()) as any;
    await form("/oauth/revoke", { token: tokens.access_token });

    const audit = async (event: string) =>
      ((await (
        await app.request(`/admin/audit?event=${event}&limit=20`, {
          headers: master,
        })
      ).json()) as any).events;

    const approve = await audit("oauth.device.approve");
    expect(
      approve.some(
        (event: any) =>
          event.outcome === "success" && event.detail === device.user_code,
      ),
    ).toBe(true);
    const token = await audit("oauth.token");
    expect(
      token.some(
        (event: any) =>
          event.outcome === "success" && event.detail === "device_code",
      ),
    ).toBe(true);
    const revoke = await audit("oauth.revoke");
    expect(revoke.some((event: any) => event.outcome === "success")).toBe(true);
  });

  test("master-key dashboard login is disabled and the device page uses /login", async () => {
    const login = await app.request("/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "test-key" }),
    });
    expect(login.status).toBe(410);
    expect((await login.json() as any).error.message).toContain("/login");

    const page = await app.request("/device?user_code=ABCD-EFGH");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("/login?return_to=");
    expect(html).toContain("master key is API-only");
    expect(html).not.toContain('id="key"');
  });

  test("device approval rejects cross-site form content types", async () => {
    const device = await startDevice();
    const res = await app.request("/oauth/device/approve", {
      method: "POST",
      headers: {
        ...master,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `user_code=${encodeURIComponent(device.user_code)}&decision=approve`,
    });
    expect(res.status).toBe(415);
  });

  test("device page requires admin sign-in", async () => {
    const anon = await app.request("/device?user_code=ABCD-EFGH");
    expect(anon.status).toBe(200);
    const anonHtml = await anon.text();
    expect(anonHtml).toContain("Sign in to Relay");

    const authed = await app.request("/device?user_code=ABCD-EFGH", {
      headers: master,
    });
    expect(authed.status).toBe(200);
    const authedHtml = await authed.text();
    expect(authedHtml).toContain("Authorize device");
    expect(authedHtml).toContain("ABCD-EFGH");
    expect(authedHtml).toContain("tryCloseTab");
    expect(authedHtml).toContain("window.close()");
    expect(authedHtml).toContain("close-tab");
    for (const match of authedHtml.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) {
      expect(() => new Function(match[1]!)).not.toThrow();
    }
  });
});
