import { getCatalog } from "./catalog";
import {
  buildFamilyMetadata,
  buildPublicIdMap,
  getAliasTier,
  getClaudeExposure,
  isClaudeDesktopSafeModelId,
  isModelExposed,
  publicIdFor,
} from "./model-exposure";
import { getHiddenModels } from "./store";
import type { CatalogModel } from "./types";
import {
  buildDesktopManagedProfile,
  DESKTOP_MANAGED_PROFILE_KEYS,
  EnterprisePolicyError,
  isDesktopManagedProfileKey,
  validateDesktopManagedProfileEntry,
} from "./enterprise-policy";

/**
 * Portable Claude Desktop managed-profile bundle.
 *
 * The bundle is a base64-encoded JSON document that a future `npx` applier can
 * decode and merge into Claude Desktop's 3p managed profile. Base64 is an
 * encoding, not encryption: treat the string (and especially any embedded
 * static key) as a secret.
 */

export const RELAY_DESKTOP_CONFIG_FORMAT = "relay-desktop-config";
export const RELAY_DESKTOP_CONFIG_VERSION = 1;

/** Reject absurdly large base64 payloads before decoding (2 MiB of text). */
const MAX_DESKTOP_CONFIG_BASE64_LENGTH = 2 * 1024 * 1024;

const MAX_MODELS = 5000;
const MAX_MODEL_NAME_LENGTH = 256;

export type DesktopCredentialKind =
  | "static"
  | "helper-script"
  | "interactive"
  | "external-idp";

export type DesktopAuthScheme = "bearer" | "x-api-key";

export interface RelayDesktopConfig {
  format: "relay-desktop-config";
  version: 1;
  createdAt: string;
  baseUrl: string;
  credentialKind: DesktopCredentialKind;
  modelCount: number;
  profile: Record<string, unknown>;
}

export interface DesktopConfigOidc {
  clientId: string;
  issuer: string;
  scopes?: string;
  bearerTokenType?: "id_token" | "access_token";
  authFlow?: "browser" | "broker";
  additionalRedirectReferrerHosts?: string;
}

export interface DesktopConfigInput {
  base_url?: string;
  credential_kind?: DesktopCredentialKind;
  api_key?: string;
  auth_scheme?: DesktopAuthScheme;
  helper_script_path?: string;
  helper_script_args?: string[];
  helper_ttl_sec?: number;
  helper_timeout_sec?: number;
  oidc?: DesktopConfigOidc;
  models?: DesktopModelSelection;
  session_lifetime_sec?: number;
  stream_idle_timeout_sec?: number;
  bootstrap_enabled?: boolean;
  bootstrap_url?: string;
  bootstrap_headers?: Record<string, string>;
  bootstrap_headers_helper?: string;
  bootstrap_oidc?: Record<string, unknown>;
  trust_bootstrap_delivery?: boolean;
  config_recheck_interval_minutes?: number;
  relaunch_enforcement_hours?: number;
}

export type DesktopModelSelection = "all" | "visible" | string[];

export interface DesktopModelEntry {
  name: string;
  labelOverride: string;
  behavesAs: string;
  maxEffort: string;
  supports1m?: boolean;
}

export class DesktopConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DesktopConfigError";
  }
}

/** Relay-owned credential/inference keys (cleared on credential-kind switches). */
export const RELAY_OWNED_PROFILE_KEYS = new Set([
  "inferenceProvider",
  "inferenceGatewayBaseUrl",
  "inferenceGatewayAuthScheme",
  "inferenceCredentialKind",
  "inferenceGatewayApiKey",
  "inferenceCredentialHelper",
  "inferenceCredentialHelperArgs",
  "inferenceCredentialHelperTtlSec",
  "inferenceCredentialHelperTimeoutSec",
  "inferenceCredentialHelperWindows",
  "inferenceIdpOidc",
  "inferenceIdpAuthFlow",
  "inferenceModels",
  "modelDiscoveryEnabled",
  "modelCatalogEnabled",
  "deploymentMode",
  "disableDeploymentModeChooser",
  "inferenceSessionLifetimeSec",
  "inferenceStreamIdleTimeoutSec",
  "bootstrapEnabled",
  "bootstrapUrl",
  "bootstrapHeaders",
  "bootstrapHeadersHelper",
  "bootstrapOidc",
  "trustBootstrapDelivery",
  "configRecheckIntervalMinutes",
  "relaunchEnforcementHours",
]);

/** Every key a desktop-config bundle is allowed to write into the profile. */
const ALLOWED_PROFILE_KEYS = new Set<string>(RELAY_OWNED_PROFILE_KEYS);

// Enterprise-policy-managed Claude Desktop profile keys (managed MCP servers,
// skills, plugins, org instructions, ...). Validated by enterprise-policy.
for (const key of DESKTOP_MANAGED_PROFILE_KEYS) {
  ALLOWED_PROFILE_KEYS.add(key);
}

