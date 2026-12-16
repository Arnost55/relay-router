import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { Hono } from "hono";
import { createServer, type Server, type Socket } from "node:net";
import { createHmac } from "node:crypto";

const { adminOidc } = await import("../src/routes/admin-oidc");
const { oidcProvider } = await import("../src/routes/oidc-provider");
const { oauth } = await import("../src/routes/oauth");
const dbm = await import("../src/oidc-provider-db");
const prov = await import("../src/oidc-provider");
const store = await import("../src/store");
const limits = await import("../src/limits");
const deviceFlow = await import("../src/device-flow");
const smtp = await import("../src/smtp");
const tfa = await import("../src/oidc-provider-2fa");
const { hashToken } = await import("../src/oidc-provider-crypto");
const db = (await import("../src/db")).db as any;

const app = new Hono();
app.route("/admin", adminOidc);
app.route("/", oidcProvider);
app.route("/", oauth);

const master = { "x-api-key": "test-key" };

/* -------------------------------------------------------------------------- */
/* Cleanup helpers                                                            */
/* -------------------------------------------------------------------------- */

const TABLES = [
  "user_sync_profiles",
  "user_sessions",
  "password_reset_tokens",
  "user_recovery_codes",
  "two_factor_challenges",
  "oidc_refresh_tokens",
  "oidc_authorization_codes",
  "oidc_authorization_requests",
  "oidc_provider_keys",
  "oidc_clients",
  "waitlist_entries",
  "invites",
  "user_groups",
  "users",
  "groups",
  "roles",
];

const SMTP_ENV_KEYS = [
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_TLS",
  "SMTP_SECURE",
  "SMTP_USER",
  "SMTP_PASS",
  "SMTP_FROM",
  "SMTP_REPLY_TO",
  "SMTP_TIMEOUT_MS",
  "SMTP_REJECT_UNAUTHORIZED",
];
const originalSmtpEnv = new Map<string, string | undefined>();
for (const key of SMTP_ENV_KEYS) originalSmtpEnv.set(key, process.env[key]);

function clearSmtpEnv(): void {
  for (const key of SMTP_ENV_KEYS) delete process.env[key];
}

function restoreSmtpEnv(): void {
  for (const key of SMTP_ENV_KEYS) {
    const original = originalSmtpEnv.get(key);
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
}

function configureSmtp(port: number, extra: Record<string, string> = {}): void {
  clearSmtpEnv();
  process.env.SMTP_HOST = "127.0.0.1";
  process.env.SMTP_PORT = String(port);
  process.env.SMTP_TLS = "none";
  process.env.SMTP_FROM = "Relay <no-reply@relay.test>";
  for (const [key, value] of Object.entries(extra)) process.env[key] = value;
}

function resetAll(): void {
  for (const table of TABLES) {
    db.run(`DELETE FROM ${table}`);
  }
  db.run("DELETE FROM audit_events");
  clearSmtpEnv();
  dbm.seedSystemRoles();
  store.setSetting(dbm.OIDC_PROVIDER_CONFIG_KEY, {});
  store.setSetting(dbm.REGISTRATION_POLICY_KEY, {});
  prov.resetProviderCaches();
  limits.resetRateLimits();
  deviceFlow.resetDeviceFlow();
}

beforeEach(() => {
  resetAll();
});

afterEach(() => {
  restoreSmtpEnv();
  limits.resetRateLimits();
});

afterAll(() => {
  resetAll();
  restoreSmtpEnv();
});

/* -------------------------------------------------------------------------- */
/* Fake SMTP server                                                           */
/* -------------------------------------------------------------------------- */

interface CapturedMail {
  from: string;
  to: string[];
  data: string;
}

interface CapturedAuth {
  mechanism: string;
  username: string;
  password: string;
}

class FakeSmtpServer {
  private server: Server;
  private authMechanisms: string[];
  messages: CapturedMail[] = [];
  auths: CapturedAuth[] = [];
  port = 0;

  constructor(options: { authMechanisms?: string[] } = {}) {
    this.authMechanisms = options.authMechanisms ?? ["PLAIN", "LOGIN"];
    this.server = createServer((socket) => this.handle(socket));
  }

  async start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        const address = this.server.address();
        this.port =
          typeof address === "object" && address ? address.port : 0;
        resolve(this.port);
      });
    });
  }

  async stop(): Promise<void> {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
    });
  }

  private handle(socket: Socket): void {
    const write = (line: string) => socket.write(`${line}\r\n`);
    let buffer = "";
    let inData = false;
    let dataLines: string[] = [];
    let current: CapturedMail | null = null;
    let loginStep: "username" | "password" | null = null;
    let loginUsername = "";

    const processLine = (line: string) => {
      if (inData) {
        if (line === ".") {
          inData = false;
          if (current) {
            current.data = dataLines.join("\r\n");
            this.messages.push(current);
          }
          current = null;
          write("250 2.0.0 Message accepted");
          return;
        }
        dataLines.push(line.startsWith("..") ? line.slice(1) : line);
        return;
      }
      if (loginStep === "username") {
        loginUsername = Buffer.from(line, "base64").toString("utf8");
        loginStep = "password";
        write("334 UGFzc3dvcmQ6");
        return;
      }
      if (loginStep === "password") {
        const password = Buffer.from(line, "base64").toString("utf8");
        this.auths.push({
          mechanism: "LOGIN",
          username: loginUsername,
          password,
        });
        loginStep = null;
        write("235 2.7.0 Authentication successful");
        return;
      }
      const upper = line.toUpperCase();
      if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
        const caps = ["localhost"];
        if (this.authMechanisms.length > 0) {
          caps.push(`AUTH ${this.authMechanisms.join(" ")}`);
        }
        caps.push("SIZE 10485760");
        caps.forEach((cap, index) => {
          write(`250${index === caps.length - 1 ? " " : "-"}${cap}`);
        });
        return;
      }
      if (upper.startsWith("AUTH PLAIN")) {
        const payload = line.trim().slice("AUTH PLAIN".length).trim();
        const decoded = Buffer.from(payload, "base64").toString("utf8");
        const parts = decoded.split("\0");
        this.auths.push({
          mechanism: "PLAIN",
          username: parts[1] || "",
          password: parts[2] || "",
        });
        write("235 2.7.0 Authentication successful");
        return;
      }
      if (upper === "AUTH LOGIN") {
        loginStep = "username";
        write("334 VXNlcm5hbWU6");
        return;
      }
      if (upper.startsWith("MAIL FROM:")) {
        const match = /<([^>]*)>/.exec(line);
        current = { from: match ? match[1]! : "", to: [], data: "" };
        write("250 2.1.0 OK");
        return;
      }
      if (upper.startsWith("RCPT TO:")) {
        const match = /<([^>]*)>/.exec(line);
        if (current && match) current.to.push(match[1]!);
        write("250 2.1.5 OK");
        return;
      }
      if (upper === "DATA") {
        inData = true;
        dataLines = [];
        write("354 End data with <CR><LF>.<CR><LF>");
        return;
      }
      if (upper === "QUIT") {
        write("221 2.0.0 Bye");
        socket.end();
        return;
      }
      write("250 2.0.0 OK");
    };

    write("220 localhost ESMTP ready");
    socket.on("data", (chunk) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (;;) {
        const index = buffer.indexOf("\n");
        if (index < 0) break;
        let line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        processLine(line);
      }
    });
    socket.on("error", () => {
      /* ignore test-socket errors */
    });
  }
}

