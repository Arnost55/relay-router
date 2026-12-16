/**
 * Minimal dependency-free SMTP client for Relay transactional email
 * (currently password-reset links).
 *
 * Uses only Node's `net`/`tls` sockets from Bun. Configuration is read from
 * `process.env` at call time so tests can override it per case. Credentials
 * are never logged or included in thrown error messages.
 */

import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { createConnection, isIP, type Socket } from "node:net";

export class SmtpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SmtpError";
  }
}

type SmtpTlsMode = "starttls" | "tls" | "none";

export interface SmtpConfig {
  host: string;
  port: number;
  tlsMode: SmtpTlsMode;
  user: string;
  pass: string;
  from: string;
  replyTo: string | null;
  timeoutMs: number;
  rejectUnauthorized: boolean;
}

export function isSmtpConfigured(): boolean {
  return Boolean((process.env.SMTP_HOST || "").trim());
}

function parseTlsMode(): SmtpTlsMode {
  const raw = (process.env.SMTP_TLS || "").trim().toLowerCase();
  if (raw === "tls" || raw === "starttls" || raw === "none") return raw;
  const secure = (process.env.SMTP_SECURE || "").trim().toLowerCase();
  if (secure === "true" || secure === "1") return "tls";
  return "starttls";
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.trunc(value);
}

export function getSmtpConfig(): SmtpConfig {
  const host = (process.env.SMTP_HOST || "").trim();
  const tlsMode = parseTlsMode();
  const defaultPort = tlsMode === "tls" ? 465 : 587;
  const rawPort = parsePositiveInt(process.env.SMTP_PORT, defaultPort);
  const port = rawPort >= 1 && rawPort <= 65535 ? rawPort : defaultPort;
  const timeoutMs = parsePositiveInt(process.env.SMTP_TIMEOUT_MS, 15000);
  const rejectRaw = (process.env.SMTP_REJECT_UNAUTHORIZED || "")
    .trim()
    .toLowerCase();
  return {
    host,
    port,
    tlsMode,
    user: (process.env.SMTP_USER || "").trim(),
    pass: process.env.SMTP_PASS || "",
    from: (process.env.SMTP_FROM || "").trim() || "Relay <no-reply@localhost>",
    replyTo: (process.env.SMTP_REPLY_TO || "").trim() || null,
    timeoutMs: Math.min(Math.max(timeoutMs, 1000), 120000),
    rejectUnauthorized: rejectRaw !== "false",
  };
}

/* -------------------------------------------------------------------------- */
/* Validation + message building                                              */
/* -------------------------------------------------------------------------- */

const EMAIL_ADDRESS_RE = /^[^\s@<>]+@[^\s@<>]+$/;

function parseMailbox(value: string): { address: string; header: string } {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new SmtpError("Invalid email address");
  }
  const bracketed = /<([^<>]+)>$/.exec(trimmed);
  const address = (bracketed ? bracketed[1]! : trimmed).trim();
  if (!address || /[\s<>]/.test(address) || !EMAIL_ADDRESS_RE.test(address)) {
    throw new SmtpError("Invalid email address");
  }
  return { address, header: trimmed };
}

function assertHeaderValue(name: string, value: string): void {
  if (typeof value !== "string" || /[\r\n\0]/.test(value)) {
    throw new SmtpError(`Invalid ${name} header value`);
  }
}

function wrapBase64(value: string, width = 76): string {
  const encoded = Buffer.from(value, "utf8").toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < encoded.length; i += width) {
    lines.push(encoded.slice(i, i + width));
  }
  return lines.join("\r\n");
}