const CREDENTIAL_KINDS = new Set<DesktopCredentialKind>([
  "static",
  "helper-script",
  "interactive",
  "external-idp",
]);

const MODEL_ENTRY_KEYS = new Set([
  "name",
  "labelOverride",
  "behavesAs",
  "maxEffort",
  "supports1m",
]);

const OIDC_KEYS = new Set([
  "clientId",
  "issuer",
  "scopes",
  "bearerTokenType",
  "authFlow",
  "additionalRedirectReferrerHosts",
  "authorizationUrl",
  "tokenUrl",
]);

const BOOTSTRAP_OIDC_KEYS = new Set([
  "clientId",
  "issuer",
  "scopes",
  "redirectPort",
  "redirectHost",
  "additionalRedirectReferrerHosts",
  "authorizationUrl",
  "tokenUrl",
]);

const BOOTSTRAP_INPUT_KEYS: Array<[string, string]> = [
  ["bootstrap_enabled", "bootstrapEnabled"],
  ["bootstrap_url", "bootstrapUrl"],
  ["bootstrap_headers", "bootstrapHeaders"],
  ["bootstrap_headers_helper", "bootstrapHeadersHelper"],
  ["bootstrap_oidc", "bootstrapOidc"],
  ["trust_bootstrap_delivery", "trustBootstrapDelivery"],
  ["config_recheck_interval_minutes", "configRecheckIntervalMinutes"],
  ["relaunch_enforcement_hours", "relaunchEnforcementHours"],
];

const TIER_BEHAVES_AS: Record<string, string> = {
  haiku: "claude-haiku-4-5-20251001",
  sonnet: "claude-sonnet-4-6",
  opus: "claude-opus-4-6",
};
const DEFAULT_BEHAVES_AS = "claude-sonnet-4-6";

function fail(message: string): never {
  throw new DesktopConfigError(message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isCredentialKind(value: unknown): value is DesktopCredentialKind {
  return (
    typeof value === "string" &&
    CREDENTIAL_KINDS.has(value as DesktopCredentialKind)
  );
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    fail(`${label} must be a non-empty string`);
  }
  return value.trim();
}

/**
 * Validate and normalize an http(s) URL. Base URLs are stripped of trailing
 * slashes because Claude Desktop appends `/v1/...` itself.
 */
function normalizeHttpUrl(
  value: unknown,
  label: string,
  options: { stripTrailingSlash?: boolean } = {},
): string {
  if (typeof value !== "string" || !value.trim()) {
    fail(`${label} must be a non-empty http(s) URL`);
  }
  let normalized = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(normalized);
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
  if (options.stripTrailingSlash) {
    normalized = normalized.replace(/\/+$/, "");
  }
  return normalized;
}

function optionalPositiveInt(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isPositiveInt(value)) {
    fail(`${label} must be a positive integer`);
  }
  return value;
}

function validateStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) {
    fail(`${label} must be an array of strings`);
  }
  if (value.length > 256) {
    fail(`${label} has too many entries`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      fail(`${label} must be an array of strings`);
    }
    out.push(item);
  }
  return out;
}

function validateOidc(raw: unknown): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    fail("profile.inferenceIdpOidc must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!OIDC_KEYS.has(key)) {
      fail(`profile.inferenceIdpOidc has unknown key "${key}"`);
    }
  }
  const clientId = requireNonEmptyString(
    raw.clientId,
    "profile.inferenceIdpOidc.clientId",
  );
  const issuer = normalizeHttpUrl(
    raw.issuer,
    "profile.inferenceIdpOidc.issuer",
  );
  const out: Record<string, unknown> = { clientId, issuer };

  if (raw.scopes !== undefined) {
    if (typeof raw.scopes !== "string") {
      fail("profile.inferenceIdpOidc.scopes must be a string");
    }
    out.scopes = raw.scopes;
  }
  if (raw.bearerTokenType !== undefined) {
    if (
      raw.bearerTokenType !== "id_token" &&
      raw.bearerTokenType !== "access_token"
    ) {
      fail(
        'profile.inferenceIdpOidc.bearerTokenType must be "id_token" or "access_token"',
      );
    }
    out.bearerTokenType = raw.bearerTokenType;
  }
  if (raw.authFlow !== undefined) {
    if (raw.authFlow !== "browser" && raw.authFlow !== "broker") {
      fail('profile.inferenceIdpOidc.authFlow must be "browser" or "broker"');
    }
    out.authFlow = raw.authFlow;
  }
  if (raw.additionalRedirectReferrerHosts !== undefined) {
    if (typeof raw.additionalRedirectReferrerHosts !== "string") {
      fail(
        "profile.inferenceIdpOidc.additionalRedirectReferrerHosts must be a string",
      );
    }
    out.additionalRedirectReferrerHosts = raw.additionalRedirectReferrerHosts;
  }
  if (raw.authorizationUrl !== undefined) {
    out.authorizationUrl = normalizeHttpUrl(
      raw.authorizationUrl,
      "profile.inferenceIdpOidc.authorizationUrl",
    );
  }
  if (raw.tokenUrl !== undefined) {
    out.tokenUrl = normalizeHttpUrl(
      raw.tokenUrl,
      "profile.inferenceIdpOidc.tokenUrl",
    );
  }
  return out;
}

