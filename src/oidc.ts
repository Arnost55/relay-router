import { getSetting, setSetting } from "./store";
import { decryptSecret, encryptSecret } from "./secrets";

export interface OidcConfig {
  enabled: boolean;
  issuer: string;
  audience: string[];
  clientId: string;
  clientSecret: string;
  groupsClaim: string;
  emailClaim: string;
}

interface OidcStoredConfig {
  issuer?: string;
  audience?: string | string[];
  clientId?: string;
  clientSecret?: string;
  groupsClaim?: string;
  emailClaim?: string;
  enabled?: boolean;
}

export interface OidcClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
  iat?: number;
  nonce?: string;
  [key: string]: unknown;
}

export interface VerifiedOidcToken {
  claims: OidcClaims;
  /**
   * Immutable principal subject used for auth keys, logs, budgets, and
   * attribution. Prefers the Entra `oid` claim when present, otherwise `sub`.
   */
  subject: string;
  groups: string[];
  email: string;
  config: OidcConfig;
}

export interface OidcDiscovery {
  issuer: string;
  jwks_uri: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  userinfo_endpoint?: string;
  end_session_endpoint?: string;
}

interface OidcJwk {
  kty?: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
  [key: string]: unknown;
}

interface JwkSet {
  keys: OidcJwk[];
}

export class OidcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OidcError";
  }
}

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
const CACHE_TTL_MS = 60 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;

const discoveryCache = new Map<string, { value: OidcDiscovery; expires: number }>();
const jwksCache = new Map<string, { value: JwkSet; expires: number }>();
const inflightDiscovery = new Map<string, Promise<OidcDiscovery>>();
const inflightJwks = new Map<string, Promise<JwkSet>>();
const forceRefetchAt = new Map<string, number>();
const cryptoKeyCache = new Map<string, CryptoKey>();
let cachedConfig: OidcConfig | null = null;
const JWKS_REFETCH_COOLDOWN_MS = 30_000;

