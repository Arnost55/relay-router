import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { adminAuth, authenticate, isAdmin, SESSION_COOKIE_NAME } from "../auth";
import {
  approveDevice,
  denyDevice,
  DeviceFlowError,
  getDeviceInfoByUserCode,
  pollDeviceToken,
  refreshAccessToken,
  revokeToken,
  startDeviceAuthorization,
  type DeviceGrant,
} from "../device-flow";
import { getOidcConfig } from "../oidc";
import { publicOrigin } from "../oidc-login";
import { resolveOidcAccess } from "../policies";
import { insertAudit, resolveDashboardSession } from "../store";
import { clientIp } from "../middleware";
import { takeToken } from "../limits";

type Dict = Record<string, unknown>;

export const oauth = new Hono();

/** Unauthenticated device-authorization requests allowed per IP per minute. */
const DEVICE_AUTHORIZATION_LIMIT = 30;

async function readParams(c: any): Promise<Record<string, string>> {
  const contentType = c.req.header("content-type") || "";
  try {
    if (contentType.includes("application/json")) {
      const body = (await c.req.json()) as Dict;
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(body || {})) {
        if (typeof value === "string") out[key] = value;
      }
      return out;
    }
    const text = await c.req.text();
    const form = new URLSearchParams(text);
    const out: Record<string, string> = {};
    form.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  } catch {
    return {};
  }
}

function oauthError(
  c: any,
  status: number,
  error: string,
  description?: string,
): Response {
  return c.json(
    description ? { error, error_description: description } : { error },
    status,
  );
}

/* -------------------------------------------------------------------------- */
/* Discovery (RFC 8414)                                                       */
/* -------------------------------------------------------------------------- */

oauth.get("/.well-known/oauth-authorization-server", (c) => {
  const origin = publicOrigin(c);
  return c.json({
    issuer: origin,
    authorization_endpoint: `${origin}/device`,
    device_authorization_endpoint: `${origin}/oauth/device_authorization`,
    token_endpoint: `${origin}/oauth/token`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    grant_types_supported: [
      "urn:ietf:params:oauth:grant-type:device_code",
      "refresh_token",
    ],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
  });
});

/* -------------------------------------------------------------------------- */
/* Device authorization (RFC 8628)                                            */
/* -------------------------------------------------------------------------- */

oauth.post("/oauth/device_authorization", async (c) => {
  const ip = clientIp(c);
  const rate = takeToken(
    `oauth:device_authorization:${ip}`,
    DEVICE_AUTHORIZATION_LIMIT,
  );
  if (!rate.ok) {
    insertAudit({
      event: "oauth.device.authorize",
      outcome: "failure",
      detail: "rate limited",
      ip,
    });
    c.header("cache-control", "no-store");
    c.header("retry-after", String(rate.retryAfter ?? 60));
    return c.json({ error: "slow_down" }, 429);
  }
  const params = await readParams(c);
  const origin = publicOrigin(c);
  const result = startDeviceAuthorization({
    clientId: params.client_id,
    scope: params.scope,
    verificationUri: `${origin}/device`,
  });
  insertAudit({
    event: "oauth.device.authorize",
    outcome: "success",
    detail: params.client_id || "anonymous",
    ip,
  });
  c.header("cache-control", "no-store");
  return c.json(result);
});

oauth.post("/oauth/token", async (c) => {
  const params = await readParams(c);
  const grantType = params.grant_type || "";
  c.header("cache-control", "no-store");
  try {
    if (grantType === "urn:ietf:params:oauth:grant-type:device_code") {
      if (!params.device_code) {
        return oauthError(c, 400, "invalid_request", "device_code is required");
      }
      const tokens = pollDeviceToken(params.device_code);
      insertAudit({
        event: "oauth.token",
        outcome: "success",
        detail: "device_code",
        ip: clientIp(c),
      });
      return c.json(tokens);
    }
    if (grantType === "refresh_token") {
      if (!params.refresh_token) {
        return oauthError(c, 400, "invalid_request", "refresh_token is required");
      }
      const tokens = refreshAccessToken(params.refresh_token);
      insertAudit({
        event: "oauth.token",
        outcome: "success",
        detail: "refresh_token",
        ip: clientIp(c),
      });
      return c.json(tokens);
    }
    return oauthError(
      c,
      400,
      "unsupported_grant_type",
      `unsupported grant_type: ${grantType || "(missing)"}`,
    );
  } catch (error) {
    if (error instanceof DeviceFlowError) {
      if (error.code !== "authorization_pending" && error.code !== "slow_down") {
        insertAudit({
          event: "oauth.token",
          outcome: "failure",
          detail: error.code,
          ip: clientIp(c),
        });
      }
      return oauthError(c, 400, error.code, error.message);
    }
    throw error;
  }
});