function validateStringRecord(
  value: unknown,
  label: string,
  options: {
    maxEntries?: number;
    maxKeyLength?: number;
    maxValueLength?: number;
    forbidHeaderBreaks?: boolean;
  } = {},
): Record<string, string> {
  const maxEntries = options.maxEntries ?? 100;
  const maxKeyLength = options.maxKeyLength ?? 256;
  const maxValueLength = options.maxValueLength ?? 8192;
  if (!isPlainObject(value)) {
    fail(`${label} must be an object`);
  }
  const keys = Object.keys(value);
  if (keys.length > maxEntries) {
    fail(`${label} has too many entries (max ${maxEntries})`);
  }
  const out: Record<string, string> = {};
  for (const key of keys) {
    if (!key || key.length > maxKeyLength || /[\x00-\x1f\x7f]/.test(key)) {
      fail(`${label} keys must be non-empty printable strings (max ${maxKeyLength} characters)`);
    }
    const item = value[key];
    if (typeof item !== "string") {
      fail(`${label}.${key} must be a string`);
    }
    if (item.length > maxValueLength) {
      fail(`${label}.${key} is too long`);
    }
    if (/[\x00]/.test(item)) {
      fail(`${label}.${key} must not contain NUL characters`);
    }
    if (options.forbidHeaderBreaks && /[\r\n]/.test(item)) {
      fail(`${label}.${key} must not contain CR/LF characters`);
    }
    out[key] = item;
  }
  return out;
}

function validateBootstrapOidc(
  raw: unknown,
  label = "profile.bootstrapOidc",
): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    fail(`${label} must be an object`);
  }
  for (const key of Object.keys(raw)) {
    if (!BOOTSTRAP_OIDC_KEYS.has(key)) {
      fail(`${label} has unknown key "${key}"`);
    }
  }
  const clientId = requireNonEmptyString(raw.clientId, `${label}.clientId`);
  const out: Record<string, unknown> = { clientId };
  if (raw.issuer !== undefined) {
    out.issuer = normalizeHttpUrl(raw.issuer, `${label}.issuer`);
  }
  if (raw.authorizationUrl !== undefined) {
    out.authorizationUrl = normalizeHttpUrl(
      raw.authorizationUrl,
      `${label}.authorizationUrl`,
    );
  }
  if (raw.tokenUrl !== undefined) {
    out.tokenUrl = normalizeHttpUrl(raw.tokenUrl, `${label}.tokenUrl`);
  }
  if (raw.scopes !== undefined) {
    if (typeof raw.scopes !== "string") {
      fail(`${label}.scopes must be a string`);
    }
    if (/[\x00-\x1f\x7f]/.test(raw.scopes)) {
      fail(`${label}.scopes must not contain control characters`);
    }
    out.scopes = raw.scopes;
  }
  if (raw.redirectPort !== undefined) {
    if (
      typeof raw.redirectPort !== "number" ||
      !Number.isInteger(raw.redirectPort) ||
      raw.redirectPort < 1 ||
      raw.redirectPort > 65535
    ) {
      fail(`${label}.redirectPort must be an integer between 1 and 65535`);
    }
    out.redirectPort = raw.redirectPort;
  }
  if (raw.redirectHost !== undefined) {
    if (raw.redirectHost !== "127.0.0.1" && raw.redirectHost !== "localhost") {
      fail(`${label}.redirectHost must be "127.0.0.1" or "localhost"`);
    }
    out.redirectHost = raw.redirectHost;
  }
  if (raw.additionalRedirectReferrerHosts !== undefined) {
    if (typeof raw.additionalRedirectReferrerHosts !== "string") {
      fail(`${label}.additionalRedirectReferrerHosts must be a string`);
    }
    out.additionalRedirectReferrerHosts =
      raw.additionalRedirectReferrerHosts;
  }
  const hasIssuer = out.issuer !== undefined;
  const hasUrls =
    out.authorizationUrl !== undefined && out.tokenUrl !== undefined;
  if (!hasIssuer && !hasUrls) {
    fail(
      `${label} requires an issuer or both authorizationUrl and tokenUrl`,
    );
  }
  if (
    (out.authorizationUrl !== undefined) !== (out.tokenUrl !== undefined)
  ) {
    fail(`${label} must set authorizationUrl and tokenUrl together`);
  }
  return out;
}

