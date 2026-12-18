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
import {
  bodyLimitMiddleware,
  MAX_OAUTH_BODY_BYTES,
  readRequestTextLimited,
} from "../body-limit";
import { takeToken } from "../limits";
import {
  exchangeProviderAuthorizationCode,
  getContextLocalSession,
  getProviderIssuer,
  hasProviderRefreshToken,
  ProviderTokenError,
  refreshProviderToken,
  revokeProviderToken,
} from "../oidc-provider";

type Dict = Record<string, unknown>;

export const oauth = new Hono();

oauth.use("*", bodyLimitMiddleware(MAX_OAUTH_BODY_BYTES));

/** Unauthenticated device-authorization requests allowed per IP per minute. */
const DEVICE_AUTHORIZATION_LIMIT = 30;

/**
 * Token endpoint requests allowed per IP per minute. Device polling is 12/min
 * at the RFC 8628 interval of 5s, so 120/min leaves ample headroom for
 * legitimate clients while bounding unauthenticated brute-force traffic.
 */
const TOKEN_LIMIT_PER_MINUTE = 120;

async function readParams(c: any): Promise<Record<string, string>> {
  const contentType = c.req.header("content-type") || "";
  try {
    const text = await readRequestTextLimited(c, MAX_OAUTH_BODY_BYTES);
    if (contentType.includes("application/json")) {
      const body = (text.trim() ? JSON.parse(text) : {}) as Dict;
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(body || {})) {
        if (typeof value === "string") out[key] = value;
      }
      return out;
    }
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

/**
 * Failed token attempts from unauthenticated clients are attacker-controlled,
 * so write at most one failure audit row per IP per minute. Successful
 * issuance and revocation are always audited.
 */
function auditTokenFailure(ip: string, detail: string): void {
  const slot = takeToken(`oauth:token:audit-failure:${ip}`, 1);
  if (!slot.ok) return;
  insertAudit({
    event: "oauth.token",
    outcome: "failure",
    detail,
    ip,
  });
}

oauth.post("/oauth/token", async (c) => {
  const ip = clientIp(c);
  c.header("cache-control", "no-store");
  // Rate limit before parsing the body or touching any flow state.
  const rate = takeToken(`oauth:token:${ip}`, TOKEN_LIMIT_PER_MINUTE);
  if (!rate.ok) {
    const retryAfter = rate.retryAfter ?? 60;
    auditTokenFailure(ip, "rate_limited");
    c.header("retry-after", String(retryAfter));
    return c.json(
      {
        error: "slow_down",
        error_description: "too many token requests",
        retry_after: retryAfter,
      },
      429,
    );
  }
  const params = await readParams(c);
  const grantType = params.grant_type || "";
  const authorizationHeader = c.req.header("authorization");
  try {
    if (grantType === "authorization_code") {
      const tokens = await exchangeProviderAuthorizationCode(
        params,
        authorizationHeader,
        getProviderIssuer(c),
      );
      insertAudit({
        event: "oidc.token",
        outcome: "success",
        detail: "authorization_code",
        ip,
      });
      return c.json(tokens);
    }
    if (grantType === "urn:ietf:params:oauth:grant-type:device_code") {
      if (!params.device_code) {
        return oauthError(c, 400, "invalid_request", "device_code is required");
      }
      const tokens = pollDeviceToken(params.device_code);
      insertAudit({
        event: "oauth.token",
        outcome: "success",
        detail: "device_code",
        ip,
      });
      return c.json(tokens);
    }
    if (grantType === "refresh_token") {
      if (!params.refresh_token) {
        return oauthError(c, 400, "invalid_request", "refresh_token is required");
      }
      if (hasProviderRefreshToken(params.refresh_token)) {
        const tokens = await refreshProviderToken(
          params,
          authorizationHeader,
          getProviderIssuer(c),
        );
        insertAudit({
          event: "oidc.token",
          outcome: "success",
          detail: "refresh_token",
          ip,
        });
        return c.json(tokens);
      }
      const tokens = refreshAccessToken(params.refresh_token);
      insertAudit({
        event: "oauth.token",
        outcome: "success",
        detail: "refresh_token",
        ip,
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
    if (error instanceof ProviderTokenError) {
      if (error.code !== "invalid_grant") {
        auditTokenFailure(ip, error.code);
      }
      if (error.status === 401) {
        c.header("www-authenticate", 'Basic realm="relay"');
      }
      return oauthError(c, error.status, error.code, error.description);
    }
    if (error instanceof DeviceFlowError) {
      if (error.code !== "authorization_pending" && error.code !== "slow_down") {
        auditTokenFailure(ip, error.code);
      }
      return oauthError(c, 400, error.code, error.message);
    }
    throw error;
  }
});

oauth.post("/oauth/revoke", async (c) => {
  const ip = clientIp(c);
  const rate = takeToken(`oauth:revoke:${ip}`, 120);
  if (!rate.ok) {
    c.header("retry-after", String(rate.retryAfter ?? 60));
    return oauthError(c, 429, "slow_down", "too many revoke requests");
  }
  const params = await readParams(c);
  if (params.token) {
    try {
      revokeToken(params.token);
      insertAudit({
        event: "oauth.revoke",
        outcome: "success",
        detail: "token",
        ip,
      });
    } catch {
      /* RFC 7009: always return 200 */
    }
    try {
      revokeProviderToken(params.token);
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
        ...(auth.localUserId ? { localUserId: auth.localUserId } : {}),
        scope: "inference",
      };
    } else if (auth?.isMaster) {
      grant = {
        sub: "admin",
        name: "Admin device session",
        groups: [],
        allowedModels: [],
        deniedModels: [],
        budgetUsd: 0,
        budgetPeriod: "total",
        grantedBy: "master",
        scope: "inference",
      };
    } else {
      const localSession = getContextLocalSession(c);
      if (localSession) {
        const view = localSession.view;
        grant = {
          sub: `local:${view.id}`,
          localUserId: view.id,
          name: view.display_name || view.username || view.email,
          email: view.email || undefined,
          groups: Array.isArray(view.groups) ? view.groups : [],
          allowedModels: [],
          deniedModels: [],
          budgetUsd: 0,
          budgetPeriod: "total",
          grantedBy: "local",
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
            budgetPeriod: "total",
            grantedBy: "master",
            scope: "inference",
          };
        }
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
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    :focus-visible { outline: 2px solid #8b8b94; outline-offset: 2px; }
    body { margin: 0; min-height: 100vh; min-height: 100dvh; display: grid; place-items: center; padding: 20px 16px; background: #08080a; color: #ececee; font-family: "Geist", ui-sans-serif, system-ui, -apple-system, sans-serif; }
    .card { width: min(420px, calc(100vw - 32px)); padding: 28px; border: 1px solid #1e1e23; border-radius: 14px; background: #0f0f12; box-shadow: 0 40px 120px -40px rgba(0,0,0,.9); }
    .mark { width: 34px; height: 34px; border-radius: 9px; background: linear-gradient(180deg, #202024, #131316); border: 1px solid #2a2a31; color: #fff; display: grid; place-items: center; font-family: "Space Grotesk", sans-serif; font-weight: 700; margin-bottom: 16px; }
    h1 { font-family: "Space Grotesk", sans-serif; font-weight: 600; font-size: 22px; letter-spacing: -0.02em; margin: 0 0 6px; }
    p { color: #8b8b94; font-size: 13px; line-height: 1.5; margin: 0 0 18px; }
    label { display: block; font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #8b8b94; margin-bottom: 6px; font-weight: 500; }
    input { width: 100%; padding: 11px 13px; border-radius: 10px; border: 1px solid #2a2a31; background: #0d0d10; color: #ececee; font: inherit; letter-spacing: 0.08em; }
    input::placeholder { color: #8b8b94; opacity: 1; }
    input:focus { border-color: #55555f; box-shadow: 0 0 0 3px rgba(139,139,148,.32); }
    .row { display: flex; gap: 8px; margin-top: 14px; }
    .hidden { display: none !important; }
    button, a.btn { flex: 1; padding: 10px 12px; border-radius: 10px; border: 1px solid #2a2a31; background: #141417; color: #ececee; font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; text-align: center; text-decoration: none; transition: background .15s, border-color .15s, opacity .15s; }
    button:hover:not(:disabled), a.btn:hover { background: #1b1b20; border-color: #35353d; }
    button:disabled { opacity: .5; cursor: not-allowed; }
    button.primary { background: #f4f4f5; color: #0a0a0b; border-color: #f4f4f5; font-weight: 600; }
    button.primary:hover:not(:disabled) { background: #fff; }
    button.danger { color: #f0a3a3; border-color: #4a2a2e; background: #1a1012; }
    a.link { color: #ececee; font-size: 13px; display: inline-block; margin-top: 14px; }
    #status { font-size: 13px; color: #8b8b94; margin-top: 14px; min-height: 18px; }
    #status[role="alert"] { color: #f0a3a3; }
    .mono { font-family: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace; }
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

function unauthorizedPage(
  oidcLoginEnabled: boolean,
  returnToPath: string,
): string {
  const returnTo = encodeURIComponent(returnToPath || "/device");
  const next = encodeURIComponent(returnToPath || "/device");
  return page(`
    <h1>Sign in to Relay</h1>
    <p>Authorize the device request with a Relay administrator account. The master key is API-only and cannot sign in here.</p>
    <a class="btn primary" style="display:block;text-decoration:none" href="/login?return_to=${returnTo}">Sign in with Relay account</a>
    ${
      oidcLoginEnabled
        ? `<a class="link" href="/admin/oidc/login?next=${next}">Sign in with SSO</a>`
        : ""
    }
    <div id="status" role="status" aria-live="polite"></div>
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
      <button class="danger" id="deny">Deny</button>
    </div>
    <div id="status" role="status" aria-live="polite"></div>
    <div class="row hidden" id="close-row">
      <button class="primary" id="close-tab" type="button">Close tab</button>
    </div>
    <a class="link" href="/">Open dashboard</a>
    <script>
      const code = document.getElementById('code');
      const status = document.getElementById('status');
      const approveBtn = document.getElementById('approve');
      const denyBtn = document.getElementById('deny');
      const closeRow = document.getElementById('close-row');
      const closeBtn = document.getElementById('close-tab');
      const buttons = document.querySelector('.row');
      let busy = false;
      function tryCloseTab() {
        try { window.open('', '_self'); } catch {}
        try { window.close(); } catch {}
        try { if (typeof self !== 'undefined') self.close(); } catch {}
        setTimeout(() => { try { window.close(); } catch {} }, 50);
      }
      async function decide(decision) {
        if (busy) return;
        busy = true;
        const label = decision === 'approve' ? 'Approving…' : 'Denying…';
        approveBtn.disabled = true;
        denyBtn.disabled = true;
        if (decision === 'approve') approveBtn.textContent = label; else denyBtn.textContent = label;
        status.removeAttribute('role');
        status.textContent = label;
        let ok = false;
        try {
          const res = await fetch('/oauth/device/approve', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ user_code: code.value.trim(), decision }),
          });
          const data = await res.json().catch(() => null);
          ok = res.ok;
          if (ok) {
            code.disabled = true;
            buttons.classList.add('hidden');
            const done = decision === 'approve' ? 'Approved' : 'Denied';
            status.textContent = done + '. Closing tab…';
            tryCloseTab();
            setTimeout(() => {
              status.textContent = done + '. You can close this tab now.';
              closeRow.classList.remove('hidden');
              closeBtn.focus();
            }, 300);
            return;
          }
          status.setAttribute('role', 'alert');
          status.textContent = (data && data.error_description) || (data && data.error) || 'Request failed';
        } catch {
          status.setAttribute('role', 'alert');
          status.textContent = 'Request failed';
        }
        busy = false;
        approveBtn.disabled = false;
        denyBtn.disabled = false;
        approveBtn.textContent = 'Approve';
        denyBtn.textContent = 'Deny';
      }
      approveBtn.addEventListener('click', () => decide('approve'));
      denyBtn.addEventListener('click', () => decide('deny'));
      closeBtn.addEventListener('click', tryCloseTab);
      code.focus();
      if (code.value.trim()) code.select();
    </script>
  `);
}

oauth.get("/device", async (c) => {
  const admin = await isAdmin(c);
  const userCode = c.req.query("user_code") || "";
  if (!admin) {
    const oidc = getOidcConfig();
    const returnTo = userCode
      ? `/device?user_code=${encodeURIComponent(userCode)}`
      : "/device";
    return c.html(unauthorizedPage(oidc.enabled && !!oidc.clientId, returnTo));
  }
  const info = userCode ? getDeviceInfoByUserCode(userCode) : null;
  return c.html(approvePage(userCode, info));
});

oauth.get("/oauth/device/info", async (c) => {
  if (!(await isAdmin(c))) return c.json({ error: { message: "unauthorized" } }, 401);
  const userCode = c.req.query("user_code") || "";
  return c.json({ device: userCode ? getDeviceInfoByUserCode(userCode) : null });
});