function decodeMailBody(data: string): string {
  const parts = data.split("\r\n\r\n");
  const body = parts.slice(1).join("\r\n\r\n");
  return Buffer.from(body.replace(/\r\n/g, ""), "base64").toString("utf8");
}

/* -------------------------------------------------------------------------- */
/* Request helpers                                                            */
/* -------------------------------------------------------------------------- */

async function jsonReq(
  path: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const h: Record<string, string> = { ...headers };
  if (!h.accept) h.accept = "application/json";
  if (body !== undefined) h["content-type"] = "application/json";
  return app.request(path, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function adminPost(path: string, body?: unknown) {
  return jsonReq(path, "POST", body, master);
}
function adminPatch(path: string, body?: unknown) {
  return jsonReq(path, "PATCH", body, master);
}
function adminGet(path: string) {
  return app.request(path, { headers: master });
}
function adminDelete(path: string) {
  return app.request(path, { method: "DELETE", headers: master });
}

function sessionTokenFrom(res: Response, name = "relay_user_session"): string {
  const raw = res.headers.get("set-cookie") || "";
  const match = new RegExp(`(?:^|,\\s*)${name}=([^;]+)`).exec(raw);
  return match ? match[1]! : "";
}

function cookieHeader(token: string, name = "relay_user_session") {
  return { cookie: `${name}=${token}` };
}

async function createUser(email: string, password = "password123") {
  const res = await adminPost("/admin/users", { email, password });
  expect(res.status).toBe(201);
  return ((await res.json()) as any).user;
}

async function login(email: string, password = "password123") {
  return jsonReq("/login", "POST", { email, password });
}

/* -------------------------------------------------------------------------- */
/* TOTP test helper (independent implementation)                              */
/* -------------------------------------------------------------------------- */

function base32DecodeLocal(input: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const cleaned = input
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .replace(/=+$/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of cleaned) {
    const index = alphabet.indexOf(ch);
    if (index < 0) throw new Error("bad base32");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

function totpCodeAtStep(secret: string, step: number): string {
  const key = base32DecodeLocal(secret);
  const buf = Buffer.alloc(8);
  let value = BigInt(step);
  for (let i = 7; i >= 0; i--) {
    buf[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  const digest = createHmac("sha1", key).update(buf).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

function currentStep(now = Date.now()): number {
  return Math.floor(now / 1000 / 30);
}

async function setupTwoFactor(
  email: string,
  password = "password123",
): Promise<{
  user: any;
  secret: string;
  otpauthUri: string;
  recoveryCodes: string[];
  cookie: Record<string, string>;
  session: string;
}> {
  const user = await createUser(email, password);
  const loginRes = await login(email, password);
  expect(loginRes.status).toBe(200);
  const session = sessionTokenFrom(loginRes);
  expect(session).toBeTruthy();
  const cookie = cookieHeader(session);
  const setupRes = await app.request("/account/2fa/setup", {
    headers: { ...cookie, accept: "application/json" },
  });
  expect(setupRes.status).toBe(200);
  const setup = (await setupRes.json()) as any;
  const code = totpCodeAtStep(setup.secret, currentStep());
  const enableRes = await jsonReq(
    "/account/2fa/setup",
    "POST",
    { code },
    cookie,
  );
  expect(enableRes.status).toBe(200);
  const enabled = (await enableRes.json()) as any;
  expect(Array.isArray(enabled.recovery_codes)).toBe(true);
  expect(enabled.recovery_codes.length).toBe(10);
  return {
    user,
    secret: setup.secret,
    otpauthUri: setup.otpauth_uri,
    recoveryCodes: enabled.recovery_codes,
    cookie,
    session,
  };
}

async function startTwoFactorLogin(
  email: string,
  password = "password123",
): Promise<{
  res: Response;
  body: any;
  challengeToken: string;
  sessionToken: string;
}> {
  const res = await login(email, password);
  expect(res.status).toBe(200);
  const body = (await res.json()) as any;
  return {
    res,
    body,
    challengeToken: sessionTokenFrom(res, "relay_2fa_challenge"),
    sessionToken: sessionTokenFrom(res),
  };
}

/* -------------------------------------------------------------------------- */
/* TOTP / recovery helper tests                                               */
/* -------------------------------------------------------------------------- */

describe("TOTP and recovery helpers", () => {
  test("base32 round-trip, otpauth URI, and verify window", () => {
    const secret = tfa.generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const encoded = tfa.base32Encode(bytes);
    expect(Array.from(tfa.base32Decode(encoded)!)).toEqual(Array.from(bytes));
    expect(tfa.base32Decode(encoded.toLowerCase())).not.toBeNull();
    expect(tfa.base32Decode("not base32!")).toBeNull();

    const uri = tfa.buildTotpUri({
      secret,
      email: "user@example.com",
    });
    expect(uri.startsWith("otpauth://totp/Relay:user%40example.com?")).toBe(
      true,
    );
    expect(uri).toContain(`secret=${secret}`);
    expect(uri).toContain("issuer=Relay");
    expect(uri).toContain("algorithm=SHA1");
    expect(uri).toContain("digits=6");
    expect(uri).toContain("period=30");

    const now = Date.now();
    const step = currentStep(now);
    const code = totpCodeAtStep(secret, step);
    expect(tfa.verifyTotpCode(secret, code, now)).toEqual({
      ok: true,
      step,
    });
    expect(tfa.verifyTotpCode(secret, ` ${code.slice(0, 3)} ${code.slice(3)} `, now)).toEqual({
      ok: true,
      step,
    });
    const nextCode = totpCodeAtStep(secret, step + 1);
    expect(tfa.verifyTotpCode(secret, nextCode, now)).toEqual({
      ok: true,
      step: step + 1,
    });
    expect(tfa.verifyTotpCode(secret, totpCodeAtStep(secret, step + 5), now)).toEqual({
      ok: false,
    });
    expect(tfa.verifyTotpCode(secret, "abcdef", now)).toEqual({ ok: false });
    expect(tfa.verifyTotpCode(secret, "12345", now)).toEqual({ ok: false });
  });

  test("recovery codes are formatted, normalized, and deterministically hashed", () => {
    const codes = tfa.generateRecoveryCodes(10);
    expect(codes.length).toBe(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
      expect(tfa.normalizeRecoveryCode(code.toLowerCase())).toBe(
        code.replace(/-/g, ""),
      );
      expect(tfa.normalizeRecoveryCode(code.replace(/-/g, " "))).toBe(
        code.replace(/-/g, ""),
      );
      expect(tfa.hashRecoveryCode(code)).toBe(
        tfa.hashRecoveryCode(code.toLowerCase().replace(/-/g, "")),
      );
    }
    expect(tfa.normalizeRecoveryCode("123456")).toBeNull();
    expect(tfa.normalizeRecoveryCode("invalid!")).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* SMTP transport                                                             */
/* -------------------------------------------------------------------------- */

describe("SMTP transport", () => {
  test("sends a message with AUTH PLAIN and RFC-ish headers", async () => {
    const server = new FakeSmtpServer();
    const port = await server.start();
    try {
      configureSmtp(port, {
        SMTP_USER: "mailer",
        SMTP_PASS: "s3cret-pass",
        SMTP_REPLY_TO: "support@relay.test",
      });
      expect(smtp.isSmtpConfigured()).toBe(true);
      await smtp.sendMail({
        to: "dest@example.com",
        subject: "Hello there",
        text: "First line\n.Second line with leading dot\n",
      });
      expect(server.messages.length).toBe(1);
      const message = server.messages[0]!;
      expect(message.from).toBe("no-reply@relay.test");
      expect(message.to).toEqual(["dest@example.com"]);
      expect(message.data).toContain("From: Relay <no-reply@relay.test>");
      expect(message.data).toContain("To: dest@example.com");
      expect(message.data).toContain("Reply-To: support@relay.test");
      expect(message.data).toContain("Subject: Hello there");
      expect(message.data).toContain("Message-ID: <");
      expect(message.data).toContain("MIME-Version: 1.0");
      expect(message.data).toContain(
        "Content-Type: text/plain; charset=utf-8",
      );
      expect(message.data).toContain("Content-Transfer-Encoding: base64");
      const decoded = decodeMailBody(message.data);
      expect(decoded).toContain("First line");
      expect(decoded).toContain(".Second line with leading dot");
      const bodyLines = message.data.split("\r\n\r\n")[1]!.split("\r\n");
      for (const line of bodyLines) {
        expect(line.length).toBeLessThanOrEqual(76);
      }
      expect(server.auths.length).toBe(1);
      expect(server.auths[0]).toEqual({
        mechanism: "PLAIN",
        username: "mailer",
        password: "s3cret-pass",
      });
    } finally {
      await server.stop();
      clearSmtpEnv();
    }
  });

  test("falls back to AUTH LOGIN and fails cleanly when AUTH is absent", async () => {
    const loginServer = new FakeSmtpServer({ authMechanisms: ["LOGIN"] });
    const port = await loginServer.start();
    try {
      configureSmtp(port, { SMTP_USER: "login-user", SMTP_PASS: "login-pass" });
      await smtp.sendMail({
        to: "dest@example.com",
        subject: "Login auth",
        text: "Body",
      });
      expect(loginServer.auths.length).toBe(1);
      expect(loginServer.auths[0]).toEqual({
        mechanism: "LOGIN",
        username: "login-user",
        password: "login-pass",
      });
    } finally {
      await loginServer.stop();
    }

    const noAuthServer = new FakeSmtpServer({ authMechanisms: [] });
    const noAuthPort = await noAuthServer.start();
    try {
      configureSmtp(noAuthPort, { SMTP_USER: "u", SMTP_PASS: "p" });
      await expect(
        smtp.sendMail({
          to: "dest@example.com",
          subject: "No auth",
          text: "Body",
        }),
      ).rejects.toThrow("does not advertise AUTH");
      expect(noAuthServer.messages.length).toBe(0);
    } finally {
      await noAuthServer.stop();
      clearSmtpEnv();
    }
  });

  test("rejects header injection and reports unconfigured SMTP", async () => {
    clearSmtpEnv();
    expect(smtp.isSmtpConfigured()).toBe(false);
    await expect(
      smtp.sendMail({ to: "a@example.com", subject: "x", text: "y" }),
    ).rejects.toThrow("not configured");
    configureSmtp(2525);
    await expect(
      smtp.sendMail({
        to: "a@example.com",
        subject: "Hello\r\nBcc: evil@example.com",
        text: "y",
      }),
    ).rejects.toThrow("Invalid Subject");
    await expect(
      smtp.sendMail({ to: "not-an-email", subject: "x", text: "y" }),
    ).rejects.toThrow("Invalid email address");
  });

  test("sendPasswordResetEmail uses a static subject and includes link", async () => {
    const server = new FakeSmtpServer();
    const port = await server.start();
    try {
      configureSmtp(port);
      await smtp.sendPasswordResetEmail({
        to: "dest@example.com",
        resetUrl: "https://relay.example/reset-password?token=abc123",
        expiresMinutes: 30,
        displayName: "Ada",
      });
      const decoded = decodeMailBody(server.messages[0]!.data);
      expect(server.messages[0]!.data).toContain(
        "Subject: Reset your Relay password",
      );
      expect(decoded).toContain("Hi Ada,");
      expect(decoded).toContain(
        "https://relay.example/reset-password?token=abc123",
      );
      expect(decoded).toContain("expires in 30 minutes");
    } finally {
      await server.stop();
      clearSmtpEnv();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Password reset                                                             */
/* -------------------------------------------------------------------------- */

describe("Password reset", () => {
  test("forgot-password is unavailable when SMTP is unconfigured", async () => {
    await createUser("nosmtp@example.com");
    const page = await app.request("/forgot-password");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("not configured");
    expect(html).toContain('action="/forgot-password"');
    expect(html).toContain("disabled");

    const post = await jsonReq("/forgot-password", "POST", {
      email: "nosmtp@example.com",
    });
    expect(post.status).toBe(503);
    const body = (await post.json()) as any;
    expect(body.error.code).toBe("email_not_configured");
  });

  test("forgot-password returns generic 202 for unknown/disabled accounts and sends nothing", async () => {
    const server = new FakeSmtpServer();
    const port = await server.start();
    try {
      configureSmtp(port);
      const unknown = await jsonReq("/forgot-password", "POST", {
        email: "nobody@example.com",
      });
      expect(unknown.status).toBe(202);
      const unknownBody = (await unknown.json()) as any;
      expect(unknownBody.ok).toBe(true);
      expect(unknownBody.status).toBe("accepted");
      expect(unknownBody.message).toContain("If an account exists");

      const disabledUser = await createUser("disabled@example.com");
      const disable = await adminPatch(`/admin/users/${disabledUser.id}`, {
        status: "disabled",
      });
      expect(disable.status).toBe(200);
      const disabled = await jsonReq("/forgot-password", "POST", {
        email: "disabled@example.com",
      });
      expect(disabled.status).toBe(202);
      expect(server.messages.length).toBe(0);
      const rows = db
        .query("SELECT COUNT(*) AS c FROM password_reset_tokens")
        .get() as any;
      expect(Number(rows.c)).toBe(0);

      const invalid = await jsonReq("/forgot-password", "POST", {
        email: "not-an-email",
      });
      expect(invalid.status).toBe(400);
      expect(((await invalid.json()) as any).error.code).toBe("invalid_email");
    } finally {
      await server.stop();
      clearSmtpEnv();
    }
  });

  test("full reset flow: emailed single-use link, password change, revocation, no token in audit", async () => {
    const server = new FakeSmtpServer();
    const port = await server.start();
    try {
      configureSmtp(port);
      const user = await createUser("reset@example.com", "oldpassword123");
      const oldLogin = await login("reset@example.com", "oldpassword123");
      expect(oldLogin.status).toBe(200);
      const oldSession = sessionTokenFrom(oldLogin);
      expect(oldSession).toBeTruthy();

      // Seed an OIDC refresh token to confirm the reset revokes grants.
      dbm.insertRefreshTokenRow({
        token_hash: hashToken("refresh-seed-token"),
        family_id: "family-1",
        client_id: "client-1",
        user_id: user.id,
        scope: "openid offline_access",
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        family_expires_at: new Date(Date.now() + 3600_000).toISOString(),
      });

      const forgot = await jsonReq("/forgot-password", "POST", {
        email: "reset@example.com",
      });
      expect(forgot.status).toBe(202);
      expect(server.messages.length).toBe(1);
      const mail = server.messages[0]!;
      expect(mail.to).toEqual(["reset@example.com"]);
      expect(mail.data).toContain("Subject: Reset your Relay password");
      const text = decodeMailBody(mail.data);
      const match = /\/reset-password\?token=([^\s]+)/.exec(text);
      expect(match).not.toBeNull();
      const token = decodeURIComponent(match![1]!);
      expect(token.startsWith("relay-reset-")).toBe(true);

      // Audit must not contain the token or reset URL.
      const auditRows = store.queryAudit({
        event: "oidc.password_reset.request",
        limit: 20,
      });
      expect(auditRows.length).toBeGreaterThan(0);
      expect(JSON.stringify(auditRows)).not.toContain(token);
      expect(JSON.stringify(auditRows)).not.toContain("reset-password?token");

      // Token is stored hashed only.
      const stored = dbm.getPasswordResetTokenRowByHash(hashToken(token));
      expect(stored).not.toBeNull();
      expect(stored!.token_hash).not.toBe(token);

      const getValid = await app.request(
        `/reset-password?token=${encodeURIComponent(token)}`,
      );
      expect(getValid.status).toBe(200);
      const html = await getValid.text();
      expect(html).toContain("reset@example.com");
      expect(html).toContain('name="token"');
      expect(html).toContain('name="confirm_password"');

      // Mismatched confirmation is rejected without consuming the token.
      const mismatch = await jsonReq("/reset-password", "POST", {
        token,
        password: "newpassword123",
        confirm_password: "different123",
      });
      expect(mismatch.status).toBe(400);
      expect(((await mismatch.json()) as any).error.code).toBe(
        "password_mismatch",
      );

      const reset = await jsonReq("/reset-password", "POST", {
        token,
        password: "newpassword123",
        confirm_password: "newpassword123",
      });
      expect(reset.status).toBe(200);
      const resetBody = (await reset.json()) as any;
      expect(resetBody.ok).toBe(true);
      expect(resetBody.message).toContain("Password updated");

      // Old password fails; new password succeeds.
      const oldLoginAfter = await login("reset@example.com", "oldpassword123");
      expect(oldLoginAfter.status).toBe(401);
      const newLogin = await login("reset@example.com", "newpassword123");
      expect(newLogin.status).toBe(200);
      expect(sessionTokenFrom(newLogin)).toBeTruthy();

      // Pre-reset session and refresh token are gone.
      const oldAccount = await app.request("/account", {
        headers: { ...cookieHeader(oldSession), accept: "application/json" },
      });
      expect(oldAccount.status).toBe(401);
      expect(
        dbm.getRefreshTokenRow(hashToken("refresh-seed-token")),
      ).toBeNull();

      // Single-use: reusing the token fails.
      const reuse = await jsonReq("/reset-password", "POST", {
        token,
        password: "anotherpassword123",
        confirm_password: "anotherpassword123",
      });
      expect(reuse.status).toBe(400);
      expect(((await reuse.json()) as any).error.code).toBe("invalid_token");

      const auditComplete = store.queryAudit({
        event: "oidc.password_reset.complete",
        limit: 20,
      });
      expect(auditComplete.length).toBeGreaterThan(0);
      expect(JSON.stringify(auditComplete)).not.toContain(token);
    } finally {
      await server.stop();
      clearSmtpEnv();
    }
  });

  test("invalid and expired reset tokens are rejected", async () => {
    const server = new FakeSmtpServer();
    const port = await server.start();
    try {
      configureSmtp(port);
      await createUser("expire@example.com");
      const invalidGet = await app.request("/reset-password?token=relay-reset-bogus");
      expect(invalidGet.status).toBe(400);
      const invalidHtml = await invalidGet.text();
      expect(invalidHtml).toContain("invalid");
      expect(invalidHtml).toContain("/forgot-password");

      await jsonReq("/forgot-password", "POST", {
        email: "expire@example.com",
      });
      const text = decodeMailBody(server.messages[0]!.data);
      const token = decodeURIComponent(
        /\/reset-password\?token=([^\s]+)/.exec(text)![1]!,
      );
      db.run(
        "UPDATE password_reset_tokens SET expires_at = ? WHERE token_hash = ?",
        [new Date(Date.now() - 60_000).toISOString(), hashToken(token)],
      );
      const expiredGet = await app.request(
        `/reset-password?token=${encodeURIComponent(token)}`,
      );
      expect(expiredGet.status).toBe(400);
      const expiredPost = await jsonReq("/reset-password", "POST", {
        token,
        password: "newpassword123",
        confirm_password: "newpassword123",
      });
      expect(expiredPost.status).toBe(400);
      expect(((await expiredPost.json()) as any).error.code).toBe(
        "invalid_token",
      );

      const shortPassword = await jsonReq("/reset-password", "POST", {
        token,
        password: "short",
        confirm_password: "short",
      });
      expect(shortPassword.status).toBe(400);
      expect(((await shortPassword.json()) as any).error.code).toBe(
        "invalid_password",
      );
    } finally {
      await server.stop();
      clearSmtpEnv();
    }
  });

  test("password reset keeps two-factor authentication enabled", async () => {
    const server = new FakeSmtpServer();
    const port = await server.start();
    try {
      configureSmtp(port);
      const enabled = await setupTwoFactor("twofa-reset@example.com", "oldpassword123");
      await jsonReq("/forgot-password", "POST", {
        email: "twofa-reset@example.com",
      });
      const text = decodeMailBody(server.messages[0]!.data);
      const token = decodeURIComponent(
        /\/reset-password\?token=([^\s]+)/.exec(text)![1]!,
      );
      const reset = await jsonReq("/reset-password", "POST", {
        token,
        password: "newpassword123",
        confirm_password: "newpassword123",
      });
      expect(reset.status).toBe(200);
      const row = dbm.getUserRowById(enabled.user.id)!;
      expect(row.totp_enabled).toBe(1);
      expect(row.totp_secret).toBeTruthy();
      expect(row.totp_secret!.startsWith("enc:v1:")).toBe(true);
      const afterLogin = await login("twofa-reset@example.com", "newpassword123");
      expect(afterLogin.status).toBe(200);
      const afterBody = (await afterLogin.json()) as any;
      expect(afterBody.status).toBe("2fa_required");
      expect(afterBody.requires_2fa).toBe(true);
    } finally {
      await server.stop();
      clearSmtpEnv();
    }
  });

  test("admin password change clears pending reset tokens", async () => {
    const server = new FakeSmtpServer();
    const port = await server.start();
    try {
      configureSmtp(port);
      const user = await createUser("adminclear@example.com");
      await jsonReq("/forgot-password", "POST", {
        email: "adminclear@example.com",
      });
      const before = db
        .query("SELECT COUNT(*) AS c FROM password_reset_tokens WHERE user_id = ?")
        .get(user.id) as any;
      expect(Number(before.c)).toBe(1);
      const patch = await adminPatch(`/admin/users/${user.id}`, {
        password: "changedbyadmin123",
      });
      expect(patch.status).toBe(200);
      const after = db
        .query("SELECT COUNT(*) AS c FROM password_reset_tokens WHERE user_id = ?")
        .get(user.id) as any;
      expect(Number(after.c)).toBe(0);
    } finally {
      await server.stop();
      clearSmtpEnv();
    }
  });

  test("forgot-password is rate limited per IP", async () => {
    for (let i = 0; i < 5; i++) {
      const res = await jsonReq("/forgot-password", "POST", {
        email: "ratelimit@example.com",
      });
      expect(res.status).toBe(503);
    }
    const limited = await jsonReq("/forgot-password", "POST", {
      email: "ratelimit@example.com",
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
    expect(((await limited.json()) as any).error.code).toBe("rate_limited");
  });
});

/* -------------------------------------------------------------------------- */
/* Two-factor authentication                                                  */
/* -------------------------------------------------------------------------- */

describe("Two-factor authentication", () => {
  test("setup stores encrypted secrets, enables 2FA, and returns recovery codes once", async () => {
    const user = await createUser("setup@example.com");
    const loginRes = await login("setup@example.com");
    expect(loginRes.status).toBe(200);
    const session = sessionTokenFrom(loginRes);
    const cookie = cookieHeader(session);

    const setupRes = await app.request("/account/2fa/setup", {
      headers: { ...cookie, accept: "application/json" },
    });
    expect(setupRes.status).toBe(200);
    const setup = (await setupRes.json()) as any;
    expect(setup.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(setup.otpauth_uri).toContain("otpauth://totp/Relay:setup%40example.com");
    expect(setup.otpauth_uri).toContain(`secret=${setup.secret}`);
    let row = dbm.getUserRowById(user.id)!;
    expect(row.totp_enabled).toBe(0);
    expect(row.totp_pending_secret).toBeTruthy();
    expect(row.totp_pending_secret!.startsWith("enc:v1:")).toBe(true);
    expect(row.totp_pending_secret).not.toBe(setup.secret);

    const getSetupHtml = await app.request("/account/2fa/setup", {
      headers: cookie,
    });
    expect(getSetupHtml.status).toBe(200);
    const setupHtml = await getSetupHtml.text();
    expect(setupHtml).toContain("Manual setup key");
    expect(setupHtml).toMatch(/<div class="code-box" aria-label="Manual setup key">[A-Z2-7]{32}<\/div>/);
    expect(setupHtml).toContain("Authenticator URI");

    const validNow = totpCodeAtStep(setup.secret, currentStep());
    const wrongNow = String((Number(validNow) + 1) % 1_000_000).padStart(
      6,
      "0",
    );
    const wrong = await jsonReq(
      "/account/2fa/setup",
      "POST",
      { code: wrongNow },
      cookie,
    );
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as any).error.code).toBe("invalid_code");

    // Re-run setup for a fresh deterministic enable.
    const setup2Res = await app.request("/account/2fa/setup", {
      headers: { ...cookie, accept: "application/json" },
    });
    const setup2 = (await setup2Res.json()) as any;
    const code = totpCodeAtStep(setup2.secret, currentStep());
    const enable = await jsonReq(
      "/account/2fa/setup",
      "POST",
      { code },
      cookie,
    );
    expect(enable.status).toBe(200);
    const enabled = (await enable.json()) as any;
    expect(enabled.ok).toBe(true);
    expect(enabled.two_factor_enabled).toBe(true);
    expect(enabled.recovery_codes.length).toBe(10);
    for (const recovery of enabled.recovery_codes) {
      expect(recovery).toMatch(
        /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/,
      );
    }

    row = dbm.getUserRowById(user.id)!;
    expect(row.totp_enabled).toBe(1);
    expect(row.totp_pending_secret).toBeNull();
    expect(row.totp_secret).toBeTruthy();
    expect(row.totp_secret!.startsWith("enc:v1:")).toBe(true);
    expect(row.totp_secret).not.toBe(setup2.secret);
    expect(row.totp_enabled_at).toBeTruthy();
    const recoveryRows = db
      .query("SELECT * FROM user_recovery_codes WHERE user_id = ?")
      .all(user.id) as any[];
    expect(recoveryRows.length).toBe(10);
    expect(JSON.stringify(recoveryRows)).not.toContain(
      enabled.recovery_codes[0],
    );

    const accountJson = await app.request("/account", {
      headers: { ...cookie, accept: "application/json" },
    });
    expect(accountJson.status).toBe(200);
    const accountBody = (await accountJson.json()) as any;
    expect(accountBody.user.two_factor_enabled).toBe(true);
    expect(JSON.stringify(accountBody)).not.toContain(setup2.secret);
    expect(JSON.stringify(accountBody)).not.toContain("totp_secret");
    expect(JSON.stringify(accountBody)).not.toContain("totp_secret");
    expect(JSON.stringify(accountBody)).not.toContain(enabled.recovery_codes[0]);

    const accountHtml = await app.request("/account", { headers: cookie });
    expect(accountHtml.status).toBe(200);
    const accountText = await accountHtml.text();
    expect(accountText).toContain("Two-factor authentication is <strong>enabled</strong>");
    expect(accountText).toContain('action="/account/2fa/disable"');
    expect(accountText).not.toContain(setup2.secret);

    const already = await app.request("/account/2fa/setup", {
      headers: { ...cookie, accept: "application/json" },
    });
    expect(already.status).toBe(409);
    expect(((await already.json()) as any).error.code).toBe("already_enabled");

    const adminView = await adminGet(`/admin/users/${user.id}`);
    expect(adminView.status).toBe(200);
    const adminBody = (await adminView.json()) as any;
    expect(adminBody.user.two_factor_enabled).toBe(true);
    expect(JSON.stringify(adminBody)).not.toContain("totp");
    expect(JSON.stringify(adminBody)).not.toContain(enabled.recovery_codes[0]);
  });

  test("login requires a valid second factor, rejects replay, and accepts single-use recovery codes", async () => {
    const enabled = await setupTwoFactor("login2fa@example.com");
    const start = await startTwoFactorLogin("login2fa@example.com");
    expect(start.body.ok).toBe(true);
    expect(start.body.status).toBe("2fa_required");
    expect(start.body.requires_2fa).toBe(true);
    expect(start.sessionToken).toBe("");
    expect(start.challengeToken).toBeTruthy();
    const challengeHeader = cookieHeader(
      start.challengeToken,
      "relay_2fa_challenge",
    );

    const page = await app.request("/login/2fa", { headers: challengeHeader });
    expect(page.status).toBe(200);
    const pageHtml = await page.text();
    expect(pageHtml).toContain("Two-factor verification");
    expect(pageHtml).toContain("login2fa@example.com");

    // Wrong code does not issue a session.
    const wrongCode = totpCodeAtStep(
      enabled.secret,
      currentStep() + 5,
    );
    const wrong = await jsonReq(
      "/login/2fa",
      "POST",
      { code: wrongCode },
      challengeHeader,
    );
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as any).error.code).toBe("invalid_code");
    expect(sessionTokenFrom(wrong)).toBe("");

    // Correct code issues a session.
    const step = currentStep() + 1;
    const validCode = totpCodeAtStep(enabled.secret, step);
    const ok = await jsonReq(
      "/login/2fa",
      "POST",
      { code: validCode },
      challengeHeader,
    );
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as any;
    expect(okBody.ok).toBe(true);
    expect(okBody.user.two_factor_enabled).toBe(true);
    const session = sessionTokenFrom(ok);
    expect(session).toBeTruthy();
    const auditLogin = store.queryAudit({ event: "oidc.login", limit: 20 });
    expect(
      auditLogin.some(
        (event) => event.outcome === "success" && event.detail === "2fa",
      ),
    ).toBe(true);

    // Replaying the same TOTP code with a fresh challenge is rejected.
    const replayStart = await startTwoFactorLogin("login2fa@example.com");
    const replay = await jsonReq(
      "/login/2fa",
      "POST",
      { code: validCode },
      cookieHeader(replayStart.challengeToken, "relay_2fa_challenge"),
    );
    expect(replay.status).toBe(401);
    expect(sessionTokenFrom(replay)).toBe("");

    // Recovery code works once, even with lowercase/no-hyphen input.
    const recoveryStart = await startTwoFactorLogin("login2fa@example.com");
    const recoveryCode = enabled.recoveryCodes[0]!
      .toLowerCase()
      .replace(/-/g, "");
    const recoveryOk = await jsonReq(
      "/login/2fa",
      "POST",
      { code: recoveryCode },
      cookieHeader(recoveryStart.challengeToken, "relay_2fa_challenge"),
    );
    expect(recoveryOk.status).toBe(200);
    expect(sessionTokenFrom(recoveryOk)).toBeTruthy();

    const reuseStart = await startTwoFactorLogin("login2fa@example.com");
    const recoveryReuse = await jsonReq(
      "/login/2fa",
      "POST",
      { code: enabled.recoveryCodes[0]! },
      cookieHeader(reuseStart.challengeToken, "relay_2fa_challenge"),
    );
    expect(recoveryReuse.status).toBe(401);
    expect(sessionTokenFrom(recoveryReuse)).toBe("");

    const secondStart = await startTwoFactorLogin("login2fa@example.com");
    const secondRecovery = await jsonReq(
      "/login/2fa",
      "POST",
      { recovery_code: enabled.recoveryCodes[1]! },
      cookieHeader(secondStart.challengeToken, "relay_2fa_challenge"),
    );
    expect(secondRecovery.status).toBe(200);
  });

  test("challenges expire and lock out after five failed attempts", async () => {
    const enabled = await setupTwoFactor("lockout@example.com");
    const start = await startTwoFactorLogin("lockout@example.com");
    const challengeHeader = cookieHeader(
      start.challengeToken,
      "relay_2fa_challenge",
    );
    const wrongCode = totpCodeAtStep(enabled.secret, currentStep() + 5);
    for (let i = 0; i < 5; i++) {
      const attempt = await jsonReq(
        "/login/2fa",
        "POST",
        { code: wrongCode },
        challengeHeader,
      );
      expect(attempt.status).toBe(401);
      expect(((await attempt.json()) as any).error.code).toBe("invalid_code");
    }
    const count = db
      .query("SELECT COUNT(*) AS c FROM two_factor_challenges")
      .get() as any;
    expect(Number(count.c)).toBe(0);
    const afterLockout = await jsonReq(
      "/login/2fa",
      "POST",
      { code: wrongCode },
      challengeHeader,
    );
    expect(afterLockout.status).toBe(401);
    expect(((await afterLockout.json()) as any).error.code).toBe(
      "challenge_expired",
    );

    // Expired challenge row is rejected and removed.
    const start2 = await startTwoFactorLogin("lockout@example.com");
    db.run(
      "UPDATE two_factor_challenges SET expires_at = ? WHERE token_hash = ?",
      [
        new Date(Date.now() - 60_000).toISOString(),
        hashToken(start2.challengeToken),
      ],
    );
    const expired = await jsonReq(
      "/login/2fa",
      "POST",
      { code: wrongCode },
      cookieHeader(start2.challengeToken, "relay_2fa_challenge"),
    );
    expect(expired.status).toBe(401);
    expect(((await expired.json()) as any).error.code).toBe(
      "challenge_expired",
    );
  });

  test("disable and regenerate recovery codes require the password", async () => {
    const enabled = await setupTwoFactor("manage@example.com");
    const cookie = enabled.cookie;

    const wrongDisable = await jsonReq(
      "/account/2fa/disable",
      "POST",
      { password: "wrongpassword" },
      cookie,
    );
    expect(wrongDisable.status).toBe(400);
    expect(((await wrongDisable.json()) as any).error.code).toBe(
      "invalid_password",
    );

    const wrongRegen = await jsonReq(
      "/account/2fa/recovery-codes",
      "POST",
      { password: "wrongpassword" },
      cookie,
    );
    expect(wrongRegen.status).toBe(400);
    expect(((await wrongRegen.json()) as any).error.code).toBe(
      "invalid_password",
    );

    const regen = await jsonReq(
      "/account/2fa/recovery-codes",
      "POST",
      { password: "password123" },
      cookie,
    );
    expect(regen.status).toBe(200);
    const regenBody = (await regen.json()) as any;
    expect(regenBody.recovery_codes.length).toBe(10);
    expect(regenBody.recovery_codes).not.toContain(enabled.recoveryCodes[0]);

    // Old recovery code no longer works.
    const oldStart = await startTwoFactorLogin("manage@example.com");
    const oldAttempt = await jsonReq(
      "/login/2fa",
      "POST",
      { code: enabled.recoveryCodes[0]! },
      cookieHeader(oldStart.challengeToken, "relay_2fa_challenge"),
    );
    expect(oldAttempt.status).toBe(401);

    const newStart = await startTwoFactorLogin("manage@example.com");
    const newAttempt = await jsonReq(
      "/login/2fa",
      "POST",
      { code: regenBody.recovery_codes[0]! },
      cookieHeader(newStart.challengeToken, "relay_2fa_challenge"),
    );
    expect(newAttempt.status).toBe(200);
    const freshSession = sessionTokenFrom(newAttempt);
    expect(freshSession).toBeTruthy();

    const disable = await jsonReq(
      "/account/2fa/disable",
      "POST",
      { password: "password123" },
      cookieHeader(freshSession),
    );
    expect(disable.status).toBe(200);
    const disableBody = (await disable.json()) as any;
    expect(disableBody.ok).toBe(true);
    expect(disableBody.two_factor_enabled).toBe(false);
    const row = dbm.getUserRowById(enabled.user.id)!;
    expect(row.totp_enabled).toBe(0);
    expect(row.totp_secret).toBeNull();
    expect(row.totp_pending_secret).toBeNull();
    expect(
      Number(
        (
          db
            .query("SELECT COUNT(*) AS c FROM user_recovery_codes WHERE user_id = ?")
            .get(enabled.user.id) as any
        ).c,
      ),
    ).toBe(0);

    const loginAfter = await login("manage@example.com");
    expect(loginAfter.status).toBe(200);
    const loginBody = (await loginAfter.json()) as any;
    expect(loginBody.ok).toBe(true);
    expect(loginBody.user.two_factor_enabled).toBe(false);
    expect(sessionTokenFrom(loginAfter)).toBeTruthy();
  });

  test("admin can reset a user's two-factor authentication", async () => {
    const enabled = await setupTwoFactor("adminreset@example.com");
    const reset = await adminDelete(`/admin/users/${enabled.user.id}/2fa`);
    expect(reset.status).toBe(200);
    const body = (await reset.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.user.two_factor_enabled).toBe(false);
    expect(JSON.stringify(body)).not.toContain("totp");
    const row = dbm.getUserRowById(enabled.user.id)!;
    expect(row.totp_enabled).toBe(0);
    expect(row.totp_secret).toBeNull();
    expect(
      Number(
        (
          db
            .query("SELECT COUNT(*) AS c FROM user_recovery_codes WHERE user_id = ?")
            .get(enabled.user.id) as any
        ).c,
      ),
    ).toBe(0);
    expect(
      Number(
        (
          db
            .query("SELECT COUNT(*) AS c FROM two_factor_challenges WHERE user_id = ?")
            .get(enabled.user.id) as any
        ).c,
      ),
    ).toBe(0);
    const audit = store.queryAudit({ event: "oidc.user.2fa_reset", limit: 10 });
    expect(audit.length).toBeGreaterThan(0);
    expect(audit[0]!.outcome).toBe("success");

    const loginAfter = await login("adminreset@example.com");
    expect(loginAfter.status).toBe(200);
    expect(((await loginAfter.json()) as any).user.two_factor_enabled).toBe(
      false,
    );

    const missing = await adminDelete(`/admin/users/does-not-exist/2fa`);
    expect(missing.status).toBe(404);
  });

  test("account 2FA routes require a session and enabled 2FA where appropriate", async () => {
    const unauthorized = await jsonReq("/account/2fa/setup", "GET");
    expect(unauthorized.status).toBe(401);
    const unauthorizedDisable = await jsonReq("/account/2fa/disable", "POST", {
      password: "password123",
    });
    expect(unauthorizedDisable.status).toBe(401);

    const user = await createUser("plain@example.com");
    const loginRes = await login("plain@example.com");
    expect(loginRes.status).toBe(200);
    const cookie = cookieHeader(sessionTokenFrom(loginRes));
    const regen = await jsonReq(
      "/account/2fa/recovery-codes",
      "POST",
      { password: "password123" },
      cookie,
    );
    expect(regen.status).toBe(400);
    expect(((await regen.json()) as any).error.code).toBe(
      "two_factor_disabled",
    );
    const account = await app.request("/account", { headers: cookie });
    expect(account.status).toBe(200);
    const html = await account.text();
    expect(html).toContain("Two-factor authentication is <strong>disabled</strong>");
    expect(html).toContain('href="/account/2fa/setup"');
    expect(user.two_factor_enabled).toBe(false);
  });
});