function validateModelEntry(
  raw: unknown,
  index: number,
): Record<string, unknown> {
  const label = `profile.inferenceModels[${index}]`;
  if (!isPlainObject(raw)) {
    fail(`${label} must be an object`);
  }
  for (const key of Object.keys(raw)) {
    if (!MODEL_ENTRY_KEYS.has(key)) {
      fail(`${label} has unknown key "${key}"`);
    }
  }
  const name = raw.name;
  if (typeof name !== "string" || !name) {
    fail(`${label}.name must be a non-empty string`);
  }
  if (name.length > MAX_MODEL_NAME_LENGTH) {
    fail(`${label}.name is too long`);
  }
  if (!/^[a-z0-9][a-z0-9/_-]*$/.test(name)) {
    fail(
      `${label}.name "${name}" must match ^[a-z0-9][a-z0-9/_-]*$`,
    );
  }
  const out: Record<string, unknown> = { name };
  if (raw.labelOverride !== undefined) {
    if (typeof raw.labelOverride !== "string") {
      fail(`${label}.labelOverride must be a string`);
    }
    out.labelOverride = raw.labelOverride;
  }
  if (raw.behavesAs !== undefined) {
    if (typeof raw.behavesAs !== "string" || !raw.behavesAs.trim()) {
      fail(`${label}.behavesAs must be a non-empty string`);
    }
    out.behavesAs = raw.behavesAs;
  }
  if (raw.maxEffort !== undefined) {
    if (typeof raw.maxEffort !== "string" || !raw.maxEffort.trim()) {
      fail(`${label}.maxEffort must be a non-empty string`);
    }
    out.maxEffort = raw.maxEffort;
  }
  if (raw.supports1m !== undefined) {
    if (typeof raw.supports1m !== "boolean") {
      fail(`${label}.supports1m must be a boolean`);
    }
    out.supports1m = raw.supports1m;
  }
  return out;
}

/**
 * Strictly validate a managed-profile object for one credential kind. Returns a
 * fresh object containing only whitelisted keys, so callers can safely merge it
 * without spreading unknown or stale fields.
 */