function envTrim(name: string): string {
  return (process.env[name] || "").trim();
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

/**
 * OIDC endpoints must be absolute http(s) URLs. HTTPS is required everywhere
 * except loopback (used by local IdP test/dev setups); credentials in URLs are
 * never allowed because they could leak in logs/errors.
 */
function assertAllowedOidcUrl(raw: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new OidcError(`${label} is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new OidcError(`${label} must use http or https`);
  }
  if (!parsed.hostname) {
    throw new OidcError(`${label} must include a hostname`);
  }
  if (parsed.username || parsed.password) {
    throw new OidcError(`${label} must not include credentials`);
  }
  if (parsed.protocol !== "https:" && !isLoopbackHostname(parsed.hostname)) {
    throw new OidcError(`${label} must use https`);
  }
  return parsed;
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

function getStoredConfig(): OidcStoredConfig {
  const raw = getSetting<unknown>("oidc_config", {});
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: OidcStoredConfig = {};
  for (const key of [
    "issuer",
    "clientId",
    "clientSecret",
    "groupsClaim",
    "emailClaim",
  ] as const) {
    if (typeof obj[key] === "string") out[key] = (obj[key] as string).trim();
  }
  if (typeof obj.enabled === "boolean") out.enabled = obj.enabled;
  if (typeof obj.audience === "string") out.audience = obj.audience;
  else if (Array.isArray(obj.audience)) {
    out.audience = obj.audience.filter(
      (v): v is string => typeof v === "string",
    );
  }
  return out;
}

export function getOidcConfig(): OidcConfig {
  if (cachedConfig) return cachedConfig;
  const stored = getStoredConfig();
  const issuer = stripTrailingSlash(stored.issuer || envTrim("OIDC_ISSUER"));
  const clientId = stored.clientId || envTrim("OIDC_CLIENT_ID");
  const rawAudience = stored.audience ?? envTrim("OIDC_AUDIENCE");
  const audience = (
    Array.isArray(rawAudience)
      ? rawAudience
      : String(rawAudience || "").split(/[,\s]+/)
  )
    .map((value) => value.trim())
    .filter(Boolean);
  if (!audience.length && clientId) audience.push(clientId);

  const rawSecret = stored.clientSecret || envTrim("OIDC_CLIENT_SECRET");
  const clientSecret = decryptSecret(rawSecret);
  const groupsClaim =
    stored.groupsClaim || envTrim("OIDC_GROUPS_CLAIM") || "groups";
  const emailClaim = stored.emailClaim || envTrim("OIDC_EMAIL_CLAIM") || "email";

  cachedConfig = {
    enabled: stored.enabled !== false && !!issuer && audience.length > 0,
    issuer,
    audience,
    clientId,
    clientSecret,
    groupsClaim,
    emailClaim,
  };
  return cachedConfig;
}

export interface OidcPublicInfo {
  enabled: boolean;
  configured: boolean;
  issuer: string;
  audience: string[];
  clientId: string;
  groupsClaim: string;
  emailClaim: string;
  has_client_secret: boolean;
}

export function oidcPublicInfo(): OidcPublicInfo {
  const cfg = getOidcConfig();
  return {
    enabled: cfg.enabled,
    configured: cfg.enabled,
    issuer: cfg.issuer,
    audience: cfg.audience,
    clientId: cfg.clientId,
    groupsClaim: cfg.groupsClaim,
    emailClaim: cfg.emailClaim,
    has_client_secret: !!cfg.clientSecret,
  };
}

export function saveOidcConfig(input: unknown): OidcConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new OidcError("oidc_config must be an object");
  }
  const obj = input as Record<string, unknown>;
  const next: OidcStoredConfig = { ...getStoredConfig() };

  if ("issuer" in obj) {
    if (typeof obj.issuer !== "string") throw new OidcError("issuer must be a string");
    next.issuer = obj.issuer.trim();
  }
  if ("clientId" in obj) {
    if (typeof obj.clientId !== "string") {
      throw new OidcError("clientId must be a string");
    }
    next.clientId = obj.clientId.trim();
  }
  if ("audience" in obj) {
    if (Array.isArray(obj.audience)) {
      next.audience = obj.audience
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.trim())
        .filter(Boolean);
    } else if (typeof obj.audience === "string") {
      next.audience = obj.audience.trim();
    } else {
      throw new OidcError("audience must be a string or string array");
    }
  }
  if ("groupsClaim" in obj) {
    if (typeof obj.groupsClaim !== "string") {
      throw new OidcError("groupsClaim must be a string");
    }
    next.groupsClaim = obj.groupsClaim.trim();
  }
  if ("emailClaim" in obj) {
    if (typeof obj.emailClaim !== "string") {
      throw new OidcError("emailClaim must be a string");
    }
    next.emailClaim = obj.emailClaim.trim();
  }
  if ("enabled" in obj) {
    if (typeof obj.enabled !== "boolean") {
      throw new OidcError("enabled must be a boolean");
    }
    next.enabled = obj.enabled;
  }
  if ("clientSecret" in obj) {
    if (obj.clientSecret === null) {
      next.clientSecret = "";
    } else if (obj.clientSecret === undefined) {
      // preserve
    } else if (typeof obj.clientSecret === "string") {
      const value = obj.clientSecret.trim();
      // Blank means "leave unchanged"; null clears the secret.
      if (value) next.clientSecret = encryptSecret(value);
    } else {
      throw new OidcError("clientSecret must be a string or null");
    }
  }

  setSetting("oidc_config", next);
  resetOidcCache();
  return getOidcConfig();
}

export function resetOidcCache(): void {
  discoveryCache.clear();
  jwksCache.clear();
  inflightDiscovery.clear();
  inflightJwks.clear();
  forceRefetchAt.clear();
  cryptoKeyCache.clear();
  cachedConfig = null;
}

async function fetchJson(url: string): Promise<unknown> {
  const parsedUrl = assertAllowedOidcUrl(url, "OIDC endpoint");
  let response: Response;
  try {
    response = await fetch(parsedUrl.toString(), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5000),
      // Discovery/JWKS fetches must not follow redirects: a 3xx could point to
      // another origin and break issuer-origin assumptions.
      redirect: "manual",
    });
  } catch {
    throw new OidcError("OIDC provider unreachable");
  }
  if (isRedirectStatus(response.status)) {
    throw new OidcError(
      `OIDC provider returned redirect (HTTP ${response.status}) which is not allowed`,
    );
  }
  if (!response.ok) {
    throw new OidcError(`OIDC provider returned HTTP ${response.status}`);
  }
  try {
    return await response.json();
  } catch {
    throw new OidcError("OIDC provider returned invalid JSON");
  }
}

export async function getDiscovery(issuer: string): Promise<OidcDiscovery> {
  const issuerUrl = assertAllowedOidcUrl(issuer, "OIDC issuer");

  const cached = discoveryCache.get(issuer);
  if (cached && cached.expires > Date.now()) return cached.value;

  const inflight = inflightDiscovery.get(issuer);
  if (inflight) return inflight;

  const promise = (async () => {
    const url = `${stripTrailingSlash(issuer)}/.well-known/openid-configuration`;
    const raw = (await fetchJson(url)) as Record<string, unknown>;
    if (typeof raw.jwks_uri !== "string" || !raw.jwks_uri) {
      throw new OidcError("OIDC discovery document is missing jwks_uri");
    }
    const jwksUrl = assertAllowedOidcUrl(raw.jwks_uri, "OIDC jwks_uri");
    if (jwksUrl.origin !== issuerUrl.origin) {
      throw new OidcError("OIDC jwks_uri must share the issuer origin");
    }
    if (
      typeof raw.issuer === "string" &&
      stripTrailingSlash(raw.issuer) !== stripTrailingSlash(issuer)
    ) {
      throw new OidcError("OIDC discovery issuer mismatch");
    }

    const endpoint = (
      field: "authorization_endpoint" | "token_endpoint" | "userinfo_endpoint" | "end_session_endpoint",
    ): string | undefined => {
      const value = raw[field];
      if (value === undefined || value === null || value === "") return undefined;
      if (typeof value !== "string") {
        throw new OidcError(`OIDC discovery has an invalid ${field}`);
      }
      assertAllowedOidcUrl(value, `OIDC ${field}`);
      return value;
    };

    const value: OidcDiscovery = {
      issuer: typeof raw.issuer === "string" ? raw.issuer : issuer,
      jwks_uri: raw.jwks_uri,
      authorization_endpoint: endpoint("authorization_endpoint"),
      token_endpoint: endpoint("token_endpoint"),
      userinfo_endpoint: endpoint("userinfo_endpoint"),
      end_session_endpoint: endpoint("end_session_endpoint"),
    };
    discoveryCache.set(issuer, {
      value,
      expires: Date.now() + CACHE_TTL_MS,
    });
    return value;
  })();

  inflightDiscovery.set(issuer, promise);
  try {
    return await promise;
  } finally {
    inflightDiscovery.delete(issuer);
  }
}

export async function getJwks(jwksUri: string, force = false): Promise<JwkSet> {
  assertAllowedOidcUrl(jwksUri, "OIDC jwks_uri");
  if (force) {
    jwksCache.delete(jwksUri);
    cryptoKeyCache.clear();
  }
  const cached = jwksCache.get(jwksUri);
  if (cached && cached.expires > Date.now()) return cached.value;

  const inflight = inflightJwks.get(jwksUri);
  if (inflight) return inflight;

  const promise = (async () => {
    const raw = (await fetchJson(jwksUri)) as Record<string, unknown>;
    if (!raw || !Array.isArray(raw.keys)) {
      throw new OidcError("OIDC JWKS is missing keys");
    }
    const value: JwkSet = {
      keys: raw.keys.filter(
        (key): key is OidcJwk => !!key && typeof key === "object",
      ),
    };
    jwksCache.set(jwksUri, { value, expires: Date.now() + CACHE_TTL_MS });
    return value;
  })();

  inflightJwks.set(jwksUri, promise);
  try {
    return await promise;
  } finally {
    inflightJwks.delete(jwksUri);
  }
}

function b64urlToBytes(input: string): Uint8Array {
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

function parseJsonPart(part: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(b64urlToBytes(part)));
  } catch {
    throw new OidcError("malformed JWT");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new OidcError("malformed JWT");
  }
  return parsed as Record<string, unknown>;
}

interface AlgorithmSpec {
  kty: string;
  importAlg: Record<string, unknown>;
  verifyAlg: string;
}

const ALGORITHMS: Record<string, AlgorithmSpec> = {
  RS256: {
    kty: "RSA",
    importAlg: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    verifyAlg: "RSASSA-PKCS1-v1_5",
  },
  RS384: {
    kty: "RSA",
    importAlg: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" },
    verifyAlg: "RSASSA-PKCS1-v1_5",
  },
  RS512: {
    kty: "RSA",
    importAlg: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" },
    verifyAlg: "RSASSA-PKCS1-v1_5",
  },
  ES256: {
    kty: "EC",
    importAlg: { name: "ECDSA", namedCurve: "P-256" },
    verifyAlg: "ECDSA",
  },
  ES384: {
    kty: "EC",
    importAlg: { name: "ECDSA", namedCurve: "P-384" },
    verifyAlg: "ECDSA",
  },
  ES512: {
    kty: "EC",
    importAlg: { name: "ECDSA", namedCurve: "P-521" },
    verifyAlg: "ECDSA",
  },
};

async function verifyWithKey(
  jwk: OidcJwk,
  spec: AlgorithmSpec,
  data: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  try {
    const cacheId = `${spec.verifyAlg}:${jwk.kty ?? ""}:${jwk.kid ?? ""}:${
      typeof jwk.n === "string" ? jwk.n.slice(0, 24) : ""
    }:${typeof jwk.x === "string" ? jwk.x.slice(0, 24) : ""}`;
    let key = cryptoKeyCache.get(cacheId);
    if (!key) {
      key = await crypto.subtle.importKey(
        "jwk",
        jwk as any,
        spec.importAlg as any,
        false,
        ["verify"],
      );
      if (cryptoKeyCache.size >= 256) cryptoKeyCache.clear();
      cryptoKeyCache.set(cacheId, key);
    }
    return await crypto.subtle.verify(
      spec.verifyAlg,
      key,
      signature as any,
      data as any,
    );
  } catch {
    return false;
  }
}

function candidatesFor(keys: OidcJwk[], kid: string | undefined, spec: AlgorithmSpec): OidcJwk[] {
  return keys.filter((key) => {
    if (key.kty && key.kty !== spec.kty) return false;
    if (key.use && key.use !== "sig") return false;
    if (key.alg && key.alg !== specName(spec)) return false;
    if (kid && key.kid !== kid) return false;
    return true;
  });
}

const SPEC_NAMES = new Map<AlgorithmSpec, string>(
  Object.entries(ALGORITHMS).map(([name, spec]) => [spec, name]),
);

function specName(spec: AlgorithmSpec): string | undefined {
  return SPEC_NAMES.get(spec);
}

export function extractGroups(
  claims: Record<string, unknown>,
  claim: string,
): string[] {
  const raw = claims[claim];
  if (Array.isArray(raw)) {
    return raw
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim())
      .filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
  }
  return [];
}

export function extractEmail(
  claims: Record<string, unknown>,
  claim: string,
): string {
  const value = claims[claim];
  return typeof value === "string" ? value.trim() : "";
}

/** Quick structural check: a JWS compact token with three non-empty segments. */
export function looksLikeJwt(token: string): boolean {
  if (!token || token.length < 32) return false;
  const parts = token.split(".");
  return parts.length === 3 && parts.every((part) => part.length > 0);
}

/**
 * Verify an OIDC ID/access token: discovery, JWKS signature, iss, aud, exp/nbf,
 * and optional nonce. Throws OidcError on any failure.
 */
export async function verifyOidcToken(
  token: string,
  options: { nonce?: string; audience?: string[] } = {},
): Promise<VerifiedOidcToken> {
  const cfg = getOidcConfig();
  if (!cfg.enabled) throw new OidcError("OIDC is not configured");
  const expectedAudience = options.audience ?? cfg.audience;

  const parts = token.split(".");
  if (parts.length !== 3) throw new OidcError("malformed JWT");

  const header = parseJsonPart(parts[0]!);
  const payload = parseJsonPart(parts[1]!);
  const algName = typeof header.alg === "string" ? header.alg : "";
  const spec = ALGORITHMS[algName];
  if (!spec) throw new OidcError("unsupported JWT algorithm");

  const now = Math.floor(Date.now() / 1000);
  const iss = typeof payload.iss === "string" ? payload.iss : "";
  if (!iss || stripTrailingSlash(iss) !== stripTrailingSlash(cfg.issuer)) {
    throw new OidcError("token issuer mismatch");
  }

  const audValues = Array.isArray(payload.aud)
    ? payload.aud.filter((value): value is string => typeof value === "string")
    : typeof payload.aud === "string"
      ? [payload.aud]
      : [];
  if (!audValues.some((value) => expectedAudience.includes(value))) {
    throw new OidcError("token audience mismatch");
  }

  const exp = typeof payload.exp === "number" ? payload.exp : NaN;
  if (!Number.isFinite(exp) || now > exp + 5) {
    throw new OidcError("token expired");
  }
  if (typeof payload.nbf === "number" && now + CLOCK_SKEW_SECONDS < payload.nbf) {
    throw new OidcError("token not yet valid");
  }
  if (options.nonce !== undefined && payload.nonce !== options.nonce) {
    throw new OidcError("token nonce mismatch");
  }
  if (typeof payload.sub !== "string" || !payload.sub) {
    throw new OidcError("token missing subject");
  }

  const discovery = await getDiscovery(cfg.issuer);
  const data = textEncoder.encode(`${parts[0]}.${parts[1]}`);
  const signature = b64urlToBytes(parts[2]!);
  const kid = typeof header.kid === "string" ? header.kid : undefined;

  let jwks = await getJwks(discovery.jwks_uri);
  let verified = false;
  let tried = false;
  for (const pass of [false, true]) {
    const keys = candidatesFor(jwks.keys, kid, spec);
    for (const key of keys) {
      tried = true;
      if (await verifyWithKey(key, spec, data, signature)) {
        verified = true;
        break;
      }
    }
    if (verified) break;
    if (pass === false) {
      const last = forceRefetchAt.get(discovery.jwks_uri) ?? 0;
      if (Date.now() - last < JWKS_REFETCH_COOLDOWN_MS) break;
      forceRefetchAt.set(discovery.jwks_uri, Date.now());
      jwks = await getJwks(discovery.jwks_uri, true);
      continue;
    }
  }
  if (!verified) {
    throw new OidcError(
      tried ? "token signature invalid" : "token signing key not found",
    );
  }

  const claims: OidcClaims = {
    ...(payload as OidcClaims),
    iss,
    sub: payload.sub,
  };

  const oid =
    typeof payload.oid === "string" && payload.oid.trim()
      ? payload.oid.trim()
      : "";
  const subject = oid || payload.sub;

  return {
    claims,
    subject,
    groups: extractGroups(payload, cfg.groupsClaim),
    email: extractEmail(payload, cfg.emailClaim),
    config: cfg,
  };
}
