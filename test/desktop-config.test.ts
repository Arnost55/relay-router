import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";

import {
  buildDesktopConfig,
  decodeDesktopConfig,
  DesktopConfigError,
  encodeDesktopConfig,
  mergeDesktopProfile,
  RELAY_DESKTOP_CONFIG_FORMAT,
  RELAY_DESKTOP_CONFIG_VERSION,
  resolveDesktopModels,
  type RelayDesktopConfig,
} from "../src/desktop-config";
import {
  aliasFor,
  getAliasTier,
  getClaudeExposure,
  setAliasTier,
  setClaudeExposure,
} from "../src/model-exposure";
import { invalidateCatalog, getCatalog } from "../src/catalog";
import * as keys from "../src/keys";
import * as store from "../src/store";
import { admin } from "../src/routes/admin";
import {
  clearEnterprisePolicy,
  setEnterprisePolicy,
} from "../src/enterprise-policy";
import {
  DESKTOP_BOOTSTRAP_SETTING_KEY,
  saveDesktopBootstrapConfig,
} from "../src/desktop-bootstrap";

const app = new Hono();
app.route("/admin", admin);

const auth = { "x-api-key": "test-key" };

let server: ReturnType<typeof Bun.serve>;
let providerId = "";
let originalExposure: string;
let originalTier: string;
let originalPublicUrl: string | undefined;

const origin = "https://relay.example.com";

