#!/usr/bin/env node
/**
 * Relay Claude Desktop 3P config applier.
 *
 * Applies a base64 `relay-desktop-config` setup bundle to Claude Desktop's
 * local 3P configLibrary:
 *   - <app-data>/configLibrary/<profile-id>.json  (merged managed profile)
 *   - <app-data>/configLibrary/_meta.json         (appliedId + entries)
 *   - <app-data>/claude_desktop_config.json        (deploymentMode: "3p")
 *
 * Usage:
 *   relay-apply-desktop-config <base64-bundle>
 *   relay-apply-desktop-config --bundle <base64-bundle>
 *   relay-apply-desktop-config --from-file bundle.txt
 *   relay-apply-desktop-config --stdin
 *
 * Options:
 *   --config-library <dir>     Override the Claude Desktop configLibrary dir
 *   --claude-user-data-dir <dir>  Override Claude Desktop userData dir
 *   --profile-id <id>          Override the saved profile id
 *   --name <name>              Entry name shown in Claude Desktop
 *   --dry-run                  Validate and print what would change
 *   --json                     Machine-readable output
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, posix, resolve, win32 } from "node:path";
import { pathToFileURL } from "node:url";

export const RELAY_DESKTOP_CONFIG_FORMAT = "relay-desktop-config";
export const RELAY_DESKTOP_CONFIG_VERSION = 1;
export const RELAY_DESKTOP_PROFILE_ID =
  "00000000-0000-4000-8000-00000000e1a0";
export const RELAY_DESKTOP_PROFILE_NAME = "Relay";

const MAX_DESKTOP_CONFIG_BASE64_LENGTH = 2 * 1024 * 1024;
const MAX_MODELS = 5000;
const MAX_MODEL_NAME_LENGTH = 256;

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CREDENTIAL_KINDS = new Set([
  "static",
  "helper-script",
  "interactive",
  "external-idp",
]);

/** Keep in sync with src/desktop-config.ts RELAY_OWNED_PROFILE_KEYS. */
export const RELAY_OWNED_PROFILE_KEYS = [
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
];

/** Keep in sync with src/enterprise-policy.ts DESKTOP_MANAGED_PROFILE_KEYS. */
export const DESKTOP_MANAGED_PROFILE_KEYS = [
  "managedMcpServers",
  "allowedPluginMarketplaces",
  "orgPluginSettings",
  "claudeCodeSettings",
  "overrideClaudeCodeSettings",
  "disableBundledSkills",
  "skillBundles",
  "userPluginMarketplacesEnabled",
  "userPluginUploadsEnabled",
  "isLocalDevMcpEnabled",
  "allowedPluginMcpServers",
  "deniedPluginMcpServers",
  "mcpToolTimeoutSec",
  "toolSearchEnabled",
  "organizationInstructions",
  "organizationAnnouncement",
  "skillCreationEnabled",
  "skillScanningEnabled",
  "skillScanningAllowedFingerprints",
  "allowManagedHooksOnly",
  "allowManagedPermissionRulesOnly",
  "disableBypassPermissionsMode",
  "codeDefaultPermissionMode",
  "claudeCodeProcessWrapperEnabled",
  "disableSideloadFlags",
  "disableCommandPluginSources",
  "coworkEgressAllowedHosts",
];

const ALLOWED_PROFILE_KEYS = new Set([
  ...RELAY_OWNED_PROFILE_KEYS,
  ...DESKTOP_MANAGED_PROFILE_KEYS,
]);

const ALLOWED_ROOT_KEYS = new Set([
  "format",
  "version",
  "createdAt",
  "baseUrl",
  "credentialKind",
  "modelCount",
  "profile",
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

const MANAGED_BOOLEAN_KEYS = new Set([
  "disableBundledSkills",
  "userPluginMarketplacesEnabled",
  "userPluginUploadsEnabled",
  "isLocalDevMcpEnabled",
  "toolSearchEnabled",
  "skillCreationEnabled",
  "skillScanningEnabled",
  "allowManagedHooksOnly",
  "allowManagedPermissionRulesOnly",
  "disableBypassPermissionsMode",
  "claudeCodeProcessWrapperEnabled",
  "disableSideloadFlags",
  "disableCommandPluginSources",
]);

const MANAGED_STRING_KEYS = new Set([
  "organizationInstructions",
  "organizationAnnouncement",
  "codeDefaultPermissionMode",
]);

const MANAGED_OBJECT_KEYS = new Set([
  "claudeCodeSettings",
  "overrideClaudeCodeSettings",
  "orgPluginSettings",
]);

const MANAGED_STRING_ARRAY_KEYS = new Set([
  "allowedPluginMcpServers",
  "deniedPluginMcpServers",
  "skillScanningAllowedFingerprints",
  "coworkEgressAllowedHosts",
]);

const MANAGED_ANY_ARRAY_KEYS = new Set([
  "allowedPluginMarketplaces",
  "skillBundles",
]);

export class DesktopConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "DesktopConfigError";
  }
}

