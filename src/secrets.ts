import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

const PREFIX = "enc:v1:";
const MAX_DECRYPT_CACHE = 256;

let cachedRawKey: string | null = null;
let cachedDerivedKey: Buffer | null = null;
let decryptFailureWarned = false;
const decryptCache = new Map<string, string>();

function warnDecryptFailure(): void {
  if (decryptFailureWarned) return;
  decryptFailureWarned = true;
  console.error(
    "[router] failed to decrypt stored provider key — check ROUTER_ENCRYPTION_KEY; re-enter the credential in the dashboard",
  );
}

function rawKey(): string | null {
  const raw = (process.env.ROUTER_ENCRYPTION_KEY || "").trim();
  return raw || null;
}

export function encryptionEnabled(): boolean {
  return rawKey() !== null;
}

/** Alias for callers that describe key availability rather than encryption state. */
export function encryptionAvailable(): boolean {
  return encryptionEnabled();
}

/** Derive a 32-byte AES key from ROUTER_ENCRYPTION_KEY (cached). */
function deriveKey(): Buffer | null {
  const raw = rawKey();
  if (!raw) return null;
  if (cachedDerivedKey && cachedRawKey === raw) return cachedDerivedKey;
  cachedRawKey = raw;
  cachedDerivedKey = createHash("sha256").update(raw).digest();
  decryptCache.clear();
  return cachedDerivedKey;
}

export function isEncrypted(value: string): boolean {
  return typeof value === "string" && value.startsWith(PREFIX);
}

/** Descriptive alias used by startup/status diagnostics. */
export function isEncryptedSecretString(value: string): boolean {
  return isEncrypted(value);
}

/**
 * Encrypt a provider key with AES-256-GCM. Returns plaintext unchanged when no
 * ROUTER_ENCRYPTION_KEY is configured (so upgrades are non-breaking).
 */
export function encryptSecret(plain: string): string {
  if (!plain || isEncrypted(plain)) return plain;
  const key = deriveKey();
  if (!key) return plain;

  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([iv, tag, encrypted]).toString("base64");
}

/**
 * Decrypt a stored provider key. Plaintext values pass through unchanged.
 * Encrypted values that cannot be decrypted (missing/wrong key or corrupt
 * ciphertext) yield "" — never the ciphertext, which would be sent as a bearer
 * token upstream.
 */
export function decryptSecret(value: string): string {
  if (!isEncrypted(value)) return value;

  const cached = decryptCache.get(value);
  if (cached !== undefined) return cached;

  const key = deriveKey();
  if (!key) {
    warnDecryptFailure();
    return "";
  }

  try {
    const buf = Buffer.from(value.slice(PREFIX.length), "base64");
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const data = buf.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString(
      "utf8",
    );
    if (decryptCache.size >= MAX_DECRYPT_CACHE) decryptCache.clear();
    decryptCache.set(value, plain);
    return plain;
  } catch {
    warnDecryptFailure();
    return "";
  }
}

/** Masked hint for the UI, computed from the decrypted key. */
export function secretHint(value: string): string {
  if (!value) return "";
  if (isEncrypted(value)) {
    const plain = decryptSecret(value);
    return plain ? `••••${plain.slice(-4)}` : "••••(unreadable)";
  }
  return `••••${value.slice(-4)}`;
}