function validateProfile(
  raw: unknown,
  credentialKind: DesktopCredentialKind,
): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    fail("profile must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_PROFILE_KEYS.has(key)) {
      fail(`profile contains unknown key "${key}"`);
    }
  }

  const out: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    switch (key) {
      case "inferenceProvider":
        if (value !== "gateway") {
          fail('profile.inferenceProvider must be "gateway"');
        }
        out[key] = value;
        break;
      case "inferenceGatewayBaseUrl":
        out[key] = normalizeHttpUrl(value, "profile.inferenceGatewayBaseUrl", {
          stripTrailingSlash: true,
        });
        break;
      case "inferenceGatewayAuthScheme":
        if (value !== "bearer" && value !== "x-api-key") {
          fail(
            'profile.inferenceGatewayAuthScheme must be "bearer" or "x-api-key"',
          );
        }
        out[key] = value;
        break;
      case "inferenceCredentialKind":
        if (!isCredentialKind(value)) {
          fail(
            'profile.inferenceCredentialKind must be one of "static", "helper-script", "interactive", "external-idp"',
          );
        }
        if (value !== credentialKind) {
          fail(
            `profile.inferenceCredentialKind "${value}" does not match credentialKind "${credentialKind}"`,
          );
        }
        out[key] = value;
        break;
      case "inferenceGatewayApiKey":
        if (typeof value !== "string" || !value.trim()) {
          fail("profile.inferenceGatewayApiKey must be a non-empty string");
        }
        out[key] = value;
        break;
      case "inferenceCredentialHelper":
        if (typeof value !== "string" || !value.trim()) {
          fail("profile.inferenceCredentialHelper must be a non-empty string");
        }
        out[key] = value;
        break;
      case "inferenceCredentialHelperArgs":
        out[key] = validateStringArray(
          value,
          "profile.inferenceCredentialHelperArgs",
        );
        break;
      case "inferenceCredentialHelperTtlSec":
      case "inferenceCredentialHelperTimeoutSec":
      case "inferenceSessionLifetimeSec":
      case "inferenceStreamIdleTimeoutSec":
        if (!isPositiveInt(value)) {
          fail(`profile.${key} must be a positive integer`);
        }
        out[key] = value;
        break;
      case "inferenceCredentialHelperWindows":
        if (typeof value !== "string" || !value.trim()) {
          fail(
            "profile.inferenceCredentialHelperWindows must be a non-empty string",
          );
        }
        out[key] = value;
        break;
      case "inferenceIdpOidc":
        out[key] = validateOidc(value);
        break;
      case "inferenceIdpAuthFlow":
        if (value !== "browser" && value !== "broker") {
          fail('profile.inferenceIdpAuthFlow must be "browser" or "broker"');
        }
        out[key] = value;
        break;
      case "inferenceModels":
        if (!Array.isArray(value)) {
          fail("profile.inferenceModels must be an array");
        }
        if (value.length > MAX_MODELS) {
          fail(
            `profile.inferenceModels must contain at most ${MAX_MODELS} entries`,
          );
        }
        out[key] = value.map((entry, index) =>
          validateModelEntry(entry, index),
        );
        break;
      case "modelDiscoveryEnabled":
      case "modelCatalogEnabled":
      case "disableDeploymentModeChooser":
        if (typeof value !== "boolean") {
          fail(`profile.${key} must be a boolean`);
        }
        out[key] = value;
        break;
      case "deploymentMode":
        if (value !== "3p") {
          fail('profile.deploymentMode must be "3p"');
        }
        out[key] = value;
        break;
      case "bootstrapEnabled":
      case "trustBootstrapDelivery":
        if (typeof value !== "boolean") {
          fail(`profile.${key} must be a boolean`);
        }
        out[key] = value;
        break;
      case "bootstrapUrl":
        out[key] = normalizeHttpUrl(value, "profile.bootstrapUrl");
        break;
      case "bootstrapHeadersHelper":
        out[key] = requireNonEmptyString(
          value,
          "profile.bootstrapHeadersHelper",
        );
        break;
      case "bootstrapHeaders":
        out[key] = validateStringRecord(value, "profile.bootstrapHeaders", {
          forbidHeaderBreaks: true,
        });
        break;
      case "bootstrapOidc":
        out[key] = validateBootstrapOidc(value);
        break;
      case "configRecheckIntervalMinutes":
        if (
          typeof value !== "number" ||
          !Number.isInteger(value) ||
          value < 2 ||
          value > 30
        ) {
          fail(
            "profile.configRecheckIntervalMinutes must be an integer between 2 and 30",
          );
        }
        out[key] = value;
        break;
      case "relaunchEnforcementHours":
        if (
          typeof value !== "number" ||
          !Number.isInteger(value) ||
          value < 0 ||
          value > 336
        ) {
          fail(
            "profile.relaunchEnforcementHours must be an integer between 0 and 336",
          );
        }
        out[key] = value;
        break;
      default:
        if (isDesktopManagedProfileKey(key)) {
          try {
            out[key] = validateDesktopManagedProfileEntry(
              key,
              value,
              `profile.${key}`,
            );
          } catch (error) {
            if (error instanceof EnterprisePolicyError) fail(error.message);
            throw error;
          }
          break;
        }
        // Unreachable because of the whitelist check above.
        fail(`profile contains unknown key "${key}"`);
    }
  }

  if (out.inferenceProvider === undefined) {
    fail("profile.inferenceProvider is required");
  }
  if (out.inferenceGatewayBaseUrl === undefined) {
    fail("profile.inferenceGatewayBaseUrl is required");
  }
  if (out.inferenceCredentialKind === undefined) {
    fail("profile.inferenceCredentialKind is required");
  }

  const hasApiKey = out.inferenceGatewayApiKey !== undefined;
  const helperKeys = [
    "inferenceCredentialHelper",
    "inferenceCredentialHelperArgs",
    "inferenceCredentialHelperTtlSec",
    "inferenceCredentialHelperTimeoutSec",
    "inferenceCredentialHelperWindows",
  ];
  const hasHelper = helperKeys.some((key) => out[key] !== undefined);
  const hasOidc =
    out.inferenceIdpOidc !== undefined || out.inferenceIdpAuthFlow !== undefined;
  const hasAuthScheme = out.inferenceGatewayAuthScheme !== undefined;

  if (credentialKind === "static") {
    if (!hasApiKey) {
      fail(
        'profile.inferenceGatewayApiKey is required for "static" credentials',
      );
    }
    if (hasHelper || hasOidc) {
      fail('helper/IdP profile fields are not valid for "static" credentials');
    }
  } else if (credentialKind === "helper-script") {
    if (out.inferenceCredentialHelper === undefined) {
      fail(
        'profile.inferenceCredentialHelper is required for "helper-script" credentials',
      );
    }
    if (hasApiKey || hasOidc) {
      fail(
        'API key/IdP profile fields are not valid for "helper-script" credentials',
      );
    }
  } else if (credentialKind === "interactive") {
    if (hasApiKey || hasHelper || hasOidc) {
      fail(
        'profile credentials are not valid for "interactive" sign-in (use "static", "helper-script", or "external-idp")',
      );
    }
    if (hasAuthScheme) {
      fail(
        'profile.inferenceGatewayAuthScheme is not valid for "interactive" sign-in',
      );
    }
  } else {
    // external-idp
    if (out.inferenceIdpOidc === undefined) {
      fail(
        'profile.inferenceIdpOidc is required for "external-idp" credentials',
      );
    }
    if (hasApiKey || hasHelper) {
      fail(
        'API key/helper profile fields are not valid for "external-idp" credentials',
      );
    }
    if (hasAuthScheme) {
      fail(
        'profile.inferenceGatewayAuthScheme is not valid for "external-idp" credentials',
      );
    }
  }

  return out;
}