function fail(message) {
  throw new DesktopConfigError(message);
}

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function requireNonEmptyString(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    fail(`${label} must be a non-empty string`);
  }
  return value;
}

function normalizeHttpUrl(value, label, { stripTrailingSlash = false } = {}) {
  if (typeof value !== "string" || !value.trim()) {
    fail(`${label} must be a non-empty http(s) URL`);
  }
  let normalized = value.trim();
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    fail(`${label} must be a valid http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail(`${label} must use http or https`);
  }
  if (!parsed.hostname) fail(`${label} must include a hostname`);
  if (parsed.username || parsed.password) {
    fail(`${label} must not include credentials`);
  }
  if (parsed.search || parsed.hash) {
    fail(`${label} must not include a query string or fragment`);
  }
  if (stripTrailingSlash) normalized = normalized.replace(/\/+$/, "");
  return normalized;
}

function validateStringArray(value, label) {
  if (!Array.isArray(value)) fail(`${label} must be an array of strings`);
  if (value.length > 256) fail(`${label} has too many entries`);
  return value.map((item) => {
    if (typeof item !== "string") fail(`${label} must be an array of strings`);
    return item;
  });
}

function validateOidc(raw) {
  if (!isPlainObject(raw)) fail("profile.inferenceIdpOidc must be an object");
  for (const key of Object.keys(raw)) {
    if (!OIDC_KEYS.has(key)) {
      fail(`profile.inferenceIdpOidc has unknown key "${key}"`);
    }
  }
  const out = {
    clientId: requireNonEmptyString(
      raw.clientId,
      "profile.inferenceIdpOidc.clientId",
    ),
    issuer: normalizeHttpUrl(
      raw.issuer,
      "profile.inferenceIdpOidc.issuer",
    ),
  };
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
    out.additionalRedirectReferrerHosts =
      raw.additionalRedirectReferrerHosts;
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

function validateStringRecord(value, label, options = {}) {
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
  const out = {};
  for (const key of keys) {
    if (!key || key.length > maxKeyLength || /[\x00-\x1f\x7f]/.test(key)) {
      fail(
        `${label} keys must be non-empty printable strings (max ${maxKeyLength} characters)`,
      );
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

function validateBootstrapOidc(raw, label = "profile.bootstrapOidc") {
  if (!isPlainObject(raw)) fail(`${label} must be an object`);
  for (const key of Object.keys(raw)) {
    if (!BOOTSTRAP_OIDC_KEYS.has(key)) {
      fail(`${label} has unknown key "${key}"`);
    }
  }
  const clientId = requireNonEmptyString(raw.clientId, `${label}.clientId`);
  const out = { clientId };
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
    fail(`${label} requires an issuer or both authorizationUrl and tokenUrl`);
  }
  if ((out.authorizationUrl !== undefined) !== (out.tokenUrl !== undefined)) {
    fail(`${label} must set authorizationUrl and tokenUrl together`);
  }
  return out;
}

function validateModelEntry(raw, index) {
  const label = `profile.inferenceModels[${index}]`;
  if (!isPlainObject(raw)) fail(`${label} must be an object`);
  for (const key of Object.keys(raw)) {
    if (!MODEL_ENTRY_KEYS.has(key)) {
      fail(`${label} has unknown key "${key}"`);
    }
  }
  const name = raw.name;
  if (typeof name !== "string" || !name) {
    fail(`${label}.name must be a non-empty string`);
  }
  if (name.length > MAX_MODEL_NAME_LENGTH) fail(`${label}.name is too long`);
  if (!/^[a-z0-9][a-z0-9/_-]*$/.test(name)) {
    fail(`${label}.name "${name}" must match ^[a-z0-9][a-z0-9/_-]*$`);
  }
  const out = { name };
  for (const key of ["labelOverride", "behavesAs", "maxEffort"]) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== "string") {
        fail(`${label}.${key} must be a string`);
      }
      if (key !== "labelOverride" && !raw[key].trim()) {
        fail(`${label}.${key} must be a non-empty string`);
      }
      out[key] = raw[key];
    }
  }
  if (raw.supports1m !== undefined) {
    if (typeof raw.supports1m !== "boolean") {
      fail(`${label}.supports1m must be a boolean`);
    }
    out.supports1m = raw.supports1m;
  }
  return out;
}

function validateManagedEntry(key, value) {
  if (MANAGED_BOOLEAN_KEYS.has(key)) {
    if (typeof value !== "boolean") fail(`profile.${key} must be a boolean`);
    return value;
  }
  if (MANAGED_STRING_KEYS.has(key)) {
    if (typeof value !== "string") fail(`profile.${key} must be a string`);
    if (value.length > 100_000) fail(`profile.${key} is too long`);
    return value;
  }
  if (MANAGED_OBJECT_KEYS.has(key)) {
    if (!isPlainObject(value)) fail(`profile.${key} must be an object`);
    return value;
  }
  if (MANAGED_STRING_ARRAY_KEYS.has(key)) {
    return validateStringArray(value, `profile.${key}`);
  }
  if (MANAGED_ANY_ARRAY_KEYS.has(key)) {
    if (!Array.isArray(value)) fail(`profile.${key} must be an array`);
    if (value.length > 1000) fail(`profile.${key} has too many entries`);
    return value;
  }
  if (key === "mcpToolTimeoutSec") {
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value <= 0
    ) {
      fail("profile.mcpToolTimeoutSec must be a positive integer");
    }
    return value;
  }
  if (key === "managedMcpServers") {
    if (!Array.isArray(value)) {
      fail("profile.managedMcpServers must be an array");
    }
    if (value.length > 100) {
      fail("profile.managedMcpServers supports at most 100 servers");
    }
    const names = new Set();
    for (const [index, entry] of value.entries()) {
      if (!isPlainObject(entry)) {
        fail(`profile.managedMcpServers[${index}] must be an object`);
      }
      if (typeof entry.name !== "string" || !entry.name) {
        fail(`profile.managedMcpServers[${index}].name is required`);
      }
      if (names.has(entry.name)) {
        fail(
          `profile.managedMcpServers has duplicate server name "${entry.name}"`,
        );
      }
      names.add(entry.name);
    }
    return value;
  }
  return value;
}

function validateProfile(raw, credentialKind) {
  if (!isPlainObject(raw)) fail("profile must be an object");
  for (const key of Object.keys(raw)) {
    if (DANGEROUS_KEYS.has(key) || !ALLOWED_PROFILE_KEYS.has(key)) {
      fail(`profile contains unknown key "${key}"`);
    }
  }
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    switch (key) {
      case "inferenceProvider":
        if (value !== "gateway") {
          fail('profile.inferenceProvider must be "gateway"');
        }
        out[key] = value;
        break;
      case "inferenceGatewayBaseUrl":
        out[key] = normalizeHttpUrl(
          value,
          "profile.inferenceGatewayBaseUrl",
          { stripTrailingSlash: true },
        );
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
        if (!CREDENTIAL_KINDS.has(value)) {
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
        out[key] = requireNonEmptyString(
          value,
          "profile.inferenceGatewayApiKey",
        );
        break;
      case "inferenceCredentialHelper":
        out[key] = requireNonEmptyString(
          value,
          "profile.inferenceCredentialHelper",
        );
        break;
      case "inferenceCredentialHelperWindows":
        out[key] = requireNonEmptyString(
          value,
          "profile.inferenceCredentialHelperWindows",
        );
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
        if (
          typeof value !== "number" ||
          !Number.isInteger(value) ||
          value <= 0
        ) {
          fail(`profile.${key} must be a positive integer`);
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
        if (value !== "3p") fail('profile.deploymentMode must be "3p"');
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
        if (!DESKTOP_MANAGED_PROFILE_KEYS.includes(key)) {
          fail(`profile contains unknown key "${key}"`);
        }
        out[key] = validateManagedEntry(key, value);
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
    if (out.inferenceIdpOidc === undefined) {
      fail('profile.inferenceIdpOidc is required for "external-idp" credentials');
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

export function validateDesktopConfigObject(raw) {
  if (!isPlainObject(raw)) fail("desktop config must be a JSON object");
  for (const key of Object.keys(raw)) {
    if (DANGEROUS_KEYS.has(key) || !ALLOWED_ROOT_KEYS.has(key)) {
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
  if (!CREDENTIAL_KINDS.has(raw.credentialKind)) {
    fail(
      'desktop config credentialKind must be one of "static", "helper-script", "interactive", "external-idp"',
    );
  }
  if (
    typeof raw.modelCount !== "number" ||
    !Number.isInteger(raw.modelCount) ||
    raw.modelCount < 0
  ) {
    fail("desktop config modelCount must be a non-negative integer");
  }
  return {
    format: RELAY_DESKTOP_CONFIG_FORMAT,
    version: RELAY_DESKTOP_CONFIG_VERSION,
    createdAt: raw.createdAt,
    baseUrl,
    credentialKind: raw.credentialKind,
    modelCount: raw.modelCount,
    profile: validateProfile(raw.profile, raw.credentialKind),
  };
}

export function decodeDesktopBundle(input) {
  if (typeof input !== "string") fail("base64 config must be a string");
  let normalized = input.replace(/\s+/g, "");
  if (!normalized) fail("base64 config is empty");
  if (normalized.length > MAX_DESKTOP_CONFIG_BASE64_LENGTH) {
    fail("base64 config is too large");
  }
  normalized = normalized.replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    fail("base64 config contains invalid characters");
  }
  const unpadded = normalized.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) fail("base64 config is malformed");
  normalized = unpadded + "=".repeat((4 - (unpadded.length % 4)) % 4);
  const text = Buffer.from(normalized, "base64").toString("utf8");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail("desktop config is not valid JSON");
  }
  return validateDesktopConfigObject(parsed);
}

export function mergeDesktopProfilePayload(config, existing = {}) {
  const validated = validateDesktopConfigObject(config);
  if (!isPlainObject(existing)) {
    fail("existing profile must be an object");
  }
  const merged = {};
  for (const [key, value] of Object.entries(existing)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    merged[key] = value;
  }
  for (const key of RELAY_OWNED_PROFILE_KEYS) delete merged[key];
  for (const [key, value] of Object.entries(validated.profile)) {
    merged[key] = value;
  }
  return merged;
}

export function resolveClaudeDesktopPaths(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const pp = platform === "win32" ? win32 : posix;

  if (options.configLibrary) {
    const configLibraryDir = pp.resolve(options.configLibrary);
    const appDataDir = pp.dirname(configLibraryDir);
    return {
      appDataDir,
      configLibraryDir,
      profilePath: pp.join(configLibraryDir, `${options.profileId ?? RELAY_DESKTOP_PROFILE_ID}.json`),
      metaPath: pp.join(configLibraryDir, "_meta.json"),
      desktopConfigPath: pp.join(appDataDir, "claude_desktop_config.json"),
    };
  }

  const userDataOverride =
    options.claudeUserDataDir || env.CLAUDE_USER_DATA_DIR || "";
  let appDataDir;
  if (userDataOverride) {
    appDataDir = pp.resolve(userDataOverride);
  } else if (platform === "win32") {
    const local =
      env.LOCALAPPDATA || pp.join(home, "AppData", "Local");
    appDataDir = pp.join(local, "Claude-3p");
  } else if (platform === "darwin") {
    appDataDir = pp.join(home, "Library", "Application Support", "Claude-3p");
  } else {
    const configHome = env.XDG_CONFIG_HOME || pp.join(home, ".config");
    appDataDir = pp.join(configHome, "Claude-3p");
  }

  const configLibraryDir = pp.join(appDataDir, "configLibrary");
  const profileId = options.profileId ?? RELAY_DESKTOP_PROFILE_ID;
  return {
    appDataDir,
    configLibraryDir,
    profilePath: pp.join(configLibraryDir, `${profileId}.json`),
    metaPath: pp.join(configLibraryDir, "_meta.json"),
    desktopConfigPath: pp.join(appDataDir, "claude_desktop_config.json"),
  };
}

function readJsonObjectIfExists(path, label) {
  if (!existsSync(path)) return {};
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail(
      `${label} at ${path} is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!isPlainObject(parsed)) fail(`${label} at ${path} must be a JSON object`);
  return parsed;
}

