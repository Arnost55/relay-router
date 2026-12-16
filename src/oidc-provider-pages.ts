/**
 * Standalone dark monochrome pages for Relay's local account system:
 * login, registration/waitlist, OIDC consent, account and error pages.
 * No external assets; all values interpolated here must be pre-escaped or
 * passed through `escapeHtml` at the call site.
 */

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const BASE_STYLE = `
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    :focus-visible { outline: 2px solid #8b8b94; outline-offset: 2px; }
    body { margin: 0; min-height: 100vh; min-height: 100dvh; display: grid; place-items: center; padding: 24px 16px; background: #0a0a0a; color: #ececee; font-family: "Geist", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
    .card { width: min(440px, calc(100vw - 32px)); padding: 28px; border: 1px solid #222226; border-radius: 14px; background: #151517; box-shadow: 0 40px 120px -40px rgba(0,0,0,.9); }
    .card.wide { width: min(560px, calc(100vw - 32px)); }
    .mark { width: 34px; height: 34px; border-radius: 9px; background: linear-gradient(180deg, #202024, #131316); border: 1px solid #2a2a31; color: #fff; display: grid; place-items: center; font-weight: 700; margin-bottom: 16px; }
    h1 { font-weight: 600; font-size: 22px; letter-spacing: -0.02em; margin: 0 0 6px; }
    h2 { font-weight: 600; font-size: 15px; margin: 24px 0 10px; }
    p { color: #8b8b94; font-size: 13px; line-height: 1.55; margin: 0 0 18px; }
    p.tight { margin-bottom: 10px; }
    label { display: block; font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #8b8b94; margin: 14px 0 6px; font-weight: 500; }
    input, textarea, select { width: 100%; padding: 11px 13px; border-radius: 10px; border: 1px solid #2a2a31; background: #0d0d10; color: #ececee; font: inherit; font-size: 14px; }
    textarea { min-height: 80px; resize: vertical; }
    textarea.code { min-height: 160px; font-family: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
    input::placeholder, textarea::placeholder { color: #8b8b94; opacity: 1; }
    input:focus, textarea:focus { border-color: #55555f; box-shadow: 0 0 0 3px rgba(139,139,148,.32); }
    .row { display: flex; gap: 8px; margin-top: 18px; }
    button, a.btn { flex: 1; padding: 10px 12px; border-radius: 10px; border: 1px solid #2a2a31; background: #141417; color: #ececee; font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; text-align: center; text-decoration: none; transition: background .15s, border-color .15s, opacity .15s; display: inline-block; }
    button:hover:not(:disabled), a.btn:hover { background: #1b1b20; border-color: #35353d; }
    button.primary { background: #f4f4f5; color: #0a0a0b; border-color: #f4f4f5; font-weight: 600; }
    button.primary:hover:not(:disabled) { background: #fff; }
    button.danger { color: #f0a3a3; border-color: #4a2a2e; background: #1a1012; }
    a.link { color: #ececee; font-size: 13px; display: inline-block; margin-top: 14px; text-decoration: underline; text-underline-offset: 2px; }
    a { color: #ececee; }
    .error { margin-top: 14px; padding: 10px 12px; border-radius: 10px; border: 1px solid #4a2a2e; background: #1a1012; color: #f0a3a3; font-size: 13px; }
    .notice { margin-top: 14px; padding: 10px 12px; border-radius: 10px; border: 1px solid #2a3a2e; background: #101712; color: #a9e3b4; font-size: 13px; }
    .mono { font-family: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
    .kv { display: grid; grid-template-columns: 120px 1fr; gap: 8px 12px; font-size: 13px; margin: 16px 0; }
    .kv dt { color: #8b8b94; }
    .kv dd { margin: 0; word-break: break-word; }
    .scope-list { margin: 12px 0 4px; padding: 0; list-style: none; }
    .scope-list li { padding: 8px 11px; border: 1px solid #222226; border-radius: 9px; background: #0d0d10; font-size: 13px; margin-bottom: 6px; }
    .scope-list li span { display: block; color: #8b8b94; font-size: 12px; margin-top: 2px; }
    .divider { height: 1px; background: #222226; margin: 24px 0; }
    .muted { color: #8b8b94; font-size: 12px; }
    .warning { margin-top: 14px; padding: 10px 12px; border-radius: 10px; border: 1px solid #4a3f2a; background: #17130d; color: #f0d49a; font-size: 13px; }
    .code-box { font-family: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; letter-spacing: 0.08em; padding: 11px 12px; border: 1px solid #222226; border-radius: 10px; background: #0d0d10; word-break: break-all; }
    .codes { list-style: none; margin: 14px 0; padding: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .codes li { font-family: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; padding: 9px 10px; border: 1px solid #222226; border-radius: 9px; background: #0d0d10; text-align: center; letter-spacing: 0.06em; }
    .section { margin-top: 24px; padding-top: 18px; border-top: 1px solid #222226; }
    button:disabled { opacity: .5; cursor: not-allowed; }
`;

