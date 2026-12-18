import type { Context } from "hono";
import {
  getDiscovery,
  getOidcConfig,
  OidcError,
  verifyOidcToken,
} from "./oidc";
import { resolveOidcAccess } from "./policies";

interface PendingLogin {
  verifier: string;
  nonce: string;
  redirectUri: string;
  next?: string;
  expires: number;
}

function safeNext(next: string | undefined): string | undefined {
  if (!next) return undefined;
  if (!next.startsWith("/") || next.startsWith("//")) return undefined;
  if (/[\\\x00-\x1f]/.test(next)) return undefined;
  try {
    const parsed = new URL(next, "https://relay.invalid");
    if (parsed.origin !== "https://relay.invalid") return undefined;
  } catch {
    return undefined;
  }
  return next;
}

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 10_000;
const pending = new Map<string, PendingLogin>();

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken(bytes = 32): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return base64url(buffer);
}

function cleanup(): void {
  const now = Date.now();
  for (const [key, value] of pending) {
    if (value.expires <= now) pending.delete(key);
  }
  while (pending.size > MAX_PENDING) {
    const first = pending.keys().next().value;
    if (first === undefined) break;
    pending.delete(first);
  }
}

export function publicOrigin(c: Context): string {
  const configured = (process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  const url = new URL(c.req.url);
  if ((process.env.TRUST_PROXY || "").trim() !== "1") return url.origin;
  // Match clientIp(): a trusted proxy appends to the end, so take the
  // rightmost entry, never the client-controlled leftmost value.
  const forwardedProto = (c.req.header("x-forwarded-proto") || "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const protoCandidate =
    forwardedProto[forwardedProto.length - 1] ||
    url.protocol.replace(":", "");
  const proto = protoCandidate.toLowerCase() === "https" ? "https" : "http";
  const forwardedHost = (c.req.header("x-forwarded-host") || "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const host =
    forwardedHost[forwardedHost.length - 1] ||
    c.req.header("host") ||
    url.host;
  return `${proto}://${host}`;
}

/**
 * Absolute origin for externally delivered links (password reset, invites).
 * Requires PUBLIC_URL or a loopback request; returns null for untrusted hosts.
 */
export function trustedPublicOrigin(c: Context): string | null {
  const configured = (process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  const origin = publicOrigin(c);
  try {
    const host = new URL(origin).hostname;
    return isLoopbackHost(host) ? origin : null;
  } catch {
    return null;
  }
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

export interface LoginStart {
  url: string;
  state: string;
}

/** Build the IdP authorization redirect with state, nonce, and PKCE S256. */
export async function startOidcLogin(
  c: Context,
  next?: string,
): Promise<LoginStart> {
  const cfg = getOidcConfig();
  if (!cfg.enabled) throw new OidcError("OIDC is not configured");
  if (!cfg.clientId) {
    throw new OidcError("OIDC clientId is required for dashboard login");
  }
  const discovery = await getDiscovery(cfg.issuer);
  if (!discovery.authorization_endpoint) {
    throw new OidcError("IdP does not advertise an authorization endpoint");
  }

  const verifier = randomToken(32);
  const challenge = base64url(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(verifier),
      ),
    ),
  );
  const state = randomToken(24);
  const nonce = randomToken(24);
  const origin = publicOrigin(c);
  if (
    !(process.env.PUBLIC_URL || "").trim() &&
    !isLoopbackHost(new URL(origin).hostname)
  ) {
    throw new OidcError("PUBLIC_URL must be set for OIDC login");
  }
  const redirectUri = `${origin}/admin/oidc/callback`;

  cleanup();
  pending.set(state, {
    verifier,
    nonce,
    redirectUri,
    next: safeNext(next),
    expires: Date.now() + STATE_TTL_MS,
  });

  const url = new URL(discovery.authorization_endpoint);
  const scopes =
    (process.env.OIDC_SCOPES || "").trim() || "openid profile email";
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", cfg.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", scopes);
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return { url: url.toString(), state };
}

export interface CompletedLogin {
  email: string;
  groups: string[];
  admin: boolean;
  allowedModels: string[];
  policy: string | null;
  next?: string;
}

export class OidcLoginError extends Error {
  code: "invalid_state" | "exchange_failed" | "invalid_token" | "forbidden";
  constructor(code: OidcLoginError["code"], message: string) {
    super(message);
    this.name = "OidcLoginError";
    this.code = code;
  }
}

interface TokenResponse {
  id_token?: string;
  access_token?: string;
}

async function exchangeCode(
  tokenEndpoint: string,
  params: Record<string, string>,
): Promise<TokenResponse> {
  const body = new URLSearchParams(params);
  let response: Response;
  try {
    response = await fetch(tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body,
      // Never follow redirects on the token exchange: the request carries the
      // authorization code and client secret, and a 3xx could forward them to
      // another origin. Treat any redirect as a failed exchange.
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new OidcLoginError("exchange_failed", "IdP token endpoint unreachable");
  }
  if (response.status >= 300 && response.status < 400) {
    throw new OidcLoginError(
      "exchange_failed",
      `token exchange redirect (HTTP ${response.status}) is not allowed`,
    );
  }
  const raw = (await response.json().catch(() => null)) as
    | (TokenResponse & { error?: string; error_description?: string })
    | null;
  if (!response.ok || !raw) {
    const detail = raw?.error_description || raw?.error || `HTTP ${response.status}`;
    throw new OidcLoginError("exchange_failed", `token exchange failed: ${detail}`);
  }
  return raw;
}

/** Complete the authorization-code flow: state, token exchange, verify, policy. */
export async function completeOidcLogin(
  code: string,
  state: string,
): Promise<CompletedLogin> {
  cleanup();
  const entry = pending.get(state);
  pending.delete(state);
  if (!entry || entry.expires <= Date.now()) {
    throw new OidcLoginError("invalid_state", "invalid or expired login state");
  }

  const cfg = getOidcConfig();
  if (!cfg.enabled || !cfg.clientId) {
    throw new OidcLoginError("exchange_failed", "OIDC is not configured");
  }
  const discovery = await getDiscovery(cfg.issuer);
  if (!discovery.token_endpoint) {
    throw new OidcLoginError("exchange_failed", "IdP has no token endpoint");
  }

  const params: Record<string, string> = {
    grant_type: "authorization_code",
    code,
    redirect_uri: entry.redirectUri,
    client_id: cfg.clientId,
    code_verifier: entry.verifier,
  };
  if (cfg.clientSecret) params.client_secret = cfg.clientSecret;

  const tokens = await exchangeCode(discovery.token_endpoint, params);
  const idToken = tokens.id_token || tokens.access_token;
  if (!idToken) {
    throw new OidcLoginError("invalid_token", "IdP returned no id_token");
  }

  let verified;
  try {
    verified = await verifyOidcToken(idToken, {
      nonce: entry.nonce,
      audience: [cfg.clientId],
    });
  } catch (error) {
    throw new OidcLoginError(
      "invalid_token",
      error instanceof Error ? error.message : "invalid id_token",
    );
  }

  const access = resolveOidcAccess(verified.groups, verified.email);
  if (!access.admin) {
    throw new OidcLoginError(
      "forbidden",
      `no admin policy matches ${verified.email || verified.subject}`,
    );
  }
  return {
    email: verified.email || verified.subject,
    groups: verified.groups,
    admin: access.admin,
    allowedModels: access.allowedModels,
    policy: access.policy,
    next: entry.next,
  };
}