function atomicWriteJson(path, data, mode) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", {
      encoding: "utf8",
      mode,
    });
    try {
      chmodSync(tmp, mode);
    } catch {
      /* best effort on Windows */
    }
    renameSync(tmp, path);
  } catch (error) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* ignore cleanup */
    }
    throw error;
  }
}

export function applyDesktopConfig(input, options = {}) {
  const config =
    typeof input === "string"
      ? decodeDesktopBundle(input)
      : validateDesktopConfigObject(input);
  const profileId = options.profileId ?? RELAY_DESKTOP_PROFILE_ID;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(profileId)) {
    fail("profile id must be a simple identifier (letters, digits, _ or -)");
  }
  const entryName =
    typeof options.name === "string" && options.name.trim()
      ? options.name.trim()
      : RELAY_DESKTOP_PROFILE_NAME;
  const paths = resolveClaudeDesktopPaths({
    ...options,
    profileId,
  });

  const existingProfile = readJsonObjectIfExists(
    paths.profilePath,
    "existing profile",
  );
  const mergedProfile = mergeDesktopProfilePayload(config, existingProfile);

  const existingMeta = readJsonObjectIfExists(paths.metaPath, "configLibrary metadata");
  const existingEntries = Array.isArray(existingMeta.entries)
    ? existingMeta.entries
        .filter(
          (entry) =>
            isPlainObject(entry) &&
            typeof entry.id === "string" &&
            !DANGEROUS_KEYS.has(entry.id),
        )
        .map((entry) => ({ ...entry }))
    : [];
  let found = false;
  const entries = existingEntries.map((entry) => {
    if (entry.id !== profileId) return entry;
    found = true;
    return { ...entry, id: profileId, name: entryName };
  });
  if (!found) entries.push({ id: profileId, name: entryName });
  const meta = {
    ...existingMeta,
    appliedId: profileId,
    entries,
  };

  const existingDesktopConfig = readJsonObjectIfExists(
    paths.desktopConfigPath,
    "Claude Desktop config",
  );
  const desktopConfig = {
    ...existingDesktopConfig,
    deploymentMode: "3p",
  };

  const dryRun = !!options.dryRun;
  if (!dryRun) {
    atomicWriteJson(paths.profilePath, mergedProfile, 0o600);
    atomicWriteJson(paths.metaPath, meta, 0o600);
    atomicWriteJson(paths.desktopConfigPath, desktopConfig, 0o600);
  }

  return {
    ok: true,
    dryRun,
    configLibraryDir: paths.configLibraryDir,
    profilePath: paths.profilePath,
    metaPath: paths.metaPath,
    desktopConfigPath: paths.desktopConfigPath,
    profileId,
    entryName,
    credentialKind: config.credentialKind,
    baseUrl: config.baseUrl,
    modelCount: config.modelCount,
    profileKeys: Object.keys(mergedProfile),
  };
}

