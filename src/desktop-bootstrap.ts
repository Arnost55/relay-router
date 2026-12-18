import { createHash, timingSafeEqual } from "node:crypto";
import { getSetting, setSetting } from "./store";
import { getProviderConfig } from "./oidc-provider-db";
import { decryptSecret, encryptSecret } from "./secrets";
import { isValidMasterKey } from "./auth";
import { resolveApiKey } from "./keys";
import type {
  DesktopAuthScheme,
  DesktopConfigInput,
  DesktopConfigOidc,
  DesktopCredentialKind,
  DesktopModelSelection,
} from "./desktop-config";

/**
 * Relay as a Claude Desktop 3P bootstrap config server.
 *
 * Claude Desktop can be pointed at a `bootstrapUrl` carrying a minimal local
 * snippet (URL + auth header + trust flag). Relay stores the gateway/model/
 * credential/enterprise settings centrally and serves the flat managed config
 * document from `GET /desktop/bootstrap`.
 */

export const DESKTOP_BOOTSTRAP_SETTING_KEY = "desktop_bootstrap_config";
export const DESKTOP_BOOTSTRAP_TOKEN_HEADER = "X-Relay-Bootstrap-Token";

export interface DesktopBootstrapOidc {
  clientId: string;
  scopes: string;
}

export interface DesktopBootstrapConfig {
  version: 1;
  updatedAt: string | null;
  base_url: string | null;
  credential_kind: DesktopCredentialKind;
  auth_scheme: DesktopAuthScheme;
  api_key_encrypted: string | null;
  helper_script_path: string | null;
  helper_script_args: string[];
  helper_ttl_sec: number | null;
  helper_timeout_sec: number | null;
  oidc: DesktopConfigOidc | null;
  bootstrap_oidc: DesktopBootstrapOidc | null;
  models: DesktopModelSelection;
  session_lifetime_sec: number | null;
  stream_idle_timeout_sec: number | null;
  require_token: boolean;
  token_encrypted: string | null;
}

export interface DesktopBootstrapView {
  version: 1;
  updatedAt: string | null;
  base_url: string | null;
  credential_kind: DesktopCredentialKind;
  auth_scheme: DesktopAuthScheme;
  has_api_key: boolean;
  helper_script_path: string | null;
  helper_script_args: string[];
  helper_ttl_sec: number | null;
  helper_timeout_sec: number | null;
  oidc: DesktopConfigOidc | null;
  bootstrap_oidc: DesktopBootstrapOidc | null;
  models: DesktopModelSelection;
  session_lifetime_sec: number | null;
  stream_idle_timeout_sec: number | null;
  require_token: boolean;
  has_token: boolean;
}

export class DesktopBootstrapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DesktopBootstrapError";
  }
}

const MAX_MODELS = 5000;
const MAX_MODEL_ID_LENGTH = 256;
const MAX_HELPER_PATH_LENGTH = 4096;
const MAX_HELPER_ARGS = 100;
const MAX_HELPER_ARG_LENGTH = 4096;
const MAX_HELPER_TTL_SEC = 31_536_000;
const MAX_SESSION_LIFETIME_SEC = 31_536_000;
const MAX_STREAM_IDLE_TIMEOUT_SEC = 3600;
const MAX_TIMEOUT_SEC = 600;
const MAX_OIDC_SCOPES_LENGTH = 4096;

const MODEL_ID_RE = /^[a-z0-9][a-z0-9/_-]*$/;

const CREDENTIAL_KINDS: ReadonlySet<string> = new Set([
  "interactive",
  "helper-script",
  "external-idp",
  "static",
]);

const AUTH_SCHEMES: ReadonlySet<string> = new Set(["bearer", "x-api-key"]);

const OIDC_KEYS: ReadonlySet<string> = new Set([
  "clientId",
  "issuer",
  "scopes",
  "bearerTokenType",
  "authFlow",
  "additionalRedirectReferrerHosts",
]);

const BOOTSTRAP_OIDC_KEYS: ReadonlySet<string> = new Set([
  "clientId",
  "scopes",
]);

const DEFAULT_BOOTSTRAP_OIDC_SCOPES = "openid profile email offline_access account_sync";

