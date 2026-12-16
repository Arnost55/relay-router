/**
 * TOTP (RFC 6238) and recovery-code helpers for Relay's built-in OIDC
 * Provider two-factor authentication.
 *
 * Uses Node's `crypto` HMAC-SHA1 plus the local SHA-256/base64 helpers. No
 * external dependencies. Functions never include secrets in error results.
 */

import { createHmac } from "node:crypto";
import { randomBytes, safeEqual, sha256Hex } from "./oidc-provider-crypto";

export const TWO_FACTOR_COOKIE_NAME = "relay_2fa_challenge";
export const TWO_FACTOR_CHALLENGE_TTL_SEC = 300;
export const TWO_FACTOR_MAX_ATTEMPTS = 5;
export const TOTP_PERIOD_SEC = 30;
export const TOTP_DIGITS = 6;

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32 encode without padding. */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

/** Base32 decode; accepts lowercase, spaces, hyphens and padding. Null on bad input. */
export function base32Decode(input: string): Uint8Array | null {
  if (typeof input !== "string") return null;
  const cleaned = input
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .replace(/=+$/g, "");
  if (!cleaned) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of cleaned) {
    const index = BASE32_ALPHABET.indexOf(ch);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return new Uint8Array(out);
}

/** Generate a fresh 160-bit TOTP secret encoded as base32. */
export function generateTotpSecret(): string {
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  return base32Encode(bytes);
}

export function buildTotpUri(input: {
  secret: string;
  email: string;
  issuer?: string;
}): string {
  const issuer = input.issuer || "Relay";
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(input.email)}`;
  const query = [
    `secret=${encodeURIComponent(input.secret)}`,
    `issuer=${encodeURIComponent(issuer)}`,
    "algorithm=SHA1",
    `digits=${TOTP_DIGITS}`,
    `period=${TOTP_PERIOD_SEC}`,
  ].join("&");
  return `otpauth://totp/${label}?${query}`;
}

function counterBuffer(step: number): Buffer {
  let value = BigInt(Math.max(0, Math.trunc(step)));
  const buf = Buffer.alloc(8);
  for (let i = 7; i >= 0; i--) {
    buf[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return buf;
}

function totpForStep(key: Uint8Array, step: number): string {
  const digest = createHmac("sha1", key)
    .update(counterBuffer(step))
    .digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return String(binary % 1_000_000).padStart(TOTP_DIGITS, "0");
}

export type TotpVerifyResult = { ok: true; step: number } | { ok: false };

/**
 * Verify a 6-digit TOTP code against a base32 secret within +/- `window`
 * 30-second steps of `nowMs`. Returns the matched counter step for replay
 * prevention. Never includes secrets in the result.
 */
export function verifyTotpCode(
  secretBase32: string,
  code: string,
  nowMs: number = Date.now(),
  window = 1,
): TotpVerifyResult {
  const cleaned = String(code ?? "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(cleaned)) return { ok: false };
  const key = base32Decode(secretBase32);
  if (!key || key.length === 0) return { ok: false };
  const counter = Math.floor(nowMs / 1000 / TOTP_PERIOD_SEC);
  const span = Number.isFinite(window) ? Math.max(0, Math.trunc(window)) : 1;
  for (let offset = -span; offset <= span; offset++) {
    const step = counter + offset;
    if (step < 0) continue;
    const expected = totpForStep(key, step);
    if (safeEqual(expected, cleaned)) {
      return { ok: true, step };
    }
  }
  return { ok: false };
}

/** Normalize a recovery code to 16 uppercase base32 characters, or null. */
export function normalizeRecoveryCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.replace(/[\s-]+/g, "").toUpperCase();
  if (!/^[A-Z2-7]{16}$/.test(normalized)) return null;
  return normalized;
}

/** Hash a recovery code for storage; accepts formatted or normalized input. */
export function hashRecoveryCode(code: string): string {
  const normalized = normalizeRecoveryCode(code);
  if (!normalized) {
    throw new Error("invalid recovery code");
  }
  return sha256Hex(`relay-recovery:${normalized}`);
}

/** Generate `count` fresh plaintext recovery codes formatted XXXX-XXXX-XXXX-XXXX. */
export function generateRecoveryCodes(count = 10): string[] {
  const total = Math.max(1, Math.trunc(count));
  const codes: string[] = [];
  const seen = new Set<string>();
  let guard = 0;
  while (codes.length < total && guard < total * 10) {
    guard += 1;
    const body = base32Encode(randomBytes(10));
    if (body.length !== 16) continue;
    if (seen.has(body)) continue;
    seen.add(body);
    codes.push(
      `${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}-${body.slice(12, 16)}`,
    );
  }
  return codes;
}