function parseArgs(argv) {
  const args = [...argv];
  if (args[0] === "apply-desktop-config" || args[0] === "desktop-config") {
    args.shift();
  }
  const options = {
    bundle: undefined,
    fromFile: undefined,
    stdin: false,
    configLibrary: undefined,
    claudeUserDataDir: undefined,
    profileId: undefined,
    name: undefined,
    dryRun: false,
    json: false,
    help: false,
  };
  const positional = [];
  const takeValue = (index, inline, flag) => {
    if (inline !== undefined) return [inline, index];
    if (index + 1 >= args.length) {
      throw new Error(`${flag} requires a value`);
    }
    return [args[index + 1], index + 1];
  };
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (!raw.startsWith("-") || raw === "-") {
      positional.push(raw);
      continue;
    }
    const eq = raw.indexOf("=");
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const inline = eq >= 0 ? raw.slice(eq + 1) : undefined;
    switch (flag) {
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--bundle": {
        const [value, next] = takeValue(i, inline, flag);
        options.bundle = value;
        i = next;
        break;
      }
      case "--from-file": {
        const [value, next] = takeValue(i, inline, flag);
        options.fromFile = value;
        i = next;
        break;
      }
      case "--stdin":
        options.stdin = true;
        break;
      case "--config-library": {
        const [value, next] = takeValue(i, inline, flag);
        options.configLibrary = value;
        i = next;
        break;
      }
      case "--claude-user-data-dir":
      case "--user-data-dir": {
        const [value, next] = takeValue(i, inline, flag);
        options.claudeUserDataDir = value;
        i = next;
        break;
      }
      case "--profile-id": {
        const [value, next] = takeValue(i, inline, flag);
        options.profileId = value;
        i = next;
        break;
      }
      case "--name": {
        const [value, next] = takeValue(i, inline, flag);
        options.name = value;
        i = next;
        break;
      }
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--json":
        options.json = true;
        break;
      default:
        throw new Error(`unknown option: ${flag}`);
    }
  }
  if (positional.length > 1) {
    throw new Error("provide a single base64 bundle (or --from-file/--stdin)");
  }
  if (positional.length === 1) {
    if (options.bundle !== undefined) {
      throw new Error("bundle provided twice");
    }
    options.bundle = positional[0];
  }
  const sources = [
    options.bundle !== undefined,
    options.fromFile !== undefined,
    options.stdin,
  ].filter(Boolean).length;
  if (!options.help && sources !== 1) {
    throw new Error(
      "provide a bundle as an argument, --bundle, --from-file, or --stdin",
    );
  }
  return options;
}

