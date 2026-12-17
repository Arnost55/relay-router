import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";

// @ts-ignore plain ESM CLI helper
import * as applier from "../scripts/apply-desktop-config.mjs";

const tempRoot = mkdtempSync(join(tmpdir(), "relay-applier-"));
afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

const staticProfile = {
  inferenceProvider: "gateway",
  inferenceGatewayBaseUrl: "https://relay.example.com",
  inferenceGatewayAuthScheme: "x-api-key",
  inferenceCredentialKind: "static",
  inferenceGatewayApiKey: "sk-relay-applier-secret-123456",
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
  managedMcpServers: [
    {
      name: "docs",
      transport: "http",
      url: "https://mcp.example.com/mcp",
    },
  ],
};

function makeConfig(overrides: Record<string, unknown> = {}) {
  return {
    format: "relay-desktop-config",
    version: 1,
    createdAt: "2026-12-16T00:00:00.000Z",
    baseUrl: "https://relay.example.com",
    credentialKind: "static",
    modelCount: 1,
    profile: staticProfile,
    ...overrides,
  };
}

function encodeConfig(config: unknown): string {
  return Buffer.from(JSON.stringify(config), "utf8").toString("base64");
}

function runCli(args: string[], env: Record<string, string> = {}) {
  return Bun.spawnSync({
    cmd: [process.execPath, "scripts/apply-desktop-config.mjs", ...args],
    env: { ...process.env, ...env } as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("desktop config applier bundle validation", () => {
  test("decodes valid static bundles and rejects malformed ones", () => {
    const decoded = applier.decodeDesktopBundle(
      encodeConfig(makeConfig()),
    );
    expect(decoded.format).toBe("relay-desktop-config");
    expect(decoded.credentialKind).toBe("static");
    expect(decoded.profile.inferenceGatewayBaseUrl).toBe(
      "https://relay.example.com",
    );

    const badBundles = [
      "",
      "!!!!",
      encodeConfig({ ...makeConfig(), format: "other" }),
      encodeConfig({ ...makeConfig(), version: 2 }),
      encodeConfig({ ...makeConfig(), surprise: true }),
      encodeConfig({ ...makeConfig(), modelCount: -1 }),
      encodeConfig({ ...makeConfig(), modelCount: 1.5 }),
      encodeConfig({ ...makeConfig(), baseUrl: "ftp://relay.example.com" }),
      encodeConfig({
        ...makeConfig(),
        profile: { ...staticProfile, surprise: true },
      }),
      encodeConfig({
        ...makeConfig(),
        profile: { ...staticProfile, inferenceProvider: "anthropic" },
      }),
      encodeConfig({
        ...makeConfig(),
        profile: { ...staticProfile, inferenceGatewayApiKey: "" },
      }),
      encodeConfig({
        ...makeConfig(),
        profile: {
          ...staticProfile,
          inferenceCredentialKind: "helper-script",
        },
      }),
      encodeConfig({
        ...makeConfig(),
        profile: {
          ...staticProfile,
          inferenceCredentialHelper: "/tmp/helper",
        },
      }),
      encodeConfig({
        ...makeConfig(),
        profile: {
          ...staticProfile,
          inferenceModels: [{ name: "Bad Name" }],
        },
      }),
    ];
    for (const bundle of badBundles) {
      expect(() => applier.decodeDesktopBundle(bundle)).toThrow(
        applier.DesktopConfigError,
      );
    }
  });

  test("keeps its key lists in sync with the server helpers", async () => {
    const desktopConfig = await import("../src/desktop-config");
    const enterprise = await import("../src/enterprise-policy");
    expect([...applier.RELAY_OWNED_PROFILE_KEYS].sort()).toEqual(
      [...desktopConfig.RELAY_OWNED_PROFILE_KEYS].sort(),
    );
    expect([...applier.DESKTOP_MANAGED_PROFILE_KEYS].sort()).toEqual(
      [...enterprise.DESKTOP_MANAGED_PROFILE_KEYS].sort(),
    );
  });
});

describe("desktop config applier merge and path resolution", () => {
  test("applies bootstrap polling keys and removes stale bootstrap fields", () => {
    const config = makeConfig({
      profile: {
        ...staticProfile,
        bootstrapEnabled: true,
        bootstrapUrl: "https://relay.example.com/desktop/bootstrap",
        bootstrapHeaders: { "X-Relay-Bootstrap-Token": "relay-boot-test" },
        trustBootstrapDelivery: true,
        configRecheckIntervalMinutes: 10,
        relaunchEnforcementHours: 24,
      },
    });
    const decoded = applier.decodeDesktopBundle(encodeConfig(config));
    expect(decoded.profile.bootstrapEnabled).toBe(true);
    expect(decoded.profile.bootstrapUrl).toBe(
      "https://relay.example.com/desktop/bootstrap",
    );
    expect(decoded.profile.bootstrapHeaders).toEqual({
      "X-Relay-Bootstrap-Token": "relay-boot-test",
    });
    expect(decoded.profile.trustBootstrapDelivery).toBe(true);

    const merged = applier.mergeDesktopProfilePayload(config, {
      bootstrapUrl: "https://old.example.com/desktop/bootstrap",
      bootstrapHeadersHelper: "/old/helper",
      bootstrapOidc: { clientId: "old", issuer: "https://old.example.com" },
    });
    expect(merged.bootstrapUrl).toBe("https://relay.example.com/desktop/bootstrap");
    expect(merged.bootstrapHeadersHelper).toBeUndefined();
    expect(merged.bootstrapOidc).toBeUndefined();
    expect(merged.bootstrapHeaders).toEqual({
      "X-Relay-Bootstrap-Token": "relay-boot-test",
    });

    const withOidc = applier.decodeDesktopBundle(
      encodeConfig(
        makeConfig({
          profile: {
            ...staticProfile,
            bootstrapOidc: {
              clientId: "relay-desktop",
              issuer: "https://relay.example.com",
              scopes: "openid profile email",
              redirectPort: 53180,
              redirectHost: "127.0.0.1",
              additionalRedirectReferrerHosts: "idp.example.com",
            },
          },
        }),
      ),
    );
    expect(withOidc.profile.bootstrapOidc).toMatchObject({
      clientId: "relay-desktop",
      issuer: "https://relay.example.com",
      redirectPort: 53180,
    });

    const invalidBootstrap = [
      { bootstrapEnabled: "true" },
      { bootstrapUrl: "ftp://relay.example.com/desktop/bootstrap" },
      { bootstrapHeaders: { Authorization: "Bearer x\r\nInjected: y" } },
      { bootstrapOidc: { clientId: "relay-desktop" } },
      {
        bootstrapOidc: {
          clientId: "relay-desktop",
          issuer: "https://relay.example.com",
          redirectHost: "example.com",
        },
      },
      { configRecheckIntervalMinutes: 1 },
      { relaunchEnforcementHours: 400 },
    ];
    for (const extra of invalidBootstrap) {
      expect(() =>
        applier.decodeDesktopBundle(
          encodeConfig(
            makeConfig({ profile: { ...staticProfile, ...extra } }),
          ),
        ),
      ).toThrow(applier.DesktopConfigError);
    }
  });

  test("preserves unrelated keys and removes stale credential fields", () => {
    const existing = {
      managedMcpServers: [{ name: "user-mcp" }],
      preferences: { theme: "dark" },
      inferenceProvider: "gateway",
      inferenceGatewayBaseUrl: "https://old.example.com",
      inferenceGatewayAuthScheme: "bearer",
      inferenceCredentialKind: "helper-script",
      inferenceCredentialHelper: "/old/helper.sh",
      inferenceCredentialHelperArgs: ["--old"],
      inferenceCredentialHelperWindows: "C:\\old\\helper.cmd",
      inferenceGatewayApiKey: "sk-old-key",
      inferenceModels: [{ name: "old-model" }],
      inferenceSessionLifetimeSec: 999,
      deploymentMode: "1p",
      unrelatedFlag: true,
    };

    const merged = applier.mergeDesktopProfilePayload(
      makeConfig(),
      existing,
    );
    expect(merged.managedMcpServers).toEqual(staticProfile.managedMcpServers);
    expect(merged.preferences).toEqual({ theme: "dark" });
    expect(merged.unrelatedFlag).toBe(true);
    expect(merged.inferenceGatewayBaseUrl).toBe("https://relay.example.com");
    expect(merged.inferenceGatewayAuthScheme).toBe("x-api-key");
    expect(merged.inferenceGatewayApiKey).toBe(
      "sk-relay-applier-secret-123456",
    );
    expect(merged.inferenceCredentialHelper).toBeUndefined();
    expect(merged.inferenceCredentialHelperArgs).toBeUndefined();
    expect(merged.inferenceCredentialHelperWindows).toBeUndefined();
    expect(merged.inferenceSessionLifetimeSec).toBeUndefined();
    expect(merged.deploymentMode).toBe("3p");
    // Existing inputs are not mutated.
    expect(existing.inferenceGatewayApiKey).toBe("sk-old-key");
    expect(existing.deploymentMode).toBe("1p");
  });

  test("resolves platform paths and overrides", () => {
    const home = "/home/tester";
    const darwin = applier.resolveClaudeDesktopPaths({
      platform: "darwin",
      env: {},
      homeDir: home,
    });
    expect(darwin.appDataDir).toBe(
      posix.join(home, "Library", "Application Support", "Claude-3p"),
    );
    expect(darwin.configLibraryDir).toBe(
      posix.join(darwin.appDataDir, "configLibrary"),
    );
    expect(darwin.profilePath).toBe(
      posix.join(darwin.configLibraryDir, `${applier.RELAY_DESKTOP_PROFILE_ID}.json`),
    );

    const win = applier.resolveClaudeDesktopPaths({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\Tester\\AppData\\Local" },
      homeDir: "C:\\Users\\Tester",
    });
    expect(win.appDataDir).toBe(
      win32.join("C:\\Users\\Tester\\AppData\\Local", "Claude-3p"),
    );
    expect(win.metaPath).toBe(
      win32.join(win.configLibraryDir, "_meta.json"),
    );

    const linuxXdG = applier.resolveClaudeDesktopPaths({
      platform: "linux",
      env: { XDG_CONFIG_HOME: "/tmp/xdg" },
      homeDir: home,
    });
    expect(linuxXdG.appDataDir).toBe(posix.join("/tmp/xdg", "Claude-3p"));

    const userDataOverride = applier.resolveClaudeDesktopPaths({
      platform: "darwin",
      env: { CLAUDE_USER_DATA_DIR: "/tmp/claude-user-data" },
      homeDir: home,
    });
    expect(userDataOverride.appDataDir).toBe(posix.resolve("/tmp/claude-user-data"));
    expect(userDataOverride.configLibraryDir).toBe(
      posix.join(posix.resolve("/tmp/claude-user-data"), "configLibrary"),
    );

    const explicitLibrary = applier.resolveClaudeDesktopPaths({
      platform: "darwin",
      env: {},
      homeDir: home,
      configLibrary: "/tmp/custom-lib",
    });
    expect(explicitLibrary.configLibraryDir).toBe(posix.resolve("/tmp/custom-lib"));
    expect(explicitLibrary.profilePath).toBe(
      posix.join(posix.resolve("/tmp/custom-lib"), `${applier.RELAY_DESKTOP_PROFILE_ID}.json`),
    );
  });
});

describe("desktop config applier apply and CLI", () => {
  test("writes profile, meta, and 3p toggle while preserving existing data", () => {
    const dir = mkdtempSync(join(tempRoot, "apply-"));
    const lib = join(dir, "configLibrary");
    const config = makeConfig();

    // Pre-existing user profile and meta entries.
    mkdirSync(lib, { recursive: true });
    writeFileSync(
      join(lib, `${applier.RELAY_DESKTOP_PROFILE_ID}.json`),
      JSON.stringify({
        preferences: { theme: "dark" },
        inferenceGatewayApiKey: "sk-stale",
        inferenceCredentialHelper: "/stale/helper",
      }),
    );
    writeFileSync(
      join(lib, "_meta.json"),
      JSON.stringify({
        appliedId: "other-profile",
        entries: [{ id: "other-profile", name: "Other" }],
        extra: true,
      }),
    );
    writeFileSync(
      join(dir, "claude_desktop_config.json"),
      JSON.stringify({ keepMe: 42, deploymentMode: "1p" }),
    );

    const result = applier.applyDesktopConfig(encodeConfig(config), {
      configLibrary: lib,
      name: "Relay Gateway",
    });
    expect(result.ok).toBe(true);
    expect(result.profileId).toBe(applier.RELAY_DESKTOP_PROFILE_ID);
    expect(result.entryName).toBe("Relay Gateway");

    const profile = JSON.parse(readFileSync(result.profilePath, "utf8"));
    expect(profile.preferences).toEqual({ theme: "dark" });
    expect(profile.inferenceGatewayApiKey).toBe(
      "sk-relay-applier-secret-123456",
    );
    expect(profile.inferenceCredentialHelper).toBeUndefined();
    expect(profile.managedMcpServers).toEqual(staticProfile.managedMcpServers);

    const meta = JSON.parse(readFileSync(result.metaPath, "utf8"));
    expect(meta.appliedId).toBe(applier.RELAY_DESKTOP_PROFILE_ID);
    expect(meta.extra).toBe(true);
    expect(meta.entries).toEqual(
      expect.arrayContaining([
        { id: "other-profile", name: "Other" },
        { id: applier.RELAY_DESKTOP_PROFILE_ID, name: "Relay Gateway" },
      ]),
    );

    const desktop = JSON.parse(readFileSync(result.desktopConfigPath, "utf8"));
    expect(desktop.keepMe).toBe(42);
    expect(desktop.deploymentMode).toBe("3p");
  });

  test("dry run does not write files", () => {
    const dir = mkdtempSync(join(tempRoot, "dry-"));
    const result = applier.applyDesktopConfig(encodeConfig(makeConfig()), {
      claudeUserDataDir: dir,
      dryRun: true,
    });
    expect(result.dryRun).toBe(true);
    expect(() => readFileSync(result.profilePath, "utf8")).toThrow();
    expect(() => readFileSync(result.metaPath, "utf8")).toThrow();
    expect(() => readFileSync(result.desktopConfigPath, "utf8")).toThrow();
  });

  test("CLI applies without printing the secret and returns JSON", () => {
    const dir = mkdtempSync(join(tempRoot, "cli-"));
    const proc = runCli(
      [
        "--claude-user-data-dir",
        dir,
        "--name",
        "CLI Relay",
        "--json",
        encodeConfig(makeConfig()),
      ],
    );
    expect(proc.exitCode).toBe(0);
    const stdout = proc.stdout.toString();
    expect(stdout).not.toContain("sk-relay-applier-secret-123456");
    const body = JSON.parse(stdout);
    expect(body.ok).toBe(true);
    expect(body.entryName).toBe("CLI Relay");
    expect(body.configLibraryDir).toBe(join(dir, "configLibrary"));
    expect(JSON.parse(readFileSync(body.profilePath, "utf8")).inferenceGatewayApiKey)
      .toBe("sk-relay-applier-secret-123456");
    expect(
      JSON.parse(readFileSync(body.desktopConfigPath, "utf8")).deploymentMode,
    ).toBe("3p");
  });

  test("CLI supports --from-file and rejects bad input", () => {
    const dir = mkdtempSync(join(tempRoot, "file-"));
    const bundlePath = join(dir, "bundle.txt");
    writeFileSync(bundlePath, encodeConfig(makeConfig()));
    const proc = runCli([
      "--from-file",
      bundlePath,
      "--claude-user-data-dir",
      dir,
      "--json",
    ]);
    expect(proc.exitCode).toBe(0);
    expect(JSON.parse(proc.stdout.toString()).ok).toBe(true);

    const bad = runCli(["--json", "not-base64!!"]);
    expect(bad.exitCode).toBe(1);
    const badBody = JSON.parse(bad.stdout.toString());
    expect(badBody.ok).toBe(false);
    expect(badBody.error).toContain("base64");
  });
});
