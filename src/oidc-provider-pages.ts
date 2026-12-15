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
  const registerLink =
    options.mode === "closed"
      ? ""
      : `<p style="margin-top:18px">Need an account? <a class="link" style="margin:0" href="/register${options.returnTo ? `?return_to=${encodeURIComponent(options.returnTo)}` : ""}">Register</a>${
          options.allowPublicWaitlist
            ? ` · <a class="link" style="margin:0" href="/register#waitlist">Join waitlist</a>`
            : ""
        }</p>`;
  return renderPage(
    "Sign in",
    `<h1>Sign in to Relay</h1>
     <p>Use your Relay account to continue to your applications.</p>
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
}

function modeNote(options: RegisterPageOptions): string {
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
        <button class="primary" type="submit">Create account</button>
      </div>
    </form>
    <p style="margin-top:16px"><a class="link" style="margin:0" href="/login">Already have an account? Sign in</a></p>`;

  const waitlistForm = options.policy.allow_public_waitlist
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
    "Create account",
    `<h1>Create your Relay account</h1>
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
}

export function accountPageHtml(options: AccountPageOptions): string {
  const groups = options.groups.length
    ? options.groups.map((g) => escapeHtml(g)).join(", ")
    : "None";
  const adminLink = options.admin
    ? `<p><a class="btn" href="/admin">Open admin dashboard</a></p>`
    : "";
  return renderPage(
    "Account",
    `<h1>Your account</h1>
     <dl class="kv">
       <dt>Email</dt><dd>${escapeHtml(options.email)}</dd>
       <dt>Display name</dt><dd>${escapeHtml(options.displayName || "—")}</dd>
       <dt>Username</dt><dd>${escapeHtml(options.username || "—")}</dd>
       <dt>Role</dt><dd>${escapeHtml(options.roleName)} <span class="mono">(${escapeHtml(options.roleSlug)})</span></dd>
       <dt>Groups</dt><dd>${groups}</dd>
     </dl>
     ${adminLink}
     <form method="post" action="/logout">
       <div class="row">
         <button class="danger" type="submit">Sign out</button>
       </div>
     </form>`,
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