const HELP_TEXT = `Relay Claude Desktop 3P config applier

Usage:
  relay-apply-desktop-config <base64-bundle>
  relay-apply-desktop-config --bundle <base64-bundle>
  relay-apply-desktop-config --from-file <path>
  relay-apply-desktop-config --stdin

Options:
  --config-library <dir>         Write to this Claude Desktop configLibrary dir
  --claude-user-data-dir <dir>   Use this Claude Desktop userData dir
  --profile-id <id>              Saved profile id (default: Relay profile id)
  --name <name>                  Entry name in Claude Desktop (default: Relay)
  --dry-run                      Validate and print the target without writing
  --json                         Print machine-readable JSON
  -h, --help                     Show this help

The applier updates Claude Desktop's local 3P configLibrary (profile JSON,
_meta.json appliedId/entries) and sets deploymentMode "3p" in
claude_desktop_config.json. Existing unrelated keys are preserved and stale
credential fields from the previous Relay profile are removed.
`;

function readBundleSource(options) {
  if (options.bundle !== undefined) return options.bundle;
  if (options.stdin) return readFileSync(0, "utf8");
  if (options.fromFile !== undefined) {
    const text = readFileSync(options.fromFile, "utf8");
    const trimmed = text.trim();
    if (trimmed.startsWith("{")) {
      try {
        return JSON.parse(trimmed);
      } catch {
        /* fall through as base64 text */
      }
    }
    return text;
  }
  throw new Error("no bundle source provided");
}