export function renderPage(title: string, bodyHtml: string, wide = false): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <title>Relay · ${escapeHtml(title)}</title>
  <style>${BASE_STYLE}</style>
</head>
<body>
  <main class="card${wide ? " wide" : ""}">
    <div class="mark">R</div>
    ${bodyHtml}
  </main>
</body>
</html>`;
}

export function errorHtml(title: string, message: string): string {
  return renderPage(
    title,
    `<h1>${escapeHtml(title)}</h1>
     <p>${escapeHtml(message)}</p>
     <p><a class="link" href="/login">Back to sign in</a></p>`,
  );
}

export interface LoginPageOptions {
  returnTo?: string | null;
  mode?: string;
  allowPublicWaitlist?: boolean;
  email?: string;
  error?: string | null;
  notice?: string | null;
  needsSetup?: boolean;
}

export function loginPageHtml(options: LoginPageOptions = {}): string {
  const error = options.error
    ? `<div class="error" role="alert">${escapeHtml(options.error)}</div>`
    : "";
  const notice = options.notice
    ? `<div class="notice">${escapeHtml(options.notice)}</div>`
    : "";
  const returnTo = options.returnTo
    ? `<input type="hidden" name="return_to" value="${escapeHtml(options.returnTo)}" />`
    : "";
  const registerHref = `/register${options.returnTo ? `?return_to=${encodeURIComponent(options.returnTo)}` : ""}`;
  const registerLink = options.needsSetup
    ? `<div class="notice" style="margin-top:18px">No local accounts exist yet. <a class="link" style="margin:0" href="${escapeHtml(registerHref)}">Create the first administrator</a>.</div>`
    : options.mode === "closed"
      ? ""
      : `<p style="margin-top:18px">Need an account? <a class="link" style="margin:0" href="${escapeHtml(registerHref)}">Register</a>${
          options.allowPublicWaitlist
            ? ` · <a class="link" style="margin:0" href="/register#waitlist">Join waitlist</a>`
            : ""
        }</p>`;
  return renderPage(
    "Sign in",
    `<h1>Sign in to Relay</h1>
     <p>${options.needsSetup ? "Set up the first administrator account to get started." : "Use your Relay account to continue to your applications."}</p>
     ${notice}${error}
     <form method="post" action="/login" autocomplete="on">
       ${returnTo}
       <label for="email">Email or username</label>
       <input id="email" name="email" type="text" autocomplete="username" required value="${escapeHtml(options.email || "")}" placeholder="you@example.com" />
       <label for="password">Password</label>
       <input id="password" name="password" type="password" autocomplete="current-password" required maxlength="256" />
        <div class="row">
          <button class="primary" type="submit">Sign in</button>
        </div>
      </form>
      <p style="margin-top:14px"><a class="link" style="margin:0" href="${escapeHtml(`/forgot-password${options.returnTo ? `?return_to=${encodeURIComponent(options.returnTo)}` : ""}`)}">Forgot password?</a></p>
      ${registerLink}`,
  );
}

export interface RegisterPageOptions {
  policy: {
    mode: string;
    allow_public_waitlist: boolean;
  };
  inviteToken?: string | null;
  returnTo?: string | null;
  email?: string;
  displayName?: string;
  username?: string;
  error?: string | null;
  notice?: string | null;
  inviteEmail?: string | null;
  firstRun?: boolean;
}

function modeNote(options: RegisterPageOptions): string {
  if (options.firstRun) {
    return "No local accounts exist yet. The first account becomes the administrator. There is no invite, waitlist, or email verification step.";
  }
  if (options.inviteToken) {
    return options.inviteEmail
      ? `You were invited to join as <strong>${escapeHtml(options.inviteEmail)}</strong>.`
      : "You were invited to join Relay.";
  }
  switch (options.policy.mode) {
    case "open":
      return "Registration is open. Create your account below.";
    case "waitlist":
      return "Registration is currently waitlist-only. Submit your email to request access.";
    case "closed":
      return "Registration is currently closed.";
    default:
      return "Registration requires an invite. Enter your invite link or token below.";
  }
}

export function registerPageHtml(options: RegisterPageOptions): string {
  const error = options.error
    ? `<div class="error" role="alert">${escapeHtml(options.error)}</div>`
    : "";
  const notice = options.notice
    ? `<div class="notice">${escapeHtml(options.notice)}</div>`
    : "";
  const returnTo = options.returnTo
    ? `<input type="hidden" name="return_to" value="${escapeHtml(options.returnTo)}" />`
    : "";
  const invite = options.inviteToken
    ? `<input type="hidden" name="invite_token" value="${escapeHtml(options.inviteToken)}" />`
    : "";
  const form = `
    <form method="post" action="/register" autocomplete="on">
      ${returnTo}${invite}
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="email" required value="${escapeHtml(options.email || options.inviteEmail || "")}" placeholder="you@example.com" />
      <label for="display_name">Display name</label>
      <input id="display_name" name="display_name" type="text" autocomplete="name" maxlength="120" value="${escapeHtml(options.displayName || "")}" placeholder="Ada Lovelace" />
      <label for="username">Username (optional)</label>
      <input id="username" name="username" type="text" autocomplete="username" maxlength="64" value="${escapeHtml(options.username || "")}" placeholder="ada" />
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="new-password" required minlength="8" maxlength="256" />
      <p class="muted" style="margin-top:8px">At least 8 characters.</p>
      <div class="row">
        <button class="primary" type="submit">${options.firstRun ? "Create administrator account" : "Create account"}</button>
      </div>
    </form>
    <p style="margin-top:16px"><a class="link" style="margin:0" href="/login">Already have an account? Sign in</a></p>`;

  const waitlistForm = !options.firstRun && options.policy.allow_public_waitlist
    ? `<div class="divider"></div>
       <section id="waitlist">
         <h2>Join the waitlist</h2>
         <p class="tight">No invite? Request access and an administrator will review your request.</p>
         <form method="post" action="/waitlist">
           <label for="wl-email">Email</label>
           <input id="wl-email" name="email" type="email" autocomplete="email" required placeholder="you@example.com" />
           <label for="wl-name">Name (optional)</label>
           <input id="wl-name" name="name" type="text" maxlength="120" />
           <label for="wl-reason">Why do you need access? (optional)</label>
           <textarea id="wl-reason" name="reason" maxlength="1000"></textarea>
           <div class="row">
             <button type="submit">Request access</button>
           </div>
         </form>
       </section>`
    : "";

  return renderPage(
    options.firstRun ? "Set up Relay" : "Create account",
    `<h1>${options.firstRun ? "Set up Relay" : "Create your Relay account"}</h1>
     <p>${modeNote(options)}</p>
     ${notice}${error}
     ${form}
     ${waitlistForm}`,
    true,
  );
}

const SCOPE_DESCRIPTIONS: Record<string, string> = {
  openid: "Confirm your identity",
  profile: "Read your name and username",
  email: "Read your email address",
  groups: "Read your group memberships",
  offline_access: "Stay signed in and refresh access",
  account_sync:
    "Read and update your Relay Account Sync profile (memories, connectors, skills)",
};

export interface ConsentPageOptions {
  clientName: string;
  clientId: string;
  scopes: string[];
  userEmail: string;
  requestId: string;
  error?: string | null;
}

export function consentPageHtml(options: ConsentPageOptions): string {
  const error = options.error
    ? `<div class="error" role="alert">${escapeHtml(options.error)}</div>`
    : "";
  const scopes = options.scopes
    .map((scope) => {
      const description = SCOPE_DESCRIPTIONS[scope];
      return `<li><strong>${escapeHtml(scope)}</strong>${
        description ? `<span>${escapeHtml(description)}</span>` : ""
      }</li>`;
    })
    .join("");
  return renderPage(
    "Authorize access",
    `<h1>Authorize ${escapeHtml(options.clientName)}</h1>
     <p><span class="mono">${escapeHtml(options.clientId)}</span> is requesting access to your Relay account <strong>${escapeHtml(options.userEmail)}</strong>.</p>
     ${error}
     <ul class="scope-list">${scopes}</ul>
     <form method="post" action="/oauth/authorize/decision">
       <input type="hidden" name="request_id" value="${escapeHtml(options.requestId)}" />
       <div class="row">
         <button class="primary" type="submit" name="decision" value="allow">Allow</button>
         <button class="danger" type="submit" name="decision" value="deny">Deny</button>
       </div>
     </form>
     <p class="muted" style="margin-top:16px">Signed in as ${escapeHtml(options.userEmail)}. <a class="link" style="margin:0" href="/account">Manage account</a></p>`,
  );
}

export interface AccountPageOptions {
  email: string;
  displayName: string | null;
  username: string | null;
  roleName: string;
  roleSlug: string;
  groups: string[];
  admin: boolean;
  twoFactorEnabled?: boolean;
  sync?: {
    instructions: number;
    connectors: number;
    skills: number;
    memories?: number;
  };
  notice?: string | null;
  error?: string | null;
}

export function accountPageHtml(options: AccountPageOptions): string {
  const groups = options.groups.length
    ? options.groups.map((g) => escapeHtml(g)).join(", ")
    : "None";
  const adminLink = options.admin
    ? `<p><a class="btn" href="/admin">Open admin dashboard</a></p>`
    : "";
  const syncCounts = options.sync
    ? `<p class="muted">Instructions: ${escapeHtml(options.sync.instructions)} characters · Memories: ${escapeHtml(options.sync.memories ?? 0)} · Connectors: ${escapeHtml(options.sync.connectors)} · Skills: ${escapeHtml(options.sync.skills)}</p>`
    : "";
  const syncSection = `<section class="section">
         <h2>Account sync</h2>
         <p class="tight">Sync your personal memories/instructions, MCP connectors and skills to Claude Desktop and Claude Code.</p>
         ${syncCounts}
         <p><a class="btn" href="/account/sync">Account sync</a></p>
       </section>`;
  const notice = options.notice
    ? `<div class="notice">${escapeHtml(options.notice)}</div>`
    : "";
  const error = options.error
    ? `<div class="error" role="alert">${escapeHtml(options.error)}</div>`
    : "";
  const twoFactorSection = options.twoFactorEnabled
    ? `<section class="section">
         <h2>Two-factor authentication</h2>
         <p class="tight">Two-factor authentication is <strong>enabled</strong>.</p>
         <p class="muted">Recovery codes are shown only once when generated. Generating new codes replaces your previous codes immediately.</p>
         <form method="post" action="/account/2fa/recovery-codes">
           <label for="regen-password">Current password</label>
           <input id="regen-password" name="password" type="password" autocomplete="current-password" required maxlength="256" />
           <div class="row">
             <button type="submit">Regenerate recovery codes</button>
           </div>
         </form>
         <form method="post" action="/account/2fa/disable" style="margin-top:16px">
           <label for="disable-password">Current password</label>
           <input id="disable-password" name="password" type="password" autocomplete="current-password" required maxlength="256" />
           <div class="row">
             <button class="danger" type="submit">Disable two-factor authentication</button>
           </div>
         </form>
       </section>`
    : `<section class="section">
         <h2>Two-factor authentication</h2>
         <p class="tight">Two-factor authentication is <strong>disabled</strong>.</p>
         <p class="muted">Add a TOTP authenticator app for an extra step when signing in.</p>
         <p><a class="btn" href="/account/2fa/setup">Set up two-factor authentication</a></p>
       </section>`;
  return renderPage(
    "Account",
    `<h1>Your account</h1>
     ${notice}${error}
     <dl class="kv">
       <dt>Email</dt><dd>${escapeHtml(options.email)}</dd>
       <dt>Display name</dt><dd>${escapeHtml(options.displayName || "—")}</dd>
       <dt>Username</dt><dd>${escapeHtml(options.username || "—")}</dd>
       <dt>Role</dt><dd>${escapeHtml(options.roleName)} <span class="mono">(${escapeHtml(options.roleSlug)})</span></dd>
       <dt>Groups</dt><dd>${groups}</dd>
     </dl>
     ${twoFactorSection}
     ${syncSection}
     ${adminLink}
     <form method="post" action="/logout" style="margin-top:18px">
       <div class="row">
         <button class="danger" type="submit">Sign out</button>
       </div>
     </form>`,
  );
}

export interface AccountSyncPageOptions {
  profile: {
    instructions: string;
    connectors: unknown[];
    skills: unknown[];
    memories?: string[];
    auto_capture?: boolean;
  };
  saved?: boolean;
  notice?: string | null;
  error?: string | null;
}

export function accountSyncPageHtml(options: AccountSyncPageOptions): string {
  const profile = options.profile;
  const connectorsJson = JSON.stringify(profile.connectors ?? [], null, 2);
  const skillsJson = JSON.stringify(profile.skills ?? [], null, 2);
  const memoriesText = (profile.memories ?? []).join("\n");
  const autoCaptureChecked = profile.auto_capture !== false;
  const noticeText =
    options.notice ?? (options.saved ? "Account sync profile saved." : null);
  const notice = noticeText
    ? `<div class="notice">${escapeHtml(noticeText)}</div>`
    : "";
  const error = options.error
    ? `<div class="error" role="alert">${escapeHtml(options.error)}</div>`
    : "";
  return renderPage(
    "Account sync",
    `<h1>Account sync</h1>
     <p>Store personal memories/instructions, MCP connectors and skills on Relay. They are delivered to Claude Desktop and Claude Code when those clients fetch your managed configuration with your Relay account token.</p>
     ${notice}${error}
     <form method="post" action="/account/sync">
       <label for="sync-instructions">Instructions</label>
       <textarea id="sync-instructions" name="instructions" maxlength="3000" rows="6" placeholder="Preferences and standing instructions...">${escapeHtml(profile.instructions ?? "")}</textarea>
       <p class="muted" style="margin-top:6px">Up to 3000 characters. Delivered as Claude Desktop organization instructions and Claude Code managed memory (claudeMd). Organization policy takes priority.</p>

       <label for="sync-memories">Memories (one per line)</label>
       <textarea id="sync-memories" name="memories_text" rows="8" placeholder="Prefers concise answers&#10;Works on the Relay project">${escapeHtml(memoriesText)}</textarea>
       <p class="muted" style="margin-top:6px">Up to 100 memories, 500 characters each, one per line. Delivered as bullet lines alongside your instructions. Relay can also capture explicit "remember ..." memories from your inference prompts.</p>

       <input type="hidden" name="auto_capture" value="0" />
       <label for="sync-auto-capture" style="display:flex;align-items:center;gap:8px;text-transform:none;letter-spacing:0;font-size:13px;color:#ececee">
         <input id="sync-auto-capture" type="checkbox" name="auto_capture" value="1" style="width:auto;margin:0"${autoCaptureChecked ? " checked" : ""} />
         Automatically capture memories from inference prompts
       </label>

       <label for="sync-connectors">Connectors (JSON array)</label>
       <textarea class="code" id="sync-connectors" name="connectors_json" rows="10" spellcheck="false">${escapeHtml(connectorsJson)}</textarea>
       <p class="muted" style="margin-top:6px">Array of MCP servers (up to 100): <span class="mono">name</span>, <span class="mono">transport</span> (http, sse or stdio), plus <span class="mono">url</span> / <span class="mono">headers</span> or <span class="mono">command</span> / <span class="mono">args</span> / <span class="mono">env</span>. Duplicate names are rejected; organization servers win on name conflicts.</p>

       <label for="sync-skills">Skills (JSON array)</label>
       <textarea class="code" id="sync-skills" name="skills_json" rows="10" spellcheck="false">${escapeHtml(skillsJson)}</textarea>
       <p class="muted" style="margin-top:6px">Array of <span class="mono">{ "name", "description", "instructions" }</span> (up to 50, 512KB total). Names must match <span class="mono">/^[a-z0-9][a-z0-9-]{0,63}$/</span>. Skills are delivered through the Relay-hosted plugin marketplace <span class="mono">relay-personal</span> as plugin <span class="mono">relay-skills</span>.</p>

       <div class="row">
         <button class="primary" type="submit">Save sync profile</button>
       </div>
     </form>
     <p class="muted" style="margin-top:14px">Changes apply the next time a client fetches its configuration or refreshes. Connector headers and environment values are stored as part of your connector configuration.</p>
     <p><a class="link" href="/account">Back to account</a></p>`,
    true,
  );
}

export interface NoticePageOptions {
  title: string;
  message: string;
  linkHref?: string;
  linkLabel?: string;
}

export function noticePageHtml(options: NoticePageOptions): string {
  const link =
    options.linkHref && options.linkLabel
      ? `<p><a class="btn" href="${escapeHtml(options.linkHref)}">${escapeHtml(options.linkLabel)}</a></p>`
      : "";
  return renderPage(
    options.title,
    `<h1>${escapeHtml(options.title)}</h1>
     <p>${escapeHtml(options.message)}</p>
     ${link}`,
  );
}

/* -------------------------------------------------------------------------- */
/* Password reset                                                             */
/* -------------------------------------------------------------------------- */

export interface ForgotPasswordPageOptions {
  returnTo?: string | null;
  email?: string;
  error?: string | null;
  notice?: string | null;
  smtpConfigured?: boolean;
}

export function forgotPasswordPageHtml(
  options: ForgotPasswordPageOptions = {},
): string {
  const smtpConfigured = options.smtpConfigured !== false;
  const warning = smtpConfigured
    ? ""
    : `<div class="warning" role="status">Password reset email is not configured (SMTP). Contact your administrator to reset your password.</div>`;
  const error = options.error
    ? `<div class="error" role="alert">${escapeHtml(options.error)}</div>`
    : "";
  const notice = options.notice
    ? `<div class="notice">${escapeHtml(options.notice)}</div>`
    : "";
  const returnTo = options.returnTo
    ? `<input type="hidden" name="return_to" value="${escapeHtml(options.returnTo)}" />`
    : "";
  const loginHref = `/login${options.returnTo ? `?return_to=${encodeURIComponent(options.returnTo)}` : ""}`;
  const disabled = smtpConfigured ? "" : " disabled";
  return renderPage(
    "Forgot password",
    `<h1>Forgot your password?</h1>
     <p>Enter the email address for your Relay account and we'll send you a link to reset your password.</p>
     ${warning}${notice}${error}
     <form method="post" action="/forgot-password" autocomplete="on">
       ${returnTo}
       <label for="fp-email">Email</label>
       <input id="fp-email" name="email" type="email" autocomplete="email" required value="${escapeHtml(options.email || "")}" placeholder="you@example.com" />
       <div class="row">
         <button class="primary" type="submit"${disabled}>Send reset link</button>
       </div>
     </form>
     <p style="margin-top:16px"><a class="link" style="margin:0" href="${escapeHtml(loginHref)}">Back to sign in</a></p>`,
  );
}

export interface ResetPasswordPageOptions {
  token?: string | null;
  email?: string | null;
  invalid?: boolean;
  error?: string | null;
}

export function resetPasswordPageHtml(
  options: ResetPasswordPageOptions = {},
): string {
  const error = options.error
    ? `<div class="error" role="alert">${escapeHtml(options.error)}</div>`
    : "";
  if (options.invalid || !options.token) {
    const message =
      options.error || "This reset link is invalid or has expired.";
    return renderPage(
      "Reset password",
      `<h1>Reset link invalid</h1>
       <p>This password reset link is invalid, expired, or already used. Request a new one to continue.</p>
       <div class="error" role="alert">${escapeHtml(message)}</div>
       <p style="margin-top:16px"><a class="btn" href="/forgot-password">Request a new reset link</a></p>
       <p><a class="link" style="margin:0" href="/login">Back to sign in</a></p>`,
    );
  }
  const emailLine = options.email
    ? `<p class="tight">Resetting the password for <strong>${escapeHtml(options.email)}</strong>.</p>`
    : "";
  return renderPage(
    "Reset password",
    `<h1>Choose a new password</h1>
     ${emailLine}
     <p>Enter a new password for your Relay account. At least 8 characters.</p>
     ${error}
     <form method="post" action="/reset-password" autocomplete="off">
       <input type="hidden" name="token" value="${escapeHtml(options.token)}" />
       <label for="reset-password">New password</label>
       <input id="reset-password" name="password" type="password" autocomplete="new-password" required minlength="8" maxlength="256" />
       <label for="reset-password-confirm">Confirm new password</label>
       <input id="reset-password-confirm" name="confirm_password" type="password" autocomplete="new-password" required minlength="8" maxlength="256" />
       <div class="row">
         <button class="primary" type="submit">Update password</button>
       </div>
     </form>
     <p style="margin-top:16px"><a class="link" style="margin:0" href="/login">Back to sign in</a></p>`,
  );
}

/* -------------------------------------------------------------------------- */
/* Two-factor authentication                                                   */
/* -------------------------------------------------------------------------- */

export interface TwoFactorPageOptions {
  email?: string | null;
  error?: string | null;
  notice?: string | null;
}

export function twoFactorPageHtml(
  options: TwoFactorPageOptions = {},
): string {
  const error = options.error
    ? `<div class="error" role="alert">${escapeHtml(options.error)}</div>`
    : "";
  const notice = options.notice
    ? `<div class="notice">${escapeHtml(options.notice)}</div>`
    : "";
  const lead = options.email
    ? `Enter the 6-digit code from your authenticator app for <strong>${escapeHtml(options.email)}</strong>, or enter one of your recovery codes.`
    : "Enter the 6-digit code from your authenticator app, or enter one of your recovery codes.";
  return renderPage(
    "Two-factor verification",
    `<h1>Two-factor verification</h1>
     <p>${lead}</p>
     ${notice}${error}
     <form method="post" action="/login/2fa" autocomplete="one-time-code">
       <label for="twofa-code">Authentication or recovery code</label>
       <input id="twofa-code" name="code" type="text" autocomplete="one-time-code" required autofocus maxlength="64" placeholder="123456 or XXXX-XXXX-XXXX-XXXX" />
       <div class="row">
         <button class="primary" type="submit">Verify</button>
       </div>
     </form>
     <p style="margin-top:16px"><a class="link" style="margin:0" href="/login">Cancel and sign in again</a></p>`,
  );
}

export interface TwoFactorSetupPageOptions {
  secret: string;
  otpauthUri: string;
  email?: string | null;
  error?: string | null;
}

export function twoFactorSetupPageHtml(
  options: TwoFactorSetupPageOptions,
): string {
  const error = options.error
    ? `<div class="error" role="alert">${escapeHtml(options.error)}</div>`
    : "";
  return renderPage(
    "Set up two-factor authentication",
    `<h1>Set up two-factor authentication</h1>
     <p>Add this account to your authenticator app, then enter the 6-digit code it shows to finish enabling two-factor authentication for <strong>${escapeHtml(options.email || "your account")}</strong>.</p>
     ${error}
     <p class="tight" style="margin-top:16px"><span class="muted">Manual setup key</span></p>
     <div class="code-box" aria-label="Manual setup key">${escapeHtml(options.secret)}</div>
     <p class="tight" style="margin-top:14px"><span class="muted">Authenticator URI</span></p>
     <div class="code-box" aria-label="Authenticator URI">${escapeHtml(options.otpauthUri)}</div>
     <form method="post" action="/account/2fa/setup" autocomplete="one-time-code">
       <label for="setup-code">6-digit code from your authenticator app</label>
       <input id="setup-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" required maxlength="16" placeholder="123456" />
       <div class="row">
         <button class="primary" type="submit">Enable two-factor authentication</button>
       </div>
     </form>
     <p style="margin-top:16px"><a class="link" style="margin:0" href="/account">Cancel</a></p>`,
    true,
  );
}

export interface RecoveryCodesPageOptions {
  codes: string[];
  email?: string | null;
}

export function recoveryCodesPageHtml(
  options: RecoveryCodesPageOptions,
): string {
  const list = options.codes
    .map((code) => `<li>${escapeHtml(code)}</li>`)
    .join("");
  const forEmail = options.email
    ? ` for <strong>${escapeHtml(options.email)}</strong>`
    : "";
  return renderPage(
    "Recovery codes",
    `<h1>Save your recovery codes</h1>
     <p>Two-factor authentication is enabled${forEmail}. Use one of these single-use recovery codes if you lose access to your authenticator app.</p>
     <div class="warning" role="alert">These codes are shown only once. Store them somewhere safe now — you will not be able to see them again.</div>
     <ul class="codes" aria-label="Recovery codes">${list}</ul>
     <p class="muted">Each recovery code can be used once.</p>
     <p><a class="btn" href="/account">Back to account</a></p>`,
    true,
  );
}
