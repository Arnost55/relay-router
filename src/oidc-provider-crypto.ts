/**
 * Cryptographic helpers for Relay's built-in OpenID Connect Provider.
 *
 * Everything here is self-contained: base64url helpers, SHA-256 token hashing,
 * Argon2id password hashing (via Bun.password), and ES256 (ECDSA P-256) JWT
 * signing/verification using WebCrypto. No Node-specific crypto is required
 * beyond Bun's built-ins.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64urlEncodeString(value: string): string {
  return base64url(textEncoder.encode(value));
}

export function base64urlDecode(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded =
    normalized.length % 4 === 0
      ? normalized
      : normalized + "=".repeat(4 - (normalized.length % 4));
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function base64urlDecodeString(input: string): string {
  return textDecoder.decode(base64urlDecode(input));
}

export function sha256Hex(input: string): string {
  return new Bun.CryptoHasher("sha256").update(input).digest("hex");
}

export function hashToken(token: string): string {
  return sha256Hex(token);
}

export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function randomToken(bytes = 32): string {
  return base64url(randomBytes(bytes));
}

/** Constant-time-ish comparison for short secrets/hashes. */
export function safeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export async function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, { algorithm: "argon2id" });
}

export async function verifyPassword(
  password: string,
  hash: string,
): Promise<boolean> {
  try {
    return await Bun.password.verify(password, hash);
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* ES256 JWT                                                                  */
/* -------------------------------------------------------------------------- */

export interface Es256SigningMaterial {
  kid: string;
  publicJwk: Record<string, unknown>;
  privateJwk: Record<string, unknown>;
}

export async function generateEs256Key(): Promise<Es256SigningMaterial> {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicJwk = (await crypto.subtle.exportKey(
    "jwk",
    pair.publicKey,
  )) as Record<string, unknown>;
  const privateJwk = (await crypto.subtle.exportKey(
    "jwk",
    pair.privateKey,
  )) as Record<string, unknown>;

  const publicCore = {
    kty: publicJwk.kty,
    crv: publicJwk.crv,
    x: publicJwk.x,
    y: publicJwk.y,
  };
  const privateCore = {
    kty: privateJwk.kty,
    crv: privateJwk.crv,
    x: privateJwk.x,
    y: privateJwk.y,
    d: privateJwk.d,
  };
  const kid = sha256Hex(`${publicCore.x}.${publicCore.y}`).slice(0, 16);
  return {
    kid,
    publicJwk: { ...publicCore, kid, use: "sig", alg: "ES256" },
    privateJwk: privateCore,
  };
}

export async function importEs256PrivateKey(
  jwk: Record<string, unknown>,
): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    {
      kty: jwk.kty ?? "EC",
      crv: jwk.crv ?? "P-256",
      x: jwk.x,
      y: jwk.y,
      d: jwk.d,
      ext: true,
    } as any,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
}

export async function importEs256PublicKey(
  jwk: Record<string, unknown>,
): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    {
      kty: jwk.kty ?? "EC",
      crv: jwk.crv ?? "P-256",
      x: jwk.x,
      y: jwk.y,
      ext: true,
    } as any,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
}

export async function signEs256Jwt(
  payload: Record<string, unknown>,
  privateKey: CryptoKey,
  kid: string,
): Promise<string> {
  const header = { alg: "ES256", typ: "JWT", kid };
  const signingInput = `${base64urlEncodeString(
    JSON.stringify(header),
  )}.${base64urlEncodeString(JSON.stringify(payload))}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    textEncoder.encode(signingInput),
  );
  return `${signingInput}.${base64url(new Uint8Array(signature))}`;
}

export interface DecodedJwt {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signingInput: string;
  signature: Uint8Array;
}

export function decodeJwt(token: string): DecodedJwt {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error("malformed JWT");
  }
  let header: unknown;
  let payload: unknown;
  try {
    header = JSON.parse(base64urlDecodeString(parts[0]));
    payload = JSON.parse(base64urlDecodeString(parts[1]));
  } catch {
    throw new Error("malformed JWT");
  }
  if (
    !header ||
    typeof header !== "object" ||
    Array.isArray(header) ||
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    throw new Error("malformed JWT");
  }
  return {
    header: header as Record<string, unknown>,
    payload: payload as Record<string, unknown>,
    signingInput: `${parts[0]}.${parts[1]}`,
    signature: base64urlDecode(parts[2]),
  };
}

export async function verifyEs256JwtSignature(
  decoded: DecodedJwt,
  publicKey: CryptoKey,
): Promise<boolean> {
  try {
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      decoded.signature as any,
      textEncoder.encode(decoded.signingInput) as any,
    );
  } catch {
    return false;
  }
}