function postJson(
  path: string,
  body: unknown,
  headers: Record<string, string> = auth,
): Promise<Response> {
  return app.request(path, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function rawBase64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

function interactiveProfile(): Record<string, unknown> {
  return {
    inferenceProvider: "gateway",
    inferenceGatewayBaseUrl: origin,
    inferenceCredentialKind: "interactive",
    inferenceModels: [
      {
        name: "claude-sonnet-4-6",
        labelOverride: "Claude Sonnet 4.6",
        behavesAs: "claude-sonnet-4-6",
        maxEffort: "medium",
        supports1m: true,
      },
    ],
    deploymentMode: "3p",
    disableDeploymentModeChooser: true,
  };
}

function interactiveConfig(): RelayDesktopConfig {
  return {
    format: RELAY_DESKTOP_CONFIG_FORMAT,
    version: RELAY_DESKTOP_CONFIG_VERSION,
    createdAt: "2025-01-01T00:00:00.000Z",
    baseUrl: origin,
    credentialKind: "interactive",
    modelCount: 1,
    profile: interactiveProfile(),
  };
}

function withProfile(
  credentialKind: RelayDesktopConfig["credentialKind"],
  profile: Record<string, unknown>,
): RelayDesktopConfig {
  return {
    format: RELAY_DESKTOP_CONFIG_FORMAT,
    version: RELAY_DESKTOP_CONFIG_VERSION,
    createdAt: "2025-01-01T00:00:00.000Z",
    baseUrl: origin,
    credentialKind,
    modelCount: Array.isArray(profile.inferenceModels)
      ? profile.inferenceModels.length
      : 0,
    profile,
  };
}

beforeAll(async () => {
  originalExposure = getClaudeExposure();
  originalTier = getAliasTier();
  originalPublicUrl = process.env.PUBLIC_URL;
  delete process.env.PUBLIC_URL;

  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            {
              id: "anthropic/claude-sonnet-4-6",
              name: "Claude Sonnet 4.6",
              description: "A mock Claude",
              max_input_tokens: 1_000_000,
            },
            { id: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6" },
            { id: "anthropic/claude-haiku-4-5", name: "Claude Haiku 4.5" },
            { id: "z-ai/glm-5.2", name: "GLM 5.2" },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const provider = store.createProvider({
    name: "DesktopConfigMock",
    type: "openai",
    base_url: `http://127.0.0.1:${server.port}/v1`,
    api_key: "mock-key",
    enabled: true,
  });
  providerId = provider.id;
  setClaudeExposure("all");
  setAliasTier("none");
  invalidateCatalog();
  await getCatalog(true);
});

afterAll(() => {
  setClaudeExposure(originalExposure);
  setAliasTier(originalTier);
  if (originalPublicUrl === undefined) delete process.env.PUBLIC_URL;
  else process.env.PUBLIC_URL = originalPublicUrl;
  if (providerId) store.deleteProvider(providerId);
  invalidateCatalog();
  try {
    server.stop(true);
  } catch {
    /* ignore */
  }
});

describe("desktop config encode/decode", () => {
  test("roundtrips an interactive config with exact canonical base64", () => {
    const config = interactiveConfig();
    const encoded = encodeDesktopConfig(config);
    expect(encoded).toBe(
      Buffer.from(JSON.stringify(config), "utf8").toString("base64"),
    );
    expect(decodeDesktopConfig(encoded)).toEqual(config);
  });

  test("accepts whitespace, newlines, and base64url", () => {
    const config = interactiveConfig();
    const encoded = encodeDesktopConfig(config);

    const padded = encoded.replace(/(.{12})/g, "$1\n ");
    expect(decodeDesktopConfig(padded)).toEqual(config);
    expect(decodeDesktopConfig(`  ${encoded.slice(0, 10)}\t${encoded.slice(10)}\n`)).toEqual(
      config,
    );

    const base64url = encoded
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(decodeDesktopConfig(base64url)).toEqual(config);
  });

  test("normalizes a trailing slash on base URLs", () => {
    const config = interactiveConfig();
    const raw = {
      ...config,
      baseUrl: `${origin}/`,
      profile: {
        ...interactiveProfile(),
        inferenceGatewayBaseUrl: `${origin}/`,
      },
    };
    const decoded = decodeDesktopConfig(rawBase64(raw));
    expect(decoded.baseUrl).toBe(origin);
    expect(decoded.profile.inferenceGatewayBaseUrl).toBe(origin);
  });

  test("rejects malformed base64, non-JSON, and oversized payloads", () => {
    expect(() => decodeDesktopConfig("")).toThrow(DesktopConfigError);
    expect(() => decodeDesktopConfig("!!!!")).toThrow(DesktopConfigError);
    expect(() => decodeDesktopConfig("a")).toThrow(DesktopConfigError);
    expect(() =>
      decodeDesktopConfig(Buffer.from("hello", "utf8").toString("base64")),
    ).toThrow(/JSON/);
    expect(() =>
      decodeDesktopConfig("A".repeat(2 * 1024 * 1024 + 8)),
    ).toThrow(/large/);
  });

  test("rejects wrong format, version, root keys, and modelCount", () => {
    const config = interactiveConfig();
    expect(() =>
      decodeDesktopConfig(rawBase64({ ...config, format: "other" })),
    ).toThrow(/format/);
    expect(() =>
      decodeDesktopConfig(rawBase64({ ...config, version: 2 })),
    ).toThrow(/version/);
    expect(() =>
      decodeDesktopConfig(rawBase64({ ...config, surprise: true })),
    ).toThrow(/unknown key/);
    expect(() =>
      decodeDesktopConfig(rawBase64({ ...config, modelCount: -1 })),
    ).toThrow(/modelCount/);
    expect(() =>
      decodeDesktopConfig(rawBase64({ ...config, modelCount: 1.5 })),
    ).toThrow(/modelCount/);
    expect(() =>
      decodeDesktopConfig(rawBase64({ ...config, createdAt: "not a date" })),
    ).toThrow(/createdAt/);
  });

  test("rejects unknown profile keys and invalid profile shapes", () => {
    const config = interactiveConfig();
    expect(() =>
      decodeDesktopConfig(
        rawBase64({
          ...config,
          profile: { ...interactiveProfile(), injected: "x" },
        }),
      ),
    ).toThrow(/unknown key/);

    for (const baseUrl of ["ftp://relay.example.com", "not a url", ""]) {
      expect(() =>
        decodeDesktopConfig(rawBase64({ ...config, baseUrl })),
      ).toThrow(DesktopConfigError);
    }

    expect(() =>
      decodeDesktopConfig(
        rawBase64({
          ...config,
          profile: { ...interactiveProfile(), inferenceGatewayBaseUrl: "nope" },
        }),
      ),
    ).toThrow(DesktopConfigError);

    expect(() =>
      decodeDesktopConfig(
        rawBase64({
          ...config,
          profile: { ...interactiveProfile(), inferenceProvider: "bedrock" },
        }),
      ),
    ).toThrow(/gateway/);

    expect(() =>
      decodeDesktopConfig(
        rawBase64({ ...config, credentialKind: "bogus" }),
      ),
    ).toThrow(/credentialKind/);

    // Kind mismatch between top-level config and profile.
    expect(() =>
      decodeDesktopConfig(
        rawBase64({
          ...config,
          credentialKind: "static",
          profile: {
            ...interactiveProfile(),
            inferenceCredentialKind: "interactive",
          },
        }),
      ),
    ).toThrow(/does not match/);

    // Static requires an API key.
    expect(() =>
      decodeDesktopConfig(
        rawBase64({
          ...config,
          credentialKind: "static",
          profile: {
            ...interactiveProfile(),
            inferenceCredentialKind: "static",
          },
        }),
      ),
    ).toThrow(/inferenceGatewayApiKey/);

    // Helper-script requires a helper path.
    expect(() =>
      decodeDesktopConfig(
        rawBase64({
          ...config,
          credentialKind: "helper-script",
          profile: {
            ...interactiveProfile(),
            inferenceCredentialKind: "helper-script",
          },
        }),
      ),
    ).toThrow(/inferenceCredentialHelper/);

    // external-idp requires oidc with clientId + http(s) issuer.
    expect(() =>
      decodeDesktopConfig(
        rawBase64({
          ...config,
          credentialKind: "external-idp",
          profile: {
            ...interactiveProfile(),
            inferenceCredentialKind: "external-idp",
          },
        }),
      ),
    ).toThrow(/inferenceIdpOidc/);

    expect(() =>
      decodeDesktopConfig(
        rawBase64({
          ...config,
          credentialKind: "external-idp",
          profile: {
            ...interactiveProfile(),
            inferenceCredentialKind: "external-idp",
            inferenceIdpOidc: { clientId: "", issuer: origin },
          },
        }),
      ),
    ).toThrow(/clientId/);

    expect(() =>
      decodeDesktopConfig(
        rawBase64({
          ...config,
          credentialKind: "external-idp",
          profile: {
            ...interactiveProfile(),
            inferenceCredentialKind: "external-idp",
            inferenceIdpOidc: {
              clientId: "desktop",
              issuer: "ftp://idp.example.com",
            },
          },
        }),
      ),
    ).toThrow(/issuer/);

    // Model names must be valid Claude-safe-looking IDs.
    expect(() =>
      decodeDesktopConfig(
        rawBase64({
          ...config,
          profile: {
            ...interactiveProfile(),
            inferenceModels: [{ name: "Bad Name!" }],
          },
        }),
      ),
    ).toThrow(/name/);

    // Unknown fields inside model entries are rejected.
    expect(() =>
      decodeDesktopConfig(
        rawBase64({
          ...config,
          profile: {
            ...interactiveProfile(),
            inferenceModels: [{ name: "claude-sonnet-4-6", evil: true }],
          },
        }),
      ),
    ).toThrow(/unknown key/);

    // Profile must be an object.
    expect(() =>
      decodeDesktopConfig(rawBase64({ ...config, profile: [] })),
    ).toThrow(/profile/);

    // deploymentMode is pinned to 3p.
    expect(() =>
      decodeDesktopConfig(
        rawBase64({
          ...config,
          profile: { ...interactiveProfile(), deploymentMode: "1p" },
        }),
      ),
    ).toThrow(/deploymentMode/);
  });

  test("rejects credential-incompatible profile keys", () => {
    const config = interactiveConfig();
    // Interactive must not carry a static key or auth scheme.
    expect(() =>
      decodeDesktopConfig(
        rawBase64({
          ...config,
          profile: {
            ...interactiveProfile(),
            inferenceGatewayApiKey: "sk-relay-abc123456789",
          },
        }),
      ),
    ).toThrow(/interactive/);
    expect(() =>
      decodeDesktopConfig(
        rawBase64({
          ...config,
          profile: {
            ...interactiveProfile(),
            inferenceGatewayAuthScheme: "bearer",
          },
        }),
      ),
    ).toThrow(/inferenceGatewayAuthScheme/);
  });
});

describe("mergeDesktopProfile", () => {
  const staticConfig = withProfile("static", {
    inferenceProvider: "gateway",
    inferenceGatewayBaseUrl: origin,
    inferenceGatewayAuthScheme: "x-api-key",
    inferenceCredentialKind: "static",
    inferenceGatewayApiKey: "sk-relay-static-secret-123456",
    inferenceModels: [
      {
        name: "claude-sonnet-4-6",
        labelOverride: "Claude Sonnet 4.6",
        behavesAs: "claude-sonnet-4-6",
        maxEffort: "medium",
      },
    ],
    deploymentMode: "3p",
    disableDeploymentModeChooser: true,
  });

  const interactive = interactiveConfig();

  const externalIdp = withProfile("external-idp", {
    inferenceProvider: "gateway",
    inferenceGatewayBaseUrl: origin,
    inferenceCredentialKind: "external-idp",
    inferenceIdpOidc: {
      clientId: "desktop-client",
      issuer: "https://idp.example.com",
      scopes: "openid profile email",
    },
    inferenceIdpAuthFlow: "browser",
    inferenceModels: [
      {
        name: "claude-sonnet-4-6",
        labelOverride: "Claude Sonnet 4.6",
        behavesAs: "claude-sonnet-4-6",
        maxEffort: "medium",
      },
    ],
    deploymentMode: "3p",
    disableDeploymentModeChooser: true,
  });

  test("preserves unrelated keys, replaces stale credentials, and does not mutate inputs", () => {
    const existing = {
      managedMcpServers: [{ name: "docs", url: "https://mcp.example.com" }],
      allowedPluginMarketplaces: ["internal"],
      preferences: { theme: "dark" },
      inferenceProvider: "gateway",
      inferenceGatewayBaseUrl: origin,
      inferenceGatewayAuthScheme: "bearer",
      inferenceCredentialKind: "helper-script",
      inferenceCredentialHelper: "/old/helper.sh",
      inferenceCredentialHelperArgs: ["--old"],
      inferenceGatewayApiKey: "sk-relay-old-key-123456",
      inferenceModels: [{ name: "old-model" }],
      inferenceSessionLifetimeSec: 999,
      deploymentMode: "1p",
      unrelatedFlag: true,
    };
    const existingBefore = JSON.stringify(existing);
    const configBefore = JSON.stringify(staticConfig);

    const merged = mergeDesktopProfile(staticConfig, existing);
    expect(merged).not.toBe(existing);
    expect(JSON.stringify(existing)).toBe(existingBefore);
    expect(JSON.stringify(staticConfig)).toBe(configBefore);

    // Unrelated keys preserved.
    expect(merged.managedMcpServers).toEqual(existing.managedMcpServers);
    expect(merged.allowedPluginMarketplaces).toEqual(["internal"]);
    expect(merged.preferences).toEqual({ theme: "dark" });
    expect(merged.unrelatedFlag).toBe(true);

    // New profile applied; stale helper/session fields removed.
    expect(merged.inferenceGatewayApiKey).toBe(
      "sk-relay-static-secret-123456",
    );
    expect(merged.inferenceGatewayAuthScheme).toBe("x-api-key");
    expect(merged.inferenceCredentialKind).toBe("static");
    expect(merged.deploymentMode).toBe("3p");
    expect(merged.disableDeploymentModeChooser).toBe(true);
    expect(merged.inferenceCredentialHelper).toBeUndefined();
    expect(merged.inferenceCredentialHelperArgs).toBeUndefined();
    expect(merged.inferenceSessionLifetimeSec).toBeUndefined();
  });

  test("switching static -> interactive removes the key and auth scheme", () => {
    const existing = {
      managedMcpServers: [{ name: "docs" }],
      preferences: { theme: "dark" },
      ...staticConfig.profile,
    };
    const merged = mergeDesktopProfile(interactive, existing);
    expect(merged.inferenceGatewayApiKey).toBeUndefined();
    expect(merged.inferenceGatewayAuthScheme).toBeUndefined();
    expect(merged.inferenceCredentialKind).toBe("interactive");
    expect(merged.inferenceGatewayBaseUrl).toBe(origin);
    expect(merged.managedMcpServers).toEqual([{ name: "docs" }]);
    expect(merged.preferences).toEqual({ theme: "dark" });
    // Input still has the old key.
    expect(existing.inferenceGatewayApiKey).toBe(
      "sk-relay-static-secret-123456",
    );
  });

  test("switching interactive -> external-idp sets oidc and drops stale fields", () => {
    const existing = {
      managedMcpServers: [{ name: "docs" }],
      ...interactive.profile,
      inferenceGatewayApiKey: "sk-relay-stale-key-123456",
      inferenceCredentialHelper: "/old/helper",
      inferenceGatewayAuthScheme: "bearer",
    };
    const merged = mergeDesktopProfile(externalIdp, existing);
    expect(merged.inferenceIdpOidc).toEqual({
      clientId: "desktop-client",
      issuer: "https://idp.example.com",
      scopes: "openid profile email",
    });
    expect(merged.inferenceIdpAuthFlow).toBe("browser");
    expect(merged.inferenceCredentialKind).toBe("external-idp");
    expect(merged.inferenceGatewayApiKey).toBeUndefined();
    expect(merged.inferenceGatewayAuthScheme).toBeUndefined();
    expect(merged.inferenceCredentialHelper).toBeUndefined();
    expect(merged.managedMcpServers).toEqual([{ name: "docs" }]);
  });

  test("rejects invalid configs and non-object existing profiles", () => {
    expect(() =>
      mergeDesktopProfile(
        { ...interactive, format: "nope" as typeof RELAY_DESKTOP_CONFIG_FORMAT },
        {},
      ),
    ).toThrow(DesktopConfigError);
    expect(() =>
      mergeDesktopProfile(interactive, [] as unknown as Record<string, unknown>),
    ).toThrow(DesktopConfigError);
  });
});

describe("buildDesktopConfig", () => {
  test("builds model entries from the catalog with Claude-safe IDs and tiers", async () => {
    const config = await buildDesktopConfig(
      { credential_kind: "interactive", models: "all" },
      `${origin}/`,
    );
    expect(config.format).toBe(RELAY_DESKTOP_CONFIG_FORMAT);
    expect(config.version).toBe(RELAY_DESKTOP_CONFIG_VERSION);
    expect(config.baseUrl).toBe(origin);
    expect(config.credentialKind).toBe("interactive");
    expect(Number.isNaN(Date.parse(config.createdAt))).toBe(false);

    const profile = config.profile as Record<string, any>;
    expect(profile.inferenceProvider).toBe("gateway");
    expect(profile.inferenceGatewayBaseUrl).toBe(origin);
    expect(profile.inferenceCredentialKind).toBe("interactive");
    expect(profile.inferenceGatewayApiKey).toBeUndefined();
    expect(profile.inferenceGatewayAuthScheme).toBeUndefined();
    expect(profile.deploymentMode).toBe("3p");
    expect(profile.disableDeploymentModeChooser).toBe(true);
    expect(profile.modelDiscoveryEnabled).toBe(true);
    expect(profile.modelCatalogEnabled).toBe(false);

    const models = profile.inferenceModels as Array<Record<string, any>>;
    expect(config.modelCount).toBe(models.length);
    const names = models.map((m) => m.name as string);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    for (const name of names) {
      expect(name).toMatch(/^[a-z0-9][a-z0-9/_-]*$/);
      expect(name).not.toMatch(/glm/);
    }

    const sonnet = models.find((m) => m.name === "claude-sonnet-4-6");
    expect(sonnet).toEqual({
      name: "claude-sonnet-4-6",
      labelOverride: "Claude Sonnet 4.6",
      behavesAs: "claude-sonnet-4-6",
      maxEffort: "medium",
      supports1m: true,
    });

    const opus = models.find((m) => m.name === "claude-opus-4-6");
    expect(opus?.labelOverride).toBe("Claude Opus 4.6");
    expect(opus?.behavesAs).toBe("claude-opus-4-6");
    expect(opus?.maxEffort).toBe("medium");
    expect(opus?.supports1m).toBeUndefined();

    const haiku = models.find((m) => m.name === "claude-haiku-4-5");
    expect(haiku?.behavesAs).toBe("claude-haiku-4-5-20251001");

    const glmAlias = aliasFor("glm-5.2");
    const glm = models.find((m) => m.name === glmAlias);
    expect(glm).toBeTruthy();
    expect(glm?.name).toMatch(/^claude-sonnet--[a-z0-9]+$/);
    expect(glm?.labelOverride).toBe("GLM 5.2");
    expect(glm?.behavesAs).toBe("claude-sonnet-4-6");
    expect(glm?.supports1m).toBeUndefined();
  });

  test("filters models by explicit public IDs and by visibility", async () => {
    const onlyOpus = await buildDesktopConfig(
      { credential_kind: "interactive", models: ["claude-opus-4-6"] },
      origin,
    );
    expect(onlyOpus.modelCount).toBe(1);
    expect(onlyOpus.profile.inferenceModels).toEqual([
      {
        name: "claude-opus-4-6",
        labelOverride: "Claude Opus 4.6",
        behavesAs: "claude-opus-4-6",
        maxEffort: "medium",
      },
    ]);

    const glmAlias = aliasFor("glm-5.2");
    const onlyGlm = await buildDesktopConfig(
      { credential_kind: "interactive", models: [glmAlias] },
      origin,
    );
    expect(onlyGlm.modelCount).toBe(1);
    expect(
      (onlyGlm.profile.inferenceModels as Array<{ name: string }>)[0]?.name,
    ).toBe(glmAlias);

    try {
      setClaudeExposure("selected");
      store.setModelVisibility("glm-5.2", false);
      const visible = await buildDesktopConfig(
        { credential_kind: "interactive", models: "visible" },
        origin,
      );
      const names = (
        visible.profile.inferenceModels as Array<{ name: string }>
      ).map((m) => m.name);
      expect(names).not.toContain(glmAlias);
      expect(names).toContain("claude-sonnet-4-6");
    } finally {
      store.setModelVisibility("glm-5.2", true);
      setClaudeExposure("all");
    }
  });

  test("resolves credential kinds and validates credential-specific fields", async () => {
    const staticConfig = await buildDesktopConfig(
      {
        api_key: "sk-relay-static-secret-123456",
        auth_scheme: "x-api-key",
        base_url: `${origin}/`,
      },
      "https://ignored.example.com",
    );
    expect(staticConfig.credentialKind).toBe("static");
    expect(staticConfig.baseUrl).toBe(origin);
    expect(staticConfig.profile.inferenceGatewayApiKey).toBe(
      "sk-relay-static-secret-123456",
    );
    expect(staticConfig.profile.inferenceGatewayAuthScheme).toBe("x-api-key");

    const staticDefaultScheme = await buildDesktopConfig(
      { credential_kind: "static", api_key: "sk-relay-static-secret-123456" },
      origin,
    );
    expect(staticDefaultScheme.profile.inferenceGatewayAuthScheme).toBe(
      "bearer",
    );

    const helper = await buildDesktopConfig(
      {
        helper_script_path: "C:\\Program Files\\Relay\\credential-helper.cmd",
        helper_script_args: ["--json"],
        helper_ttl_sec: 3600,
        helper_timeout_sec: 60,
      },
      origin,
    );
    expect(helper.credentialKind).toBe("helper-script");
    expect(helper.profile.inferenceCredentialHelper).toBe(
      "C:\\Program Files\\Relay\\credential-helper.cmd",
    );
    expect(helper.profile.inferenceCredentialHelperArgs).toEqual(["--json"]);
    expect(helper.profile.inferenceCredentialHelperTtlSec).toBe(3600);
    expect(helper.profile.inferenceCredentialHelperTimeoutSec).toBe(60);
    expect(helper.profile.inferenceGatewayAuthScheme).toBe("bearer");

    const idp = await buildDesktopConfig(
      {
        oidc: {
          clientId: "desktop-client",
          issuer: "https://idp.example.com",
          scopes: "openid profile email",
          bearerTokenType: "access_token",
          authFlow: "browser",
        },
      },
      origin,
    );
    expect(idp.credentialKind).toBe("external-idp");
    expect(idp.profile.inferenceIdpOidc).toEqual({
      clientId: "desktop-client",
      issuer: "https://idp.example.com",
      scopes: "openid profile email",
      bearerTokenType: "access_token",
    });
    expect(idp.profile.inferenceIdpAuthFlow).toBe("browser");
    expect(idp.profile.inferenceGatewayApiKey).toBeUndefined();
    expect(idp.profile.inferenceGatewayAuthScheme).toBeUndefined();

    const withLifetimes = await buildDesktopConfig(
      {
        credential_kind: "interactive",
        session_lifetime_sec: 28800,
        stream_idle_timeout_sec: 120,
      },
      origin,
    );
    expect(withLifetimes.profile.inferenceSessionLifetimeSec).toBe(28800);
    expect(withLifetimes.profile.inferenceStreamIdleTimeoutSec).toBe(120);

    const withBootstrap = await buildDesktopConfig(
      {
        credential_kind: "interactive",
        bootstrap_enabled: true,
        bootstrap_url: `${origin}/desktop/bootstrap`,
        bootstrap_headers: { "X-Relay-Bootstrap-Token": "relay-boot-test" },
        bootstrap_headers_helper: "/usr/local/bin/relay-bootstrap-headers",
        trust_bootstrap_delivery: true,
        config_recheck_interval_minutes: 10,
        relaunch_enforcement_hours: 24,
      },
      origin,
    );
    expect(withBootstrap.profile.bootstrapEnabled).toBe(true);
    expect(withBootstrap.profile.bootstrapUrl).toBe(`${origin}/desktop/bootstrap`);
    expect(withBootstrap.profile.bootstrapHeaders).toEqual({
      "X-Relay-Bootstrap-Token": "relay-boot-test",
    });
    expect(withBootstrap.profile.trustBootstrapDelivery).toBe(true);
    expect(withBootstrap.profile.configRecheckIntervalMinutes).toBe(10);
    expect(withBootstrap.profile.relaunchEnforcementHours).toBe(24);
    expect(
      decodeDesktopConfig(encodeDesktopConfig(withBootstrap)).profile
        .bootstrapOidc,
    ).toBeUndefined();
    expect(withBootstrap.profile.bootstrapOidc).toBeUndefined();

    // Empty model selection is allowed and encodes zero entries.
    const noModels = await buildDesktopConfig(
      { credential_kind: "interactive", models: [] },
      origin,
    );
    expect(noModels.modelCount).toBe(0);
    expect(noModels.profile.inferenceModels).toEqual([]);
  });

  test("rejects invalid credential combinations and option values", async () => {
    const cases: Array<() => Promise<unknown>> = [
      () =>
        buildDesktopConfig(
          { credential_kind: "interactive", base_url: "ftp://relay.example.com" },
          origin,
        ),
      () =>
        buildDesktopConfig(
          { credential_kind: "interactive", base_url: "not a url" },
          origin,
        ),
      () => buildDesktopConfig({ credential_kind: "static" }, origin),
      () =>
        buildDesktopConfig(
          { credential_kind: "static", api_key: "   " },
          origin,
        ),
      () =>
        buildDesktopConfig({ credential_kind: "helper-script" }, origin),
      () =>
        buildDesktopConfig(
          { credential_kind: "external-idp" },
          origin,
        ),
      () =>
        buildDesktopConfig(
          {
            credential_kind: "external-idp",
            oidc: { clientId: "", issuer: "https://idp.example.com" },
          },
          origin,
        ),
      () =>
        buildDesktopConfig(
          {
            credential_kind: "external-idp",
            oidc: { clientId: "desktop", issuer: "http://not-https?x" },
          },
          origin,
        ),
      () =>
        buildDesktopConfig(
          { api_key: "sk-relay-abc123456789", helper_script_path: "/bin/h" },
          origin,
        ),
      () =>
        buildDesktopConfig(
          { credential_kind: "interactive", api_key: "sk-relay-abc123456789" },
          origin,
        ),
      () =>
        buildDesktopConfig(
          { credential_kind: "interactive", bootstrap_enabled: "yes" as any },
          origin,
        ),
      () =>
        buildDesktopConfig(
          {
            credential_kind: "interactive",
            bootstrap_url: "ftp://relay.example.com/desktop/bootstrap",
          },
          origin,
        ),
      () =>
        buildDesktopConfig(
          {
            credential_kind: "interactive",
            bootstrap_headers: { Authorization: "Bearer a\r\nB: c" },
          },
          origin,
        ),
      () =>
        buildDesktopConfig(
          {
            credential_kind: "interactive",
            bootstrap_oidc: { clientId: "relay-desktop" },
          },
          origin,
        ),
      () =>
        buildDesktopConfig(
          {
            credential_kind: "interactive",
            config_recheck_interval_minutes: 1,
          },
          origin,
        ),
      () =>
        buildDesktopConfig(
          {
            credential_kind: "interactive",
            relaunch_enforcement_hours: 337,
          },
          origin,
        ),
      () =>
        buildDesktopConfig(
          {
            credential_kind: "interactive",
            auth_scheme: "x-api-key" as never,
          },
          origin,
        ),
      () =>
        buildDesktopConfig(
          {
            credential_kind: "helper-script",
            helper_script_path: "/bin/h",
            helper_ttl_sec: 0,
          },
          origin,
        ),
      () =>
        buildDesktopConfig(
          {
            credential_kind: "helper-script",
            helper_script_path: "/bin/h",
            helper_timeout_sec: 1.5,
          },
          origin,
        ),
      () =>
        buildDesktopConfig(
          { credential_kind: "interactive", models: 42 as never },
          origin,
        ),
      () =>
        buildDesktopConfig(
          {
            credential_kind: "interactive",
            session_lifetime_sec: -5,
          },
          origin,
        ),
    ];

    for (const run of cases) {
      await expect(run()).rejects.toBeInstanceOf(DesktopConfigError);
    }

    // resolveDesktopModels validates its selection too.
    await expect(
      resolveDesktopModels(12 as never),
    ).rejects.toBeInstanceOf(DesktopConfigError);
  });
});

describe("admin desktop-config API", () => {
  test("requires admin authentication", async () => {
    const res = await app.request("/admin/desktop-config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ credential_kind: "interactive" }),
    });
    expect(res.status).toBe(401);
  });

  test("interactive default returns a decodable bundle and decode roundtrips", async () => {
    const res = await postJson("/admin/desktop-config", {
      credential_kind: "interactive",
      models: "all",
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(true);
    expect(data.format).toBe(RELAY_DESKTOP_CONFIG_FORMAT);
    expect(data.version).toBe(RELAY_DESKTOP_CONFIG_VERSION);
    expect(typeof data.base64).toBe("string");
    expect(data.modelCount).toBeGreaterThan(0);
    expect(data.note).toContain("not encryption");
    expect(data.key).toBeUndefined();
    expect(data.config.credentialKind).toBe("interactive");
    expect(data.config.baseUrl).toBe("http://localhost");
    expect(data.config.profile.inferenceCredentialKind).toBe("interactive");
    expect(data.config.profile.inferenceGatewayApiKey).toBeUndefined();

    const decoded = decodeDesktopConfig(data.base64);
    expect(decoded).toEqual(data.config);

    const decodeRes = await postJson("/admin/desktop-config/decode", {
      base64: data.base64,
    });
    expect(decodeRes.status).toBe(200);
    const decodedJson = (await decodeRes.json()) as any;
    expect(decodedJson.ok).toBe(true);
    expect(decodedJson.config).toEqual(data.config);
  });

  test("decode rejects missing or malformed base64 with 400", async () => {
    const missing = await postJson("/admin/desktop-config/decode", {});
    expect(missing.status).toBe(400);
    expect(typeof ((await missing.json()) as any).error.message).toBe("string");

    const malformed = await postJson("/admin/desktop-config/decode", {
      base64: "not-valid-base64!!!",
    });
    expect(malformed.status).toBe(400);
    expect(typeof ((await malformed.json()) as any).error.message).toBe("string");
  });

  test("static with create_key mints an inference key embedded in the profile", async () => {
    const res = await postJson("/admin/desktop-config", {
      credential_kind: "static",
      base_url: `${origin}/`,
      models: "all",
      create_key: {
        name: "Desktop test key",
        budget_usd: 5,
        budget_period: "monthly",
      },
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.key).toBeTruthy();
    expect(typeof data.key.id).toBe("string");
    expect(data.key.name).toBe("Desktop test key");
    expect(typeof data.key.prefix).toBe("string");
    expect(Array.isArray(data.key.allowed_models)).toBe(true);
    expect(data.key.allowed_models.length).toBe(data.modelCount);
    expect(typeof data.key.expires_at).toBe("string");

    expect(data.config.baseUrl).toBe(origin);
    expect(data.config.credentialKind).toBe("static");
    expect(data.config.profile.inferenceCredentialKind).toBe("static");
    expect(data.config.profile.inferenceGatewayAuthScheme).toBe("bearer");
    const secret = data.config.profile.inferenceGatewayApiKey as string;
    expect(typeof secret).toBe("string");
    expect(secret.startsWith("sk-relay-")).toBe(true);
    expect(JSON.stringify(data.key)).not.toContain(secret);

    const resolved = keys.resolveApiKey(secret);
    expect(resolved).not.toBeNull();
    expect(resolved!.id).toBe(data.key.id);
    expect(resolved!.scope).toBe("inference");
    expect(resolved!.name).toBe("Desktop test key");
    expect(resolved!.allowedModels).toEqual(data.key.allowed_models);
    expect(resolved!.budgetUsd).toBe(5);
    expect(resolved!.budgetPeriod).toBe("monthly");

    const days = (Date.parse(data.key.expires_at) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29);
    expect(days).toBeLessThan(31);

    const decoded = decodeDesktopConfig(data.base64);
    expect(decoded).toEqual(data.config);

    keys.revokeApiKey(data.key.id);
    expect(keys.resolveApiKey(secret)).toBeNull();
  });

  test("create_key defaults name, expiration, and can override allowed_models", async () => {
    const res = await postJson("/admin/desktop-config", {
      base_url: origin,
      create_key: { allowed_models: ["claude-opus-4-6"] },
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.key.name).toBe("Claude Desktop setup");
    expect(data.key.allowed_models).toEqual(["claude-opus-4-6"]);
    expect(data.config.credentialKind).toBe("static");
    expect(data.config.profile.inferenceCredentialKind).toBe("static");
    const days = (Date.parse(data.key.expires_at) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29);
    expect(days).toBeLessThan(31);
    keys.revokeApiKey(data.key.id);

    const nonStatic = await postJson("/admin/desktop-config", {
      credential_kind: "interactive",
      create_key: {},
    });
    expect(nonStatic.status).toBe(400);
  });

  test("rejects both api_key and create_key together", async () => {
    const res = await postJson("/admin/desktop-config", {
      credential_kind: "static",
      api_key: "sk-relay-00000000000000000000000000000000",
      create_key: {},
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toContain(
      "cannot be used together",
    );
  });

  test("rejects the master key and unknown api keys", async () => {
    const master = await postJson("/admin/desktop-config", {
      credential_kind: "static",
      api_key: "test-key",
    });
    expect(master.status).toBe(400);
    expect(((await master.json()) as any).error.message).toContain("master key");

    const invalid = await postJson("/admin/desktop-config", {
      credential_kind: "static",
      api_key: "sk-relay-00000000000000000000000000000000",
    });
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as any).error.message).toContain(
      "not a valid active",
    );
  });

  test("accepts an existing inference-scoped client key", async () => {
    const existing = keys.createApiKey({
      name: "Desktop existing key",
      scope: "inference",
      allowedModels: [],
    });
    try {
      const res = await postJson("/admin/desktop-config", {
        credential_kind: "static",
        api_key: existing.secret,
        base_url: origin,
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(data.config.profile.inferenceGatewayApiKey).toBe(existing.secret);
      expect(data.config.profile.inferenceGatewayAuthScheme).toBe("bearer");
      expect(data.key).toBeUndefined();
    } finally {
      keys.revokeApiKey(existing.key.id);
    }
  });

  test("auto-includes bootstrap polling keys when bootstrap config is saved", async () => {
    const original = store.getSetting(DESKTOP_BOOTSTRAP_SETTING_KEY, null);
    try {
      const saved = saveDesktopBootstrapConfig({
        credential_kind: "interactive",
        models: "visible",
        require_token: true,
      });
      expect(saved.token).toBeTruthy();
      const res = await postJson("/admin/desktop-config", {
        credential_kind: "interactive",
        models: "visible",
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      const profile = data.config.profile;
      expect(profile.bootstrapEnabled).toBe(true);
      expect(profile.bootstrapUrl).toMatch(/\/desktop\/bootstrap$/);
      expect(profile.bootstrapHeaders).toEqual({
        "X-Relay-Bootstrap-Token": saved.token,
      });
      expect(profile.trustBootstrapDelivery).toBe(true);
      expect(decodeDesktopConfig(data.base64)).toEqual(data.config);

      const skipped = await postJson("/admin/desktop-config", {
        credential_kind: "interactive",
        models: "visible",
        bootstrap_enabled: false,
      });
      expect(skipped.status).toBe(200);
      const skippedProfile = ((await skipped.json()) as any).config.profile;
      expect(skippedProfile.bootstrapUrl).toBeUndefined();
      expect(skippedProfile.bootstrapHeaders).toBeUndefined();
    } finally {
      store.setSetting(DESKTOP_BOOTSTRAP_SETTING_KEY, original);
    }
  });

  test("helper-script profile fields are correct", async () => {
    const res = await postJson("/admin/desktop-config", {
      credential_kind: "helper-script",
      base_url: `${origin}/`,
      auth_scheme: "x-api-key",
      helper_script_path:
        "C:\\Program Files\\Relay\\scripts\\credential-helper.cmd",
      helper_script_args: ["--json"],
      helper_ttl_sec: 3600,
      helper_timeout_sec: 60,
      models: "all",
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.config.credentialKind).toBe("helper-script");
    expect(data.config.baseUrl).toBe(origin);
    const profile = data.config.profile;
    expect(profile.inferenceCredentialKind).toBe("helper-script");
    expect(profile.inferenceGatewayAuthScheme).toBe("x-api-key");
    expect(profile.inferenceCredentialHelper).toBe(
      "C:\\Program Files\\Relay\\scripts\\credential-helper.cmd",
    );
    expect(profile.inferenceCredentialHelperArgs).toEqual(["--json"]);
    expect(profile.inferenceCredentialHelperTtlSec).toBe(3600);
    expect(profile.inferenceCredentialHelperTimeoutSec).toBe(60);
    expect(profile.inferenceGatewayApiKey).toBeUndefined();
    expect(profile.deploymentMode).toBe("3p");
    expect(decodeDesktopConfig(data.base64)).toEqual(data.config);
  });

  test("external-idp profile fields are correct", async () => {
    const res = await postJson("/admin/desktop-config", {
      credential_kind: "external-idp",
      base_url: origin,
      oidc: {
        clientId: "desktop-client",
        issuer: "https://idp.example.com",
        scopes: "openid profile email offline_access",
        bearerTokenType: "access_token",
        authFlow: "browser",
      },
      models: "all",
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.config.credentialKind).toBe("external-idp");
    const profile = data.config.profile;
    expect(profile.inferenceCredentialKind).toBe("external-idp");
    expect(profile.inferenceIdpOidc).toEqual({
      clientId: "desktop-client",
      issuer: "https://idp.example.com",
      scopes: "openid profile email offline_access",
      bearerTokenType: "access_token",
    });
    expect(profile.inferenceIdpAuthFlow).toBe("browser");
    expect(profile.inferenceGatewayApiKey).toBeUndefined();
    expect(profile.inferenceGatewayAuthScheme).toBeUndefined();
    expect(decodeDesktopConfig(data.base64)).toEqual(data.config);
  });

  test("invalid base_url and invalid bodies return 400 with an error message", async () => {
    for (const base_url of [
      "ftp://relay.example.com",
      "not a url",
      "",
    ]) {
      const res = await postJson("/admin/desktop-config", {
        credential_kind: "interactive",
        base_url,
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(typeof body.error.message).toBe("string");
      expect(body.error.message.length).toBeGreaterThan(0);
    }

    const arrayBody = await postJson("/admin/desktop-config", []);
    expect(arrayBody.status).toBe(400);
    const invalidDecodeBody = await app.request(
      "/admin/desktop-config/decode",
      {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: "not json",
      },
    );
    expect(invalidDecodeBody.status).toBe(400);
  });
});

describe("enterprise policy integration", () => {
  afterAll(() => {
    clearEnterprisePolicy();
  });

  test("empty enterprise policy adds no enterprise profile keys", async () => {
    clearEnterprisePolicy();
    const config = await buildDesktopConfig(
      { credential_kind: "interactive", models: ["claude-opus-4-6"] },
      origin,
    );
    const profile = config.profile as Record<string, unknown>;
    expect(profile.managedMcpServers).toBeUndefined();
    expect(profile.disableBundledSkills).toBeUndefined();
    expect(profile.claudeCodeSettings).toBeUndefined();
    expect(profile.isLocalDevMcpEnabled).toBeUndefined();
    expect(profile.userPluginMarketplacesEnabled).toBeUndefined();
    expect(decodeDesktopConfig(encodeDesktopConfig(config))).toEqual(config);
  });

  test("applies managed MCP servers, toggles, and Claude Code settings", async () => {
    setEnterprisePolicy({
      mcp: {
        servers: [
          {
            name: "docs",
            transport: "http",
            url: "https://mcp.example.com/mcp",
            headers: { Authorization: "Bearer token" },
            toolPolicy: { search: "allow" },
            defaultState: "on",
            toolTimeoutSec: 30,
          },
          {
            name: "local",
            transport: "stdio",
            command: "node",
            args: ["server.js"],
            env: { NODE_ENV: "production" },
          },
        ],
        disableLocalMcpServers: true,
      },
      skills: {
        disableBundledSkills: true,
        disableSkillShellExecution: true,
        skillOverrides: { "my-skill": "name-only" },
      },
      plugins: {
        userPluginMarketplacesEnabled: false,
      },
    });
    try {
      const config = await buildDesktopConfig(
        { credential_kind: "interactive", models: ["claude-opus-4-6"] },
        origin,
      );
      expect(config.modelCount).toBe(1);
      const profile = config.profile as Record<string, any>;

      expect(profile.managedMcpServers).toEqual([
        {
          name: "docs",
          transport: "http",
          url: "https://mcp.example.com/mcp",
          headers: { Authorization: "Bearer token" },
          toolTimeoutSec: 30,
          toolPolicy: { search: "allow" },
          defaultState: "on",
        },
        {
          name: "local",
          transport: "stdio",
          command: "node",
          args: ["server.js"],
          env: { NODE_ENV: "production" },
        },
      ]);
      expect(profile.disableBundledSkills).toBe(true);
      expect(profile.isLocalDevMcpEnabled).toBe(false);
      expect(profile.userPluginMarketplacesEnabled).toBe(false);
      expect(profile.claudeCodeSettings).toEqual({
        managedMcpServers: {
          docs: {
            type: "http",
            url: "https://mcp.example.com/mcp",
            headers: { Authorization: "Bearer token" },
          },
          local: {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            env: { NODE_ENV: "production" },
          },
        },
        disableLocalMcpServers: true,
        disableBundledSkills: true,
        disableSkillShellExecution: true,
        skillOverrides: { "my-skill": "name-only" },
      });

      // Inference keys remain owned by Relay.
      expect(profile.inferenceProvider).toBe("gateway");
      expect(profile.inferenceCredentialKind).toBe("interactive");

      const decoded = decodeDesktopConfig(encodeDesktopConfig(config));
      expect(decoded).toEqual(config);
      expect(decoded.profile.managedMcpServers).toHaveLength(2);
      expect((decoded.profile.claudeCodeSettings as any).disableBundledSkills).toBe(true);
    } finally {
      clearEnterprisePolicy();
    }
  });

  test("decode rejects malformed enterprise profile values", () => {
    const config = interactiveConfig();
    const encoded = rawBase64({
      ...config,
      profile: {
        ...interactiveProfile(),
        managedMcpServers: [{ name: "bad", transport: "http", url: "http://example.com" }],
      },
    });
    expect(() => decodeDesktopConfig(encoded)).toThrow(DesktopConfigError);

    const encodedUnknown = rawBase64({
      ...config,
      profile: {
        ...interactiveProfile(),
        organizationInstructions: 42,
      },
    });
    expect(() => decodeDesktopConfig(encodedUnknown)).toThrow(DesktopConfigError);

    // Valid enterprise keys decode cleanly.
    const valid = decodeDesktopConfig(
      rawBase64({
        ...config,
        profile: {
          ...interactiveProfile(),
          organizationInstructions: "Use approved tools",
          disableBundledSkills: true,
          mcpToolTimeoutSec: 45,
          allowedPluginMarketplaces: ["internal"],
          managedMcpServers: [
            { name: "docs", transport: "sse", url: "https://mcp.example.com/sse" },
          ],
        },
      }),
    );
    expect(valid.profile.disableBundledSkills).toBe(true);
    expect(valid.profile.mcpToolTimeoutSec).toBe(45);
  });
});