oauth.post("/oauth/revoke", async (c) => {
  const params = await readParams(c);
  if (params.token) {
    try {
      revokeToken(params.token);
      insertAudit({
        event: "oauth.revoke",
        outcome: "success",
        detail: "token",
        ip: clientIp(c),
      });
    } catch {
      /* RFC 7009: always return 200 */
    }
  }
  return c.json({ ok: true });
});

/* -------------------------------------------------------------------------- */
/* Device approval                                                             */
/* -------------------------------------------------------------------------- */

oauth.post("/oauth/device/approve", adminAuth, async (c) => {
  if (!(c.req.header("content-type") || "").includes("application/json")) {
    return oauthError(
      c,
      415,
      "invalid_request",
      "content-type must be application/json",
    );
  }
  const params = await readParams(c);
  const userCode = params.user_code || "";
  const decision = (params.decision || "approve").toLowerCase();
  if (!userCode) {
    return oauthError(c, 400, "invalid_request", "user_code is required");
  }
  try {
    if (decision === "deny" || decision === "denied") {
      denyDevice(userCode);
      insertAudit({
        event: "oauth.device.approve",
        outcome: "denied",
        detail: userCode,
        ip: clientIp(c),
      });
      return c.json({ ok: true, status: "denied" });
    }
    const auth = await authenticate(c);
    let grant: DeviceGrant;
    if (auth?.oidc) {
      grant = {
        sub: auth.oidc.sub,
        name: auth.name,
        email: auth.oidc.email,
        groups: auth.oidc.groups,
        allowedModels: auth.allowedModels,
        deniedModels: auth.deniedModels ?? [],
        budgetUsd: auth.budgetUsd,
        budgetPeriod: auth.budgetPeriod,
        grantedBy: "oidc",
        scope: "inference",
      };
    } else {
      const cookie = getCookie(c, SESSION_COOKIE_NAME);
      const session = cookie ? resolveDashboardSession(cookie) : null;
      if (session && session.principal !== "master") {
        const access = resolveOidcAccess(session.groups, session.email ?? undefined);
        grant = {
          sub: session.principal,
          name: session.email || session.principal,
          email: session.email ?? undefined,
          groups: session.groups,
          allowedModels: access.allowedModels,
          deniedModels: access.deniedModels,
          budgetUsd: access.budgetUsd,
          budgetPeriod: access.budgetPeriod,
          grantedBy: "oidc",
          scope: "inference",
        };
      } else {
        grant = {
          sub: "admin",
          name: "Admin device session",
          groups: [],
          allowedModels: [],
          deniedModels: [],
          budgetUsd: 0,
          grantedBy: "master",
          scope: "inference",
        };
      }
    }
    approveDevice(userCode, grant);
    insertAudit({
      event: "oauth.device.approve",
      outcome: "success",
      principal: grant.sub,
      email: grant.email,
      groups: grant.groups,
      detail: userCode,
      ip: clientIp(c),
    });
    return c.json({ ok: true, status: "approved" });
  } catch (error) {
    if (error instanceof DeviceFlowError) {
      insertAudit({
        event: "oauth.device.approve",
        outcome: "failure",
        detail: error.code,
        ip: clientIp(c),
      });
      return oauthError(c, 400, error.code, error.message);
    }
    throw error;
  }
});