function validateRelayDesktopConfig(raw: unknown): RelayDesktopConfig {
  if (!isPlainObject(raw)) {
    fail("desktop config must be a JSON object");
  }
  const allowedRoot = new Set([
    "format",
    "version",
    "createdAt",
    "baseUrl",
    "credentialKind",
    "modelCount",
    "profile",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowedRoot.has(key)) {
      fail(`desktop config contains unknown key "${key}"`);
    }
  }
  if (raw.format !== RELAY_DESKTOP_CONFIG_FORMAT) {
    fail(`desktop config format must be "${RELAY_DESKTOP_CONFIG_FORMAT}"`);
  }
  if (raw.version !== RELAY_DESKTOP_CONFIG_VERSION) {
    fail(
      `unsupported desktop config version: expected ${RELAY_DESKTOP_CONFIG_VERSION}`,
    );
  }
  if (
    typeof raw.createdAt !== "string" ||
    !raw.createdAt.trim() ||
    Number.isNaN(Date.parse(raw.createdAt))
  ) {
    fail("desktop config createdAt must be an ISO timestamp string");
  }
  const baseUrl = normalizeHttpUrl(raw.baseUrl, "baseUrl", {
    stripTrailingSlash: true,
  });
  if (!isCredentialKind(raw.credentialKind)) {
    fail(
      'desktop config credentialKind must be one of "static", "helper-script", "interactive", "external-idp"',
    );
  }
  const credentialKind = raw.credentialKind;
  if (
    typeof raw.modelCount !== "number" ||
    !Number.isInteger(raw.modelCount) ||
    raw.modelCount < 0
  ) {
    fail("desktop config modelCount must be a non-negative integer");
  }
  const profile = validateProfile(raw.profile, credentialKind);

  return {
    format: RELAY_DESKTOP_CONFIG_FORMAT,
    version: RELAY_DESKTOP_CONFIG_VERSION,
    createdAt: raw.createdAt,
    baseUrl,
    credentialKind,
    modelCount: raw.modelCount,
    profile,
  };
}

/** Encode a validated desktop config as standard base64 JSON. */
export function encodeDesktopConfig(config: RelayDesktopConfig): string {
  const validated = validateRelayDesktopConfig(config);
  return Buffer.from(JSON.stringify(validated), "utf8").toString("base64");
}

/** Decode and strictly validate a base64 (or base64url) desktop config. */
export function decodeDesktopConfig(base64: string): RelayDesktopConfig {
  if (typeof base64 !== "string") {
    fail("base64 config must be a string");
  }
  let normalized = base64.replace(/\s+/g, "");
  if (!normalized) {
    fail("base64 config is empty");
  }
  if (normalized.length > MAX_DESKTOP_CONFIG_BASE64_LENGTH) {
    fail("base64 config is too large");
  }
  // Accept base64url as well as standard base64.
  normalized = normalized.replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    fail("base64 config contains invalid characters");
  }
  const unpadded = normalized.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) {
    fail("base64 config is malformed");
  }
  normalized = unpadded + "=".repeat((4 - (unpadded.length % 4)) % 4);

  const text = Buffer.from(normalized, "base64").toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail("desktop config is not valid JSON");
  }
  return validateRelayDesktopConfig(parsed);
}

/**
 * Build the Claude Desktop `inferenceModels` entries from the current catalog.
 *
 * Mirrors `/v1/models`: public IDs come from `publicIdFor` so models use the
 * same Claude-safe aliases when exposure is enabled. IDs Claude Desktop's
 * validator would reject are skipped.
 */