function buildMessage(input: {
  fromHeader: string;
  toHeader: string;
  replyToHeader: string | null;
  subject: string;
  text: string;
}): string {
  const from = parseMailbox(input.fromHeader);
  const to = parseMailbox(input.toHeader);
  assertHeaderValue("Subject", input.subject);
  if (input.replyToHeader !== null) {
    assertHeaderValue("Reply-To", input.replyToHeader);
    parseMailbox(input.replyToHeader);
  }
  const domain = from.address.split("@")[1] || "relay.local";
  const messageId = `<${crypto.randomUUID()}@${domain.replace(/[^A-Za-z0-9.-]/g, "") || "relay.local"}>`;
  const headers: string[] = [
    `From: ${from.header}`,
    `To: ${to.header}`,
    ...(input.replyToHeader ? [`Reply-To: ${input.replyToHeader}`] : []),
    `Subject: ${input.subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset=utf-8',
    "Content-Transfer-Encoding: base64",
  ];
  return `${headers.join("\r\n")}\r\n\r\n${wrapBase64(input.text)}`;
}

/* -------------------------------------------------------------------------- */
/* Socket protocol                                                            */
/* -------------------------------------------------------------------------- */

type AnySocket = Socket | TLSSocket;

class ReplyReader {
  private buffer = "";
  private lines: string[] = [];
  private waiters: Array<{
    resolve: (line: string) => void;
    reject: (error: Error) => void;
  }> = [];
  private failure: Error | null = null;

  push(chunk: Buffer | string): void {
    this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) break;
      let line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.deliver(line);
    }
  }

  private deliver(line: string): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(line);
    else this.lines.push(line);
  }

  fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) waiter.reject(error);
  }

  readLine(): Promise<string> {
    const queued = this.lines.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  async readReply(): Promise<{ code: number; lines: string[] }> {
    const first = await this.readLine();
    const match = /^(\d{3})([ -])(.*)$/.exec(first);
    if (!match) {
      throw new SmtpError("Malformed SMTP response");
    }
    const code = Number(match[1]);
    const lines = [first];
    if (match[2] === " ") return { code, lines };
    for (;;) {
      const line = await this.readLine();
      lines.push(line);
      const next = /^(\d{3})([ -])(.*)$/.exec(line);
      if (next && Number(next[1]) === code && next[2] === " ") {
        return { code, lines };
      }
    }
  }
}

interface ActiveConnection {
  socket: AnySocket;
  reader: ReplyReader;
}

function connectPlain(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<AnySocket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port });
    const timer = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(new SmtpError("SMTP connection timed out"));
    }, timeoutMs);
    const onConnect = () => {
      cleanup();
      resolve(socket);
    };
    const onError = () => {
      cleanup();
      socket.destroy();
      reject(new SmtpError("Could not connect to SMTP server"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener("connect", onConnect);
      socket.removeListener("error", onError);
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

function connectTls(
  host: string,
  port: number,
  timeoutMs: number,
  rejectUnauthorized: boolean,
): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const options: Record<string, unknown> = {
      host,
      port,
      rejectUnauthorized,
    };
    if (!isIP(host)) options.servername = host;
    const socket = tlsConnect(options as any);
    const timer = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(new SmtpError("SMTP TLS connection timed out"));
    }, timeoutMs);
    const onSecure = () => {
      cleanup();
      resolve(socket);
    };
    const onError = () => {
      cleanup();
      socket.destroy();
      reject(new SmtpError("SMTP TLS connection failed"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener("secureConnect", onSecure);
      socket.removeListener("error", onError);
    };
    socket.once("secureConnect", onSecure);
    socket.once("error", onError);
  });
}

function upgradeTls(
  socket: Socket,
  host: string,
  timeoutMs: number,
  rejectUnauthorized: boolean,
): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const options: Record<string, unknown> = {
      socket,
      rejectUnauthorized,
    };
    if (!isIP(host)) options.servername = host;
    const upgraded = tlsConnect(options as any);
    const timer = setTimeout(() => {
      cleanup();
      upgraded.destroy();
      reject(new SmtpError("SMTP TLS handshake timed out"));
    }, timeoutMs);
    const onSecure = () => {
      cleanup();
      resolve(upgraded);
    };
    const onError = () => {
      cleanup();
      upgraded.destroy();
      reject(new SmtpError("SMTP TLS handshake failed"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      upgraded.removeListener("secureConnect", onSecure);
      upgraded.removeListener("error", onError);
    };
    upgraded.once("secureConnect", onSecure);
    upgraded.once("error", onError);
  });
}

function attachConnection(
  socket: AnySocket,
  timeoutMs: number,
): ActiveConnection {
  const reader = new ReplyReader();
  socket.setTimeout(timeoutMs);
  socket.on("data", (chunk: Buffer | string) => reader.push(chunk));
  socket.on("error", () => reader.fail(new SmtpError("SMTP connection error")));
  socket.on("close", () => reader.fail(new SmtpError("SMTP connection closed")));
  socket.on("timeout", () => {
    reader.fail(new SmtpError("SMTP timeout"));
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
  });
  return { socket, reader };
}

function detachConnection(conn: ActiveConnection): void {
  try {
    // Keep the old socket's error listener attached: after tls.connect({socket})
    // takes over the underlying socket, an unhandled 'error' on it would crash
    // the process during the TLS handshake.
    conn.socket.removeAllListeners("data");
    conn.socket.removeAllListeners("close");
    conn.socket.removeAllListeners("timeout");
    conn.socket.setTimeout(0);
  } catch {
    /* ignore */
  }
}

function parseAuthMechanisms(lines: string[]): string[] {
  const mechanisms: string[] = [];
  for (const line of lines) {
    const text = line.slice(4).trim();
    if (!/^AUTH[=\s]+/i.test(text)) continue;
    const rest = text.replace(/^AUTH[=\s]+/i, "");
    for (const token of rest.split(/\s+/)) {
      const mech = token.trim().toUpperCase();
      if (mech) mechanisms.push(mech);
    }
  }
  return mechanisms;
}

function advertisesStarttls(lines: string[]): boolean {
  return lines.some((line) => {
    const text = line.slice(4).trim();
    return /^STARTTLS(?:\s|$)/i.test(text);
  });
}

async function withConnection<T>(
  config: SmtpConfig,
  action: (
    conn: ActiveConnection,
    send: (
      line: string,
      stage: string,
    ) => Promise<{ code: number; lines: string[] }>,
  ) => Promise<T>,
): Promise<T> {
  let conn: ActiveConnection | null = null;
  let upgradedSocket: TLSSocket | null = null;
  try {
    if (config.tlsMode === "tls") {
      upgradedSocket = await connectTls(
        config.host,
        config.port,
        config.timeoutMs,
        config.rejectUnauthorized,
      );
      conn = attachConnection(upgradedSocket, config.timeoutMs);
    } else {
      const socket = await connectPlain(
        config.host,
        config.port,
        config.timeoutMs,
      );
      conn = attachConnection(socket, config.timeoutMs);
    }

    const send = async (
      line: string,
      stage: string,
    ): Promise<{ code: number; lines: string[] }> => {
      conn!.socket.write(`${line}\r\n`);
      const reply = await conn!.reader.readReply();
      if (reply.code >= 400) {
        throw new SmtpError(`SMTP ${stage} failed (${reply.code})`);
      }
      return reply;
    };

    const banner = await conn.reader.readReply();
    if (banner.code !== 220) {
      throw new SmtpError(`SMTP server rejected connection (${banner.code})`);
    }

    if (config.tlsMode === "starttls") {
      const firstEhlo = await send("EHLO localhost", "EHLO");
      if (!advertisesStarttls(firstEhlo.lines)) {
        throw new SmtpError("SMTP server does not support STARTTLS");
      }
      const starttls = await send("STARTTLS", "STARTTLS");
      if (starttls.code !== 220) {
        throw new SmtpError(`SMTP STARTTLS rejected (${starttls.code})`);
      }
      const plainSocket = conn.socket as Socket;
      detachConnection(conn);
      upgradedSocket = await upgradeTls(
        plainSocket,
        config.host,
        config.timeoutMs,
        config.rejectUnauthorized,
      );
      conn = attachConnection(upgradedSocket, config.timeoutMs);
    }

    const ehlo = await send("EHLO localhost", "EHLO");
    const capabilities = ehlo.lines;

    if (config.user) {
      const mechanisms = parseAuthMechanisms(capabilities);
      if (mechanisms.length === 0) {
        throw new SmtpError("SMTP server does not advertise AUTH");
      }
      if (mechanisms.includes("PLAIN")) {
        const payload = Buffer.from(
          `\0${config.user}\0${config.pass}`,
          "utf8",
        ).toString("base64");
        let reply = await send(`AUTH PLAIN ${payload}`, "authentication");
        if (reply.code === 334) {
          reply = await send(payload, "authentication");
        }
        if (reply.code !== 235) {
          throw new SmtpError("SMTP authentication failed");
        }
      } else if (mechanisms.includes("LOGIN")) {
        const userReply = await send("AUTH LOGIN", "authentication");
        if (userReply.code !== 334) {
          throw new SmtpError("SMTP authentication failed");
        }
        const passwordPrompt = await send(
          Buffer.from(config.user, "utf8").toString("base64"),
          "authentication",
        );
        if (passwordPrompt.code !== 334) {
          throw new SmtpError("SMTP authentication failed");
        }
        const passwordReply = await send(
          Buffer.from(config.pass, "utf8").toString("base64"),
          "authentication",
        );
        if (passwordReply.code !== 235) {
          throw new SmtpError("SMTP authentication failed");
        }
      } else {
        throw new SmtpError(
          "SMTP server does not support a supported authentication mechanism",
        );
      }
    }

    return await action(conn, send);
  } finally {
    if (conn) {
      try {
        conn.socket.destroy();
      } catch {
        /* ignore */
      }
    }
    if (upgradedSocket && upgradedSocket !== conn?.socket) {
      try {
        upgradedSocket.destroy();
      } catch {
        /* ignore */
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                 */
/* -------------------------------------------------------------------------- */

export async function sendMail(input: {
  to: string;
  subject: string;
  text: string;
}): Promise<void> {
  const config = getSmtpConfig();
  if (!config.host) {
    throw new SmtpError("SMTP is not configured");
  }
  const recipient = parseMailbox(input.to);
  const sender = parseMailbox(config.from);
  const message = buildMessage({
    fromHeader: config.from,
    toHeader: input.to,
    replyToHeader: config.replyTo,
    subject: input.subject,
    text: input.text,
  });

  await withConnection(config, async (conn, send) => {
    const mailFrom = await send(`MAIL FROM:<${sender.address}>`, "MAIL FROM");
    if (mailFrom.code !== 250) {
      throw new SmtpError(`SMTP MAIL FROM rejected (${mailFrom.code})`);
    }
    const rcpt = await send(`RCPT TO:<${recipient.address}>`, "RCPT TO");
    if (rcpt.code !== 250 && rcpt.code !== 251) {
      throw new SmtpError(`SMTP RCPT TO rejected (${rcpt.code})`);
    }
    conn.socket.write("DATA\r\n");
    const dataReply = await conn.reader.readReply();
    if (dataReply.code !== 354) {
      throw new SmtpError(`SMTP DATA rejected (${dataReply.code})`);
    }
    const normalized = message.replace(/\r?\n/g, "\r\n");
    const stuffed = normalized
      .split("\r\n")
      .map((line) => (line.startsWith(".") ? `.${line}` : line))
      .join("\r\n");
    conn.socket.write(`${stuffed}\r\n.\r\n`);
    const accepted = await conn.reader.readReply();
    if (accepted.code !== 250) {
      throw new SmtpError(`SMTP message rejected (${accepted.code})`);
    }
    try {
      conn.socket.write("QUIT\r\n");
      await conn.reader.readReply();
    } catch {
      /* QUIT is best-effort */
    }
  });
}

export async function sendPasswordResetEmail(input: {
  to: string;
  resetUrl: string;
  expiresMinutes: number;
  displayName?: string | null;
}): Promise<void> {
  const name = (input.displayName || "")
    .replace(/[\r\n\0]+/g, " ")
    .trim()
    .slice(0, 80);
  const greeting = name ? `Hi ${name},` : "Hello,";
  const minutes = Math.max(1, Math.trunc(input.expiresMinutes));
  const text = [
    greeting,
    "",
    "We received a request to reset the password for your Relay account.",
    "",
    "Reset your password using this link:",
    input.resetUrl,
    "",
    `This link expires in ${minutes} minutes and can be used once.`,
    "If you did not request a password reset, you can safely ignore this email.",
    "",
  ].join("\n");
  await sendMail({
    to: input.to,
    subject: "Reset your Relay password",
    text,
  });
}