/* -------------------------------------------------------------------------- */
/* Verification page                                                           */
/* -------------------------------------------------------------------------- */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function page(body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Relay · Device sign-in</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500&family=Space+Grotesk:wght@500;600&display=swap" rel="stylesheet" />
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0b0d; color: #e8e8ea; font-family: Geist, system-ui, sans-serif; }
    .card { width: min(420px, calc(100vw - 32px)); padding: 28px; border: 1px solid #26262c; border-radius: 14px; background: #121215; }
    .mark { width: 34px; height: 34px; border-radius: 9px; background: #e8e8ea; color: #0b0b0d; display: grid; place-items: center; font-family: "Space Grotesk", sans-serif; font-weight: 600; margin-bottom: 16px; }
    h1 { font-family: "Space Grotesk", sans-serif; font-size: 22px; margin: 0 0 6px; }
    p { color: #9a9aa3; font-size: 13px; line-height: 1.5; margin: 0 0 18px; }
    label { display: block; font-size: 12px; color: #9a9aa3; margin-bottom: 6px; }
    input { width: 100%; padding: 10px 12px; border-radius: 9px; border: 1px solid #2c2c34; background: #0e0e11; color: #e8e8ea; font: inherit; letter-spacing: 0.08em; }
    .row { display: flex; gap: 8px; margin-top: 14px; }
    button, a.btn { flex: 1; padding: 10px 12px; border-radius: 9px; border: 1px solid #2c2c34; background: #1a1a1f; color: #e8e8ea; font: inherit; cursor: pointer; text-align: center; text-decoration: none; }
    button.primary { background: #e8e8ea; color: #0b0b0d; border-color: #e8e8ea; font-weight: 500; }
    a.link { color: #e8e8ea; font-size: 13px; display: inline-block; margin-top: 14px; }
    #status { font-size: 13px; color: #9a9aa3; margin-top: 14px; min-height: 18px; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  </style>
</head>
<body>
  <div class="card">
    <div class="mark">R</div>
    ${body}
  </div>
</body>
</html>`;
}

function unauthorizedPage(oidcLoginEnabled: boolean): string {
  return page(`
    <h1>Sign in to Relay</h1>
    <p>Authorize the device request with your master key or enterprise SSO.</p>
    <form id="login-form">
      <label for="key">Master key</label>
      <input id="key" type="password" placeholder="sk-router-…" autocomplete="current-password" />
      <div class="row"><button class="primary" type="submit">Sign in</button></div>
    </form>
    ${
      oidcLoginEnabled
        ? '<a class="link" href="/admin/oidc/login?next=%2Fdevice">Sign in with SSO</a>'
        : ""
    }
    <div id="status"></div>
    <script>
      document.getElementById('login-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        const key = document.getElementById('key').value.trim();
        const status = document.getElementById('status');
        status.textContent = 'Signing in…';
        try {
          const res = await fetch('/admin/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key }),
          });
          if (!res.ok) {
            const data = await res.json().catch(() => null);
            status.textContent = (data && data.error && data.error.message) || 'Sign-in failed';
            return;
          }
          location.reload();
        } catch {
          status.textContent = 'Sign-in failed';
        }
      });
    </script>
  `);
}

function approvePage(
  userCode: string,
  info?: { clientId: string; scope: string; status: string } | null,
): string {
  const escaped = escapeHtml(userCode);
  const details = info
    ? `<p class="mono" style="font-size:12px">Client: ${escapeHtml(info.clientId || "unknown")} · Scope: ${escapeHtml(info.scope || "default")} · Status: ${escapeHtml(info.status)}</p>`
    : "";
  return page(`
    <h1>Authorize device</h1>
    <p>Confirm the code shown in your device or terminal. Only approve if it matches. Approving issues a scoped Relay token that expires in 1 hour.</p>
    ${details}
    <label for="code">Device code</label>
    <input id="code" value="${escaped}" placeholder="ABCD-EFGH" autocomplete="off" />
    <div class="row">
      <button class="primary" id="approve">Approve</button>
      <button id="deny">Deny</button>
    </div>
    <div id="status"></div>
    <a class="link" href="/">Open dashboard</a>
    <script>
      const code = document.getElementById('code');
      const status = document.getElementById('status');
      async function decide(decision) {
        status.textContent = decision === 'approve' ? 'Approving…' : 'Denying…';
        try {
          const res = await fetch('/oauth/device/approve', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ user_code: code.value.trim(), decision }),
          });
          const data = await res.json().catch(() => null);
          status.textContent = res.ok
            ? (decision === 'approve' ? 'Approved. You can close this window.' : 'Denied.')
            : ((data && data.error_description) || (data && data.error) || 'Request failed');
        } catch {
          status.textContent = 'Request failed';
        }
      }
      document.getElementById('approve').addEventListener('click', () => decide('approve'));
      document.getElementById('deny').addEventListener('click', () => decide('deny'));
    </script>
  `);
}

oauth.get("/device", async (c) => {
  const admin = await isAdmin(c);
  const userCode = c.req.query("user_code") || "";
  if (!admin) {
    const oidc = getOidcConfig();
    return c.html(unauthorizedPage(oidc.enabled && !!oidc.clientId));
  }
  const info = userCode ? getDeviceInfoByUserCode(userCode) : null;
  return c.html(approvePage(userCode, info));
});

oauth.get("/oauth/device/info", async (c) => {
  if (!(await isAdmin(c))) return c.json({ error: { message: "unauthorized" } }, 401);
  const userCode = c.req.query("user_code") || "";
  return c.json({ device: userCode ? getDeviceInfoByUserCode(userCode) : null });
});