export async function main(argv = process.argv.slice(2), io = console) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.error(`relay-apply-desktop-config: ${message}`);
    return 2;
  }
  if (options.help) {
    io.log(HELP_TEXT);
    return 0;
  }
  try {
    const input = readBundleSource(options);
    const result = applyDesktopConfig(input, {
      configLibrary: options.configLibrary,
      claudeUserDataDir: options.claudeUserDataDir,
      profileId: options.profileId,
      name: options.name,
      dryRun: options.dryRun,
    });
    if (options.json) {
      io.log(JSON.stringify(result, null, 2));
    } else {
      const prefix = result.dryRun ? "Dry run: would apply" : "Applied";
      io.log(
        `${prefix} Relay desktop config (${result.credentialKind}, ${result.modelCount} models)`,
      );
      io.log(`Profile: ${result.profilePath}`);
      io.log(`Meta:    ${result.metaPath}`);
      io.log(`Desktop: ${result.desktopConfigPath}`);
      io.log("Fully quit and reopen Claude Desktop to apply the configuration.");
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.json) {
      io.log(JSON.stringify({ ok: false, error: message }));
    } else {
      io.error(`relay-apply-desktop-config: ${message}`);
    }
    return 1;
  }
}

const invokedPath = process.argv[1]
  ? pathToFileURL(resolve(process.argv[1])).href
  : "";
if (import.meta.url === invokedPath) {
  const code = await main();
  process.exit(code);
}