export async function resolveDesktopModels(
  selection: DesktopModelSelection = "all",
): Promise<DesktopModelEntry[]> {
  if (
    selection !== "all" &&
    selection !== "visible" &&
    !Array.isArray(selection)
  ) {
    fail('models must be "all", "visible", or an array of model IDs');
  }
  if (
    Array.isArray(selection) &&
    selection.some((item) => typeof item !== "string")
  ) {
    fail("models array must contain strings");
  }

  const catalog = await getCatalog();
  const hidden = getHiddenModels();
  const mode = getClaudeExposure();
  const ids = buildPublicIdMap(catalog.models, mode);
  const family = buildFamilyMetadata(catalog.models, mode, getAliasTier());
  const wanted = Array.isArray(selection) ? new Set(selection) : null;

  const selected: CatalogModel[] = [];
  for (const model of catalog.models) {
    const publicId = publicIdFor(model, mode, ids);
    if (wanted) {
      if (!wanted.has(publicId)) continue;
    } else if (selection === "visible") {
      if (!isModelExposed(model, mode, hidden)) continue;
    }
    if (!isClaudeDesktopSafeModelId(publicId)) continue;
    selected.push(model);
  }

  const entries = new Map<string, DesktopModelEntry>();
  for (const model of selected) {
    const publicId = publicIdFor(model, mode, ids);
    if (entries.has(publicId)) continue;
    const tier = family.get(model.slug)?.tier;
    const behavesAs =
      (tier && TIER_BEHAVES_AS[tier]) || DEFAULT_BEHAVES_AS;
    const entry: DesktopModelEntry = {
      name: publicId,
      labelOverride: model.displayName || publicId,
      behavesAs,
      maxEffort: "medium",
    };
    if (model.supports1m) entry.supports1m = true;
    entries.set(publicId, entry);
  }

  return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function buildOidcProfile(raw: unknown): {
  oidc: Record<string, unknown>;
  authFlow?: "browser" | "broker";
} {
  if (!isPlainObject(raw)) {
    fail("oidc must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!OIDC_KEYS.has(key)) {
      fail(`oidc has unknown key "${key}"`);
    }
  }
  const clientId = requireNonEmptyString(raw.clientId, "oidc.clientId");
  const issuer = normalizeHttpUrl(raw.issuer, "oidc.issuer");
  const oidc: Record<string, unknown> = { clientId, issuer };

  if (raw.scopes !== undefined && raw.scopes !== null) {
    if (typeof raw.scopes !== "string") {
      fail("oidc.scopes must be a string");
    }
    oidc.scopes = raw.scopes;
  }
  if (raw.bearerTokenType !== undefined && raw.bearerTokenType !== null) {
    if (
      raw.bearerTokenType !== "id_token" &&
      raw.bearerTokenType !== "access_token"
    ) {
      fail('oidc.bearerTokenType must be "id_token" or "access_token"');
    }
    oidc.bearerTokenType = raw.bearerTokenType;
  }
  if (
    raw.additionalRedirectReferrerHosts !== undefined &&
    raw.additionalRedirectReferrerHosts !== null
  ) {
    if (typeof raw.additionalRedirectReferrerHosts !== "string") {
      fail("oidc.additionalRedirectReferrerHosts must be a string");
    }
    oidc.additionalRedirectReferrerHosts =
      raw.additionalRedirectReferrerHosts;
  }
  if (raw.authorizationUrl !== undefined && raw.authorizationUrl !== null) {
    oidc.authorizationUrl = normalizeHttpUrl(
      raw.authorizationUrl,
      "oidc.authorizationUrl",
    );
  }
  if (raw.tokenUrl !== undefined && raw.tokenUrl !== null) {
    oidc.tokenUrl = normalizeHttpUrl(raw.tokenUrl, "oidc.tokenUrl");
  }

  let authFlow: "browser" | "broker" | undefined;
  if (raw.authFlow !== undefined && raw.authFlow !== null) {
    if (raw.authFlow !== "browser" && raw.authFlow !== "broker") {
      fail('oidc.authFlow must be "browser" or "broker"');
    }
    authFlow = raw.authFlow;
  }
  return { oidc, authFlow };
}

/**
 * Build a complete desktop config from admin/CLI options plus the live model
 * catalog. Never logs or echoes the static key beyond returning it in the
 * validated profile.
 */
export async function buildDesktopConfig(
  input: DesktopConfigInput = {},
  origin: string,
): Promise<RelayDesktopConfig> {
  if (!isPlainObject(input)) {
    fail("desktop config options must be an object");
  }
  const raw = input as Record<string, unknown>;

  const baseUrl =
    raw.base_url !== undefined && raw.base_url !== null
      ? normalizeHttpUrl(raw.base_url, "base_url", { stripTrailingSlash: true })
      : normalizeHttpUrl(origin, "origin", { stripTrailingSlash: true });

  const hasOidc = raw.oidc !== undefined && raw.oidc !== null;
  const hasHelper =
    raw.helper_script_path !== undefined && raw.helper_script_path !== null;
  const hasApiKey = raw.api_key !== undefined && raw.api_key !== null;

  let credentialKind: DesktopCredentialKind;
  if (
    raw.credential_kind !== undefined &&
    raw.credential_kind !== null &&
    raw.credential_kind !== ""
  ) {
    if (!isCredentialKind(raw.credential_kind)) {
      fail(
        'credential_kind must be one of "static", "helper-script", "interactive", "external-idp"',
      );
    }
    credentialKind = raw.credential_kind;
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

  let authScheme: DesktopAuthScheme | undefined;
  if (raw.auth_scheme !== undefined && raw.auth_scheme !== null) {
    if (raw.auth_scheme !== "bearer" && raw.auth_scheme !== "x-api-key") {
      fail('auth_scheme must be "bearer" or "x-api-key"');
    }
    authScheme = raw.auth_scheme;
    if (credentialKind === "interactive" || credentialKind === "external-idp") {
      fail(`auth_scheme is not valid for credential_kind "${credentialKind}"`);
    }
  }

  const profile: Record<string, unknown> = {
    inferenceProvider: "gateway",
    inferenceGatewayBaseUrl: baseUrl,
  };

  if (credentialKind === "static" || credentialKind === "helper-script") {
    profile.inferenceGatewayAuthScheme = authScheme ?? "bearer";
  }
  profile.inferenceCredentialKind = credentialKind;

  if (credentialKind === "static") {
    profile.inferenceGatewayApiKey = requireNonEmptyString(
      raw.api_key,
      "api_key",
    );
  } else if (credentialKind === "helper-script") {
    const helperPath = raw.helper_script_path;
    if (typeof helperPath !== "string" || !helperPath.trim()) {
      fail("helper_script_path must be a non-empty string");
    }
    profile.inferenceCredentialHelper = helperPath.trim();
    if (raw.helper_script_args !== undefined && raw.helper_script_args !== null) {
      const args = validateStringArray(
        raw.helper_script_args,
        "helper_script_args",
      );
      if (args.length > 0) profile.inferenceCredentialHelperArgs = args;
    }
    const ttl = optionalPositiveInt(raw.helper_ttl_sec, "helper_ttl_sec");
    if (ttl !== undefined) profile.inferenceCredentialHelperTtlSec = ttl;
    const timeout = optionalPositiveInt(
      raw.helper_timeout_sec,
      "helper_timeout_sec",
    );
    if (timeout !== undefined) {
      profile.inferenceCredentialHelperTimeoutSec = timeout;
    }
  } else if (credentialKind === "external-idp") {
    if (!hasOidc) {
      fail('credential_kind "external-idp" requires oidc');
    }
    const built = buildOidcProfile(raw.oidc);
    profile.inferenceIdpOidc = built.oidc;
    if (built.authFlow) profile.inferenceIdpAuthFlow = built.authFlow;
  }

  const selection =
    raw.models === undefined || raw.models === null ? "all" : raw.models;
  if (
    selection !== "all" &&
    selection !== "visible" &&
    !Array.isArray(selection)
  ) {
    fail('models must be "all", "visible", or an array of model IDs');
  }
  if (
    Array.isArray(selection) &&
    selection.some((item) => typeof item !== "string")
  ) {
    fail("models array must contain strings");
  }
  const entries = await resolveDesktopModels(
    selection as DesktopModelSelection,
  );
  profile.inferenceModels = entries;
  profile.deploymentMode = "3p";
  profile.disableDeploymentModeChooser = true;
  profile.modelDiscoveryEnabled = true;
  profile.modelCatalogEnabled = false;

  const sessionLifetime = optionalPositiveInt(
    raw.session_lifetime_sec,
    "session_lifetime_sec",
  );
  if (sessionLifetime !== undefined) {
    profile.inferenceSessionLifetimeSec = sessionLifetime;
  }
  const streamIdle = optionalPositiveInt(
    raw.stream_idle_timeout_sec,
    "stream_idle_timeout_sec",
  );
  if (streamIdle !== undefined) {
    profile.inferenceStreamIdleTimeoutSec = streamIdle;
  }

  for (const [inputKey, profileKey] of BOOTSTRAP_INPUT_KEYS) {
    if (raw[inputKey] !== undefined && raw[inputKey] !== null) {
      profile[profileKey] = raw[inputKey];
    }
  }

  // Merge the current enterprise managed profile (MCP servers, skills,
  // plugins, raw Desktop overrides). Its whitelist excludes inference and
  // credential keys, so it cannot override Relay's connection fields.
  let enterpriseProfile: Record<string, unknown> = {};
  try {
    enterpriseProfile = buildDesktopManagedProfile();
  } catch (error) {
    if (error instanceof EnterprisePolicyError) fail(error.message);
    throw error;
  }
  for (const [key, value] of Object.entries(enterpriseProfile)) {
    if (ALLOWED_PROFILE_KEYS.has(key)) {
      profile[key] = value;
    }
  }

  const validatedProfile = validateProfile(profile, credentialKind);

  return {
    format: RELAY_DESKTOP_CONFIG_FORMAT,
    version: RELAY_DESKTOP_CONFIG_VERSION,
    createdAt: new Date().toISOString(),
    baseUrl,
    credentialKind,
    modelCount: entries.length,
    profile: validatedProfile,
  };
}

/**
 * Merge a validated desktop config into an existing Claude Desktop 3p profile.
 *
 * All managed-profile keys owned by Relay are removed from the existing object
 * first (so switching credential kinds never leaves a stale key or helper
 * behind), then the new profile is applied on top. Unrelated keys such as
 * `managedMcpServers`, `allowedPluginMarketplaces`, and `preferences` are
 * preserved. Neither input is mutated.
 */
export function mergeDesktopProfile(
  config: RelayDesktopConfig,
  existing: Record<string, unknown> = {},
): Record<string, unknown> {
  const validated = validateRelayDesktopConfig(config);
  if (!isPlainObject(existing)) {
    fail("existing profile must be an object");
  }
  const merged: Record<string, unknown> = { ...existing };
  for (const key of RELAY_OWNED_PROFILE_KEYS) {
    delete merged[key];
  }
  for (const [key, value] of Object.entries(validated.profile)) {
    merged[key] = value;
  }
  return merged;
}