const INPUT_KEYS: ReadonlySet<string> = new Set([
  "base_url",
  "credential_kind",
  "auth_scheme",
  "api_key",
  "helper_script_path",
  "helper_script_args",
  "helper_ttl_sec",
  "helper_timeout_sec",
  "oidc",
  "bootstrap_oidc",
  "models",
  "session_lifetime_sec",
  "stream_idle_timeout_sec",
  "require_token",
  "rotate_token",
  // Read-only fields returned by the admin GET; tolerated on round-trip.
  "version",
  "updatedAt",
  "has_api_key",
  "has_token",
]);

function fail(message: string): never {
  throw new DesktopBootstrapError(message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function defaultConfig(): DesktopBootstrapConfig {
  return {
    version: 1,
    updatedAt: null,
    base_url: null,
    credential_kind: "interactive",
    auth_scheme: "bearer",
    api_key_encrypted: null,
    helper_script_path: null,
    helper_script_args: [],
    helper_ttl_sec: null,
    helper_timeout_sec: null,
    oidc: null,
    bootstrap_oidc: null,
    models: "visible",
    session_lifetime_sec: null,
    stream_idle_timeout_sec: null,
    require_token: true,
    token_encrypted: null,
  };
}

function normalizeStored(raw: unknown): DesktopBootstrapConfig {
  const out = defaultConfig();
  if (!isPlainObject(raw)) return out;

  if (typeof raw.updatedAt === "string" && !Number.isNaN(Date.parse(raw.updatedAt))) {
    out.updatedAt = raw.updatedAt;
  }
  if (typeof raw.base_url === "string" && raw.base_url.trim()) {
    out.base_url = raw.base_url.trim();
  } else if (raw.base_url === null) {
    out.base_url = null;
  }
  if (typeof raw.credential_kind === "string" && CREDENTIAL_KINDS.has(raw.credential_kind)) {
    out.credential_kind = raw.credential_kind as DesktopCredentialKind;
  }
  if (typeof raw.auth_scheme === "string" && AUTH_SCHEMES.has(raw.auth_scheme)) {
    out.auth_scheme = raw.auth_scheme as DesktopAuthScheme;
  }
  if (typeof raw.api_key_encrypted === "string" && raw.api_key_encrypted) {
    out.api_key_encrypted = raw.api_key_encrypted;
  }
  if (typeof raw.helper_script_path === "string" && raw.helper_script_path.trim()) {
    out.helper_script_path = raw.helper_script_path;
  }
  if (Array.isArray(raw.helper_script_args)) {
    out.helper_script_args = raw.helper_script_args.filter(
      (item): item is string => typeof item === "string",
    );
  }
  if (isPositiveInt(raw.helper_ttl_sec)) out.helper_ttl_sec = raw.helper_ttl_sec;
  if (isPositiveInt(raw.helper_timeout_sec)) {
    out.helper_timeout_sec = raw.helper_timeout_sec;
  }
  if (isPlainObject(raw.oidc)) {
    out.oidc = raw.oidc as unknown as DesktopConfigOidc;
  }
  if (isPlainObject(raw.bootstrap_oidc)) {
    const clientId =
      typeof raw.bootstrap_oidc.clientId === "string"
        ? raw.bootstrap_oidc.clientId.trim()
        : "";
    if (clientId) {
      out.bootstrap_oidc = {
        clientId,
        scopes:
          typeof raw.bootstrap_oidc.scopes === "string" &&
          raw.bootstrap_oidc.scopes.trim()
            ? raw.bootstrap_oidc.scopes.trim()
            : DEFAULT_BOOTSTRAP_OIDC_SCOPES,
      };
    }
  }
  if (raw.models === "all" || raw.models === "visible") {
    out.models = raw.models;
  } else if (
    Array.isArray(raw.models) &&
    raw.models.every((item) => typeof item === "string")
  ) {
    out.models = raw.models as string[];
  }
  if (isPositiveInt(raw.session_lifetime_sec)) {
    out.session_lifetime_sec = raw.session_lifetime_sec;
  }
  if (isPositiveInt(raw.stream_idle_timeout_sec)) {
    out.stream_idle_timeout_sec = raw.stream_idle_timeout_sec;
  }
  if (typeof raw.require_token === "boolean") {
    out.require_token = raw.require_token;
  }
  if (typeof raw.token_encrypted === "string" && raw.token_encrypted) {
    out.token_encrypted = raw.token_encrypted;
  }
  return out;
}

export function getDesktopBootstrapConfig(): DesktopBootstrapConfig {
  return normalizeStored(getSetting<unknown>(DESKTOP_BOOTSTRAP_SETTING_KEY, null));
}

export function getDesktopBootstrapView(): DesktopBootstrapView {
  const config = getDesktopBootstrapConfig();
  return {
    version: 1,
    updatedAt: config.updatedAt,
    base_url: config.base_url,
    credential_kind: config.credential_kind,
    auth_scheme: config.auth_scheme,
    has_api_key: !!config.api_key_encrypted,
    helper_script_path: config.helper_script_path,
    helper_script_args: config.helper_script_args,
    helper_ttl_sec: config.helper_ttl_sec,
    helper_timeout_sec: config.helper_timeout_sec,
    oidc: config.oidc,
    bootstrap_oidc: config.bootstrap_oidc,
    models: config.models,
    session_lifetime_sec: config.session_lifetime_sec,
    stream_idle_timeout_sec: config.stream_idle_timeout_sec,
    require_token: config.require_token,
    has_token: !!config.token_encrypted,
  };
}

/* -------------------------------------------------------------------------- */
/* Validation helpers                                                         */
/* -------------------------------------------------------------------------- */

function normalizeOptionalHttpUrl(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    fail(`${label} must be an http(s) URL string`);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    fail(`${label} must be a valid http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail(`${label} must use http or https`);
  }
  if (!parsed.hostname) {
    fail(`${label} must include a hostname`);
  }
  if (parsed.username || parsed.password) {
    fail(`${label} must not include credentials`);
  }
  if (parsed.search || parsed.hash) {
    fail(`${label} must not include a query string or fragment`);
  }
  return trimmed.replace(/\/+$/, "");
}

function requireHttpUrl(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    fail(`${label} must be a non-empty http(s) URL`);
  }
  return normalizeOptionalHttpUrl(value, label) as string;
}

function normalizeOptionalPositiveInt(
  value: unknown,
  label: string,
  max: number,
): number | null {
  if (value === undefined || value === null) return null;
  if (!isPositiveInt(value)) {
    fail(`${label} must be a positive integer`);
  }
  if (value > max) {
    fail(`${label} must be at most ${max}`);
  }
  return value;
}

function normalizeHelperPath(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    fail("helper_script_path must be a string");
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_HELPER_PATH_LENGTH) {
    fail(`helper_script_path must be at most ${MAX_HELPER_PATH_LENGTH} characters`);
  }
  if (trimmed.includes("\u0000")) {
    fail("helper_script_path must not contain NUL characters");
  }
  return trimmed;
}

function normalizeHelperArgs(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    fail("helper_script_args must be an array of strings");
  }
  if (value.length > MAX_HELPER_ARGS) {
    fail(`helper_script_args must contain at most ${MAX_HELPER_ARGS} entries`);
  }
  return value.map((item, index) => {
    if (typeof item !== "string") {
      fail(`helper_script_args[${index}] must be a string`);
    }
    if (item.length > MAX_HELPER_ARG_LENGTH) {
      fail(
        `helper_script_args[${index}] must be at most ${MAX_HELPER_ARG_LENGTH} characters`,
      );
    }
    if (item.includes("\u0000")) {
      fail(`helper_script_args[${index}] must not contain NUL characters`);
    }
    return item;
  });
}

function normalizeOidc(value: unknown): DesktopConfigOidc | null {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    fail("oidc must be an object");
  }
  for (const key of Object.keys(value)) {
    if (!OIDC_KEYS.has(key)) {
      fail(`oidc has unknown key "${key}"`);
    }
  }
  const rawClientId = value.clientId;
  if (typeof rawClientId !== "string" || !rawClientId.trim()) {
    fail("oidc.clientId must be a non-empty string");
  }
  const clientId = rawClientId.trim();
  const issuer = requireHttpUrl(value.issuer, "oidc.issuer");

  const out: DesktopConfigOidc = { clientId, issuer };

  if (value.scopes !== undefined && value.scopes !== null) {
    if (typeof value.scopes !== "string") {
      fail("oidc.scopes must be a string");
    }
    if (value.scopes.length > MAX_OIDC_SCOPES_LENGTH) {
      fail(`oidc.scopes must be at most ${MAX_OIDC_SCOPES_LENGTH} characters`);
    }
    out.scopes = value.scopes;
  }
  if (value.bearerTokenType !== undefined && value.bearerTokenType !== null) {
    if (
      value.bearerTokenType !== "id_token" &&
      value.bearerTokenType !== "access_token"
    ) {
      fail('oidc.bearerTokenType must be "id_token" or "access_token"');
    }
    out.bearerTokenType = value.bearerTokenType;
  }
  if (value.authFlow !== undefined && value.authFlow !== null) {
    if (value.authFlow !== "browser" && value.authFlow !== "broker") {
      fail('oidc.authFlow must be "browser" or "broker"');
    }
    out.authFlow = value.authFlow;
  }
  if (
    value.additionalRedirectReferrerHosts !== undefined &&
    value.additionalRedirectReferrerHosts !== null
  ) {
    if (typeof value.additionalRedirectReferrerHosts !== "string") {
      fail("oidc.additionalRedirectReferrerHosts must be a string");
    }
    if (value.additionalRedirectReferrerHosts.length > MAX_OIDC_SCOPES_LENGTH) {
      fail(
        "oidc.additionalRedirectReferrerHosts is too long",
      );
    }
    out.additionalRedirectReferrerHosts =
      value.additionalRedirectReferrerHosts;
  }
  return out;
}

function normalizeBootstrapOidc(value: unknown): DesktopBootstrapOidc | null {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    fail("bootstrap_oidc must be an object or null");
  }
  for (const key of Object.keys(value)) {
    if (!BOOTSTRAP_OIDC_KEYS.has(key)) {
      fail(`bootstrap_oidc has unknown key "${key}"`);
    }
  }
  if (typeof value.clientId !== "string" || !value.clientId.trim()) {
    fail("bootstrap_oidc.clientId must be a non-empty string");
  }
  const clientId = value.clientId.trim();
  if (clientId.length > 256 || /[\x00-\x1f\x7f]/.test(clientId)) {
    fail("bootstrap_oidc.clientId is invalid");
  }
  let scopes = DEFAULT_BOOTSTRAP_OIDC_SCOPES;
  if (value.scopes !== undefined && value.scopes !== null) {
    if (typeof value.scopes !== "string") {
      fail("bootstrap_oidc.scopes must be a string");
    }
    const trimmed = value.scopes.trim();
    if (!trimmed) {
      fail("bootstrap_oidc.scopes must be a non-empty string");
    }
    if (
      trimmed.length > MAX_OIDC_SCOPES_LENGTH ||
      /[\x00-\x1f\x7f]/.test(trimmed)
    ) {
      fail("bootstrap_oidc.scopes is invalid");
    }
    scopes = trimmed;
  }
  return { clientId, scopes };
}

function normalizeModels(value: unknown): DesktopModelSelection {
  if (value === undefined || value === null) return "visible";
  if (value === "all" || value === "visible") return value;
  if (!Array.isArray(value)) {
    fail('models must be "all", "visible", or an array of model IDs');
  }
  if (value.length > MAX_MODELS) {
    fail(`models must contain at most ${MAX_MODELS} entries`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  value.forEach((item, index) => {
    if (typeof item !== "string") {
      fail(`models[${index}] must be a string`);
    }
    const id = item.trim();
    if (!id) {
      fail(`models[${index}] must be a non-empty string`);
    }
    if (id.length > MAX_MODEL_ID_LENGTH) {
      fail(`models[${index}] must be at most ${MAX_MODEL_ID_LENGTH} characters`);
    }
    if (!MODEL_ID_RE.test(id)) {
      fail(`models[${index}] "${id}" must match ${MODEL_ID_RE}`);
    }
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  });
  return out;
}

function validateStaticApiKey(apiKey: string): string {
  const key = apiKey.trim();
  if (!key) fail("api_key must be a non-empty string");
  if (isValidMasterKey(key)) {
    fail("use a scoped client key, not the master key");
  }
  const resolved = resolveApiKey(key);
  if (!resolved) {
    fail("api_key is not a valid active Relay client key");
  }
  if (resolved.scope !== "inference") {
    fail("api_key must be an inference-scoped client key");
  }
  return key;
}

function generateBootstrapToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `relay-boot-${encoded}`;
}

/* -------------------------------------------------------------------------- */
/* Save                                                                       */
/* -------------------------------------------------------------------------- */

export function saveDesktopBootstrapConfig(
  input: unknown,
  options: { rotate_token?: boolean } = {},
): { view: DesktopBootstrapView; token?: string } {
  if (!isPlainObject(input)) {
    fail("bootstrap config must be an object");
  }
  for (const key of Object.keys(input)) {
    if (!INPUT_KEYS.has(key)) {
      fail(`bootstrap config has unknown key "${key}"`);
    }
  }

  const existing = getDesktopBootstrapConfig();

  let bootstrapOidc = existing.bootstrap_oidc;
  if (Object.prototype.hasOwnProperty.call(input, "bootstrap_oidc")) {
    bootstrapOidc = normalizeBootstrapOidc(input.bootstrap_oidc);
  }

  // ----- base_url ---------------------------------------------------------
  const baseUrl = normalizeOptionalHttpUrl(input.base_url, "base_url");

  // ----- credential material ---------------------------------------------
  const hasOidc = input.oidc !== undefined && input.oidc !== null;
  const rawHelperPath = input.helper_script_path;
  const hasHelper =
    rawHelperPath !== undefined &&
    rawHelperPath !== null &&
    !(typeof rawHelperPath === "string" && rawHelperPath.trim() === "");
  let rawApiKey: string | undefined;
  if (input.api_key !== undefined && input.api_key !== null) {
    if (typeof input.api_key !== "string") {
      fail("api_key must be a string");
    }
    if (input.api_key.trim()) rawApiKey = input.api_key.trim();
  }
  const hasApiKey = rawApiKey !== undefined;

  let credentialKind: DesktopCredentialKind;
  if (
    input.credential_kind !== undefined &&
    input.credential_kind !== null &&
    input.credential_kind !== ""
  ) {
    if (
      typeof input.credential_kind !== "string" ||
      !CREDENTIAL_KINDS.has(input.credential_kind)
    ) {
      fail(
        'credential_kind must be one of "interactive", "helper-script", "external-idp", "static"',
      );
    }
    credentialKind = input.credential_kind as DesktopCredentialKind;
  } else {
    const sources = [hasOidc, hasHelper, hasApiKey].filter(Boolean).length;
    if (sources > 1) {
      fail(
        "specify credential_kind when more than one credential source is provided",
      );
    }
    credentialKind = hasOidc
      ? "external-idp"
      : hasHelper
        ? "helper-script"
        : hasApiKey
          ? "static"
          : "interactive";
  }

  if (credentialKind === "interactive") {
    if (hasOidc || hasHelper || hasApiKey) {
      fail(
        'credential_kind "interactive" cannot be combined with api_key, helper_script_path, or oidc',
      );
    }
  } else if (credentialKind === "static") {
    if (hasOidc || hasHelper) {
      fail('credential_kind "static" only accepts api_key');
    }
  } else if (credentialKind === "helper-script") {
    if (hasOidc || hasApiKey) {
      fail(
        'credential_kind "helper-script" only accepts helper_script_path, helper_script_args, helper_ttl_sec, helper_timeout_sec',
      );
    }
  } else if (credentialKind === "external-idp") {
    if (hasApiKey || hasHelper) {
      fail('credential_kind "external-idp" only accepts oidc');
    }
  }

  // ----- auth_scheme ------------------------------------------------------
  let authScheme: DesktopAuthScheme = "bearer";
  if (input.auth_scheme !== undefined && input.auth_scheme !== null && input.auth_scheme !== "") {
    if (
      typeof input.auth_scheme !== "string" ||
      !AUTH_SCHEMES.has(input.auth_scheme)
    ) {
      fail('auth_scheme must be "bearer" or "x-api-key"');
    }
    authScheme = input.auth_scheme as DesktopAuthScheme;
  }

  // ----- per-kind fields --------------------------------------------------
  let apiKeyEncrypted: string | null = null;
  let helperScriptPath: string | null = null;
  let helperScriptArgs: string[] = [];
  let helperTtlSec: number | null = null;
  let helperTimeoutSec: number | null = null;
  let oidc: DesktopConfigOidc | null = null;

  if (credentialKind === "static") {
    if (hasApiKey) {
      const validKey = validateStaticApiKey(rawApiKey as string);
      apiKeyEncrypted = encryptSecret(validKey);
    } else if (existing.api_key_encrypted) {
      apiKeyEncrypted = existing.api_key_encrypted;
    } else {
      fail('credential_kind "static" requires api_key');
    }
  } else if (credentialKind === "helper-script") {
    helperScriptPath = normalizeHelperPath(input.helper_script_path);
    if (!helperScriptPath) {
      fail("helper_script_path is required for credential_kind helper-script");
    }
    helperScriptArgs = normalizeHelperArgs(input.helper_script_args);
    helperTtlSec = normalizeOptionalPositiveInt(
      input.helper_ttl_sec,
      "helper_ttl_sec",
      MAX_HELPER_TTL_SEC,
    );
    helperTimeoutSec = normalizeOptionalPositiveInt(
      input.helper_timeout_sec,
      "helper_timeout_sec",
      MAX_TIMEOUT_SEC,
    );
    if (helperTimeoutSec !== null && helperTimeoutSec > MAX_TIMEOUT_SEC) {
      fail(`helper_timeout_sec must be between 1 and ${MAX_TIMEOUT_SEC}`);
    }
  } else if (credentialKind === "external-idp") {
    oidc = normalizeOidc(input.oidc);
    if (!oidc) {
      fail('credential_kind "external-idp" requires an oidc object');
    }
  }

  // ----- models -----------------------------------------------------------
  const models = normalizeModels(input.models);

  // ----- timeouts ---------------------------------------------------------
  const sessionLifetimeSec = normalizeOptionalPositiveInt(
    input.session_lifetime_sec,
    "session_lifetime_sec",
    MAX_SESSION_LIFETIME_SEC,
  );
  const streamIdleTimeoutSec = normalizeOptionalPositiveInt(
    input.stream_idle_timeout_sec,
    "stream_idle_timeout_sec",
    MAX_STREAM_IDLE_TIMEOUT_SEC,
  );

  // ----- require_token / token -------------------------------------------
  let requireToken = true;
  if (input.require_token !== undefined && input.require_token !== null) {
    if (typeof input.require_token !== "boolean") {
      fail("require_token must be a boolean");
    }
    requireToken = input.require_token;
  }

  let rotateToken = false;
  if (input.rotate_token !== undefined && input.rotate_token !== null) {
    if (typeof input.rotate_token !== "boolean") {
      fail("rotate_token must be a boolean");
    }
    rotateToken = input.rotate_token;
  }
  if (options.rotate_token === true) rotateToken = true;

  let tokenEncrypted: string | null = existing.token_encrypted;
  let token: string | undefined;
  if (rotateToken || (requireToken && !tokenEncrypted)) {
    token = generateBootstrapToken();
    tokenEncrypted = encryptSecret(token);
  }

  const config: DesktopBootstrapConfig = {
    version: 1,
    updatedAt: new Date().toISOString(),
    base_url: baseUrl,
    credential_kind: credentialKind,
    auth_scheme: authScheme,
    api_key_encrypted: apiKeyEncrypted,
    helper_script_path: helperScriptPath,
    helper_script_args: helperScriptArgs,
    helper_ttl_sec: helperTtlSec,
    helper_timeout_sec: helperTimeoutSec,
    oidc,
    bootstrap_oidc: bootstrapOidc,
    models,
    session_lifetime_sec: sessionLifetimeSec,
    stream_idle_timeout_sec: streamIdleTimeoutSec,
    require_token: requireToken,
    token_encrypted: tokenEncrypted,
  };

  setSetting(DESKTOP_BOOTSTRAP_SETTING_KEY, config);

  return {
    view: getDesktopBootstrapView(),
    ...(token ? { token } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Verification / building                                                    */
/* -------------------------------------------------------------------------- */

/** Decrypted bootstrap token for embedding in a local snippet/setup bundle. */
export function getDesktopBootstrapToken(): string | null {
  const config = getDesktopBootstrapConfig();
  if (!config.token_encrypted) return null;
  const token = decryptSecret(config.token_encrypted);
  return token || null;
}

export function verifyBootstrapToken(headerValue: string | undefined): boolean {
  const config = getDesktopBootstrapConfig();
  if (!config.token_encrypted) return false;
  if (typeof headerValue !== "string" || !headerValue) return false;
  const stored = decryptSecret(config.token_encrypted);
  if (!stored) return false;
  const presented = headerValue.trim();
  if (!presented) return false;
  // Hash both values to equal-length digests so comparison is timing-safe and
  // never leaks token length.
  const a = createHash("sha256").update(stored, "utf8").digest();
  const b = createHash("sha256").update(presented, "utf8").digest();
  return timingSafeEqual(a, b);
}

export function buildBootstrapInput(
  config: DesktopBootstrapConfig = getDesktopBootstrapConfig(),
): DesktopConfigInput {
  const input: DesktopConfigInput = {
    credential_kind: config.credential_kind,
    models: config.models,
  };
  if (config.base_url) input.base_url = config.base_url;
  if (config.session_lifetime_sec !== null) {
    input.session_lifetime_sec = config.session_lifetime_sec;
  }
  if (config.stream_idle_timeout_sec !== null) {
    input.stream_idle_timeout_sec = config.stream_idle_timeout_sec;
  }

  if (config.credential_kind === "static") {
    if (!config.api_key_encrypted) {
      fail('credential_kind "static" requires a stored api_key');
    }
    const apiKey = decryptSecret(config.api_key_encrypted);
    if (!apiKey) {
      fail(
        "stored api_key cannot be decrypted — re-enter the key or check ROUTER_ENCRYPTION_KEY",
      );
    }
    input.api_key = apiKey;
    input.auth_scheme = config.auth_scheme;
  } else if (config.credential_kind === "helper-script") {
    if (!config.helper_script_path) {
      fail('credential_kind "helper-script" requires helper_script_path');
    }
    input.auth_scheme = config.auth_scheme;
    input.helper_script_path = config.helper_script_path;
    if (config.helper_script_args.length > 0) {
      input.helper_script_args = config.helper_script_args;
    }
    if (config.helper_ttl_sec !== null) {
      input.helper_ttl_sec = config.helper_ttl_sec;
    }
    if (config.helper_timeout_sec !== null) {
      input.helper_timeout_sec = config.helper_timeout_sec;
    }
  } else if (config.credential_kind === "external-idp") {
    if (!config.oidc) {
      fail('credential_kind "external-idp" requires oidc');
    }
    input.oidc = config.oidc;
  }
  return input;
}

export function buildMinimalLocalConfig(
  endpoint: string,
  token?: string,
): Record<string, unknown> {
  const config = getDesktopBootstrapConfig();
  const minimal: Record<string, unknown> = {
    deploymentMode: "3p",
    disableDeploymentModeChooser: true,
    bootstrapEnabled: true,
    bootstrapUrl: endpoint,
    trustBootstrapDelivery: true,
  };
  if (config.bootstrap_oidc) {
    let issuer = endpoint;
    try {
      issuer = new URL(endpoint).origin;
    } catch {
      /* keep endpoint fallback */
    }
    try {
      const configuredIssuer = getProviderConfig().issuer;
      if (configuredIssuer) issuer = configuredIssuer;
    } catch {
      /* keep request origin fallback */
    }
    minimal.bootstrapOidc = {
      clientId: config.bootstrap_oidc.clientId,
      issuer,
      scopes: config.bootstrap_oidc.scopes,
    };
  } else if (config.require_token) {
    minimal.bootstrapHeaders = {
      [DESKTOP_BOOTSTRAP_TOKEN_HEADER]: token ?? "<bootstrap-token>",
    };
  }
  return minimal;
}

export function desktopBootstrapViewForRequest(
  origin: string,
  tokenOptional?: string,
): {
  config: DesktopBootstrapView;
  endpoint: string;
  minimalConfig: Record<string, unknown>;
  has_token: boolean;
  token?: string;
} {
  const view = getDesktopBootstrapView();
  const endpoint = `${origin.replace(/\/+$/, "")}/desktop/bootstrap`;
  return {
    config: view,
    endpoint,
    minimalConfig: buildMinimalLocalConfig(endpoint, tokenOptional),
    has_token: view.has_token,
    ...(tokenOptional ? { token: tokenOptional } : {}),
  };
}
