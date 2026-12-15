import { afterEach, describe, expect, test } from "bun:test";
import { encryptSecret } from "../src/secrets";
import { getDiscovery, resetOidcCache } from "../src/oidc";
import { probeProvider } from "../src/catalog";
import * as store from "../src/store";

const originalEncryptionKey = process.env.ROUTER_ENCRYPTION_KEY;

afterEach(() => {
  if (originalEncryptionKey === undefined) delete process.env.ROUTER_ENCRYPTION_KEY;
  else process.env.ROUTER_ENCRYPTION_KEY = originalEncryptionKey;
  resetOidcCache();
});

describe("secret encryption diagnostics", () => {
  test("detects encrypted bootstrap and OIDC settings when the key is missing", () => {
    const originalDesktop = store.getSetting<unknown>("desktop_bootstrap_config", null);
    const originalOidc = store.getSetting<unknown>("oidc_config", null);
    try {
      process.env.ROUTER_ENCRYPTION_KEY = "security-hardening-test-key";
      const bootstrapApiKey = encryptSecret("sk-bootstrap-plaintext-123");
      const bootstrapToken = encryptSecret("relay-boot-plaintext-456");
      const oidcClientSecret = encryptSecret("oidc-client-plaintext-789");

      store.setSetting("desktop_bootstrap_config", {
        api_key_encrypted: bootstrapApiKey,
        token_encrypted: bootstrapToken,
      });
      store.setSetting("oidc_config", {
        clientSecret: oidcClientSecret,
      });

      delete process.env.ROUTER_ENCRYPTION_KEY;

      const status = store.secretEncryptionStatus();
      expect(status.configured).toBe(false);
      expect(status.encryptedSettingsSecrets).toBeGreaterThanOrEqual(3);
      expect(status.encryptedSettingsKinds).toEqual(
        expect.arrayContaining([
          "desktop_bootstrap_config.api_key_encrypted",
          "desktop_bootstrap_config.token_encrypted",
          "oidc_config.clientSecret",
        ]),
      );
      expect(status.warnings.length).toBeGreaterThan(0);

      const warningText = status.warnings.join("\n");
      expect(warningText).toContain("desktop_bootstrap_config.api_key_encrypted");
      expect(warningText).toContain("oidc_config.clientSecret");
      for (const secret of [
        "sk-bootstrap-plaintext-123",
        "relay-boot-plaintext-456",
        "oidc-client-plaintext-789",
        bootstrapApiKey,
        bootstrapToken,
        oidcClientSecret,
      ]) {
        expect(warningText).not.toContain(secret);
      }

      const logged: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      };
      try {
        store.warnAboutSecretEncryption();
      } finally {
        console.warn = originalWarn;
      }
      expect(logged.length).toBeGreaterThan(0);
      const loggedText = logged.join("\n");
      expect(loggedText).toContain("ROUTER_ENCRYPTION_KEY");
      expect(loggedText).not.toContain("oidc-client-plaintext-789");
      expect(loggedText).not.toContain(oidcClientSecret);
    } finally {
      if (originalEncryptionKey === undefined) delete process.env.ROUTER_ENCRYPTION_KEY;
      else process.env.ROUTER_ENCRYPTION_KEY = originalEncryptionKey;
      store.setSetting("desktop_bootstrap_config", originalDesktop);
      store.setSetting("oidc_config", originalOidc);
    }
  });

  test("reports configured status without warnings when the key is present", () => {
    process.env.ROUTER_ENCRYPTION_KEY = "security-hardening-test-key";
    const status = store.secretEncryptionStatus();
    expect(status.configured).toBe(true);
    expect(status.warnings).toEqual([]);
  });
});

describe("catalog outbound redirect hardening", () => {
  test("provider /models discovery rejects 3xx without following or leaking credentials", async () => {
    let redirectHits = 0;
    let seenAuthorization: string | null = null;
    const target = Bun.serve({
      port: 0,
      fetch(req) {
        redirectHits += 1;
        seenAuthorization = req.headers.get("authorization");
        return Response.json({ data: [] });
      },
    });
    const origin = Bun.serve({
      port: 0,
      fetch() {
        return new Response(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${target.port}/v1/models` },
        });
      },
    });

    let providerId = "";
    try {
      const provider = store.createProvider({
        name: "redirect-provider",
        type: "openai",
        base_url: `http://127.0.0.1:${origin.port}/v1`,
        api_key: "sk-redirect-secret",
        enabled: true,
      });
      providerId = provider.id;

      const result = await probeProvider(provider);
      expect(result.ok).toBe(false);
      expect(result.error || "").toMatch(/redirect|302/i);
      expect(redirectHits).toBe(0);
      expect(seenAuthorization).toBeNull();
    } finally {
      if (providerId) store.deleteProvider(providerId);
      origin.stop(true);
      target.stop(true);
    }
  });

  test("Ollama /api/tags fallback also rejects 3xx without following", async () => {
    let redirectHits = 0;
    let seenAuthorization: string | null = null;
    const target = Bun.serve({
      port: 0,
      fetch(req) {
        redirectHits += 1;
        seenAuthorization = req.headers.get("authorization");
        return Response.json({ models: [] });
      },
    });
    const origin = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/models")) {
          return new Response("not found", { status: 404 });
        }
        return new Response(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${target.port}/api/tags` },
        });
      },
    });

    let providerId = "";
    try {
      const provider = store.createProvider({
        name: "redirect-ollama",
        type: "ollama",
        base_url: `http://127.0.0.1:${origin.port}/v1`,
        api_key: "ollama-secret",
        enabled: true,
      });
      providerId = provider.id;

      const result = await probeProvider(provider);
      expect(result.ok).toBe(false);
      expect(result.error || "").toMatch(/redirect|302/i);
      expect(redirectHits).toBe(0);
      expect(seenAuthorization).toBeNull();
    } finally {
      if (providerId) store.deleteProvider(providerId);
      origin.stop(true);
      target.stop(true);
    }
  });
});

describe("OIDC discovery hardening", () => {
  test("rejects 3xx discovery responses without following redirects", async () => {
    let redirectHits = 0;
    const target = Bun.serve({
      port: 0,
      fetch() {
        redirectHits += 1;
        return Response.json({});
      },
    });
    const idp = Bun.serve({
      port: 0,
      fetch() {
        return new Response(null, {
          status: 302,
          headers: {
            location: `http://127.0.0.1:${target.port}/.well-known/openid-configuration`,
          },
        });
      },
    });
    try {
      resetOidcCache();
      const issuer = `http://127.0.0.1:${idp.port}`;
      await expect(getDiscovery(issuer)).rejects.toThrow(/redirect/i);
      expect(redirectHits).toBe(0);
    } finally {
      idp.stop(true);
      target.stop(true);
    }
  });

  test("rejects non-loopback http authorization/token endpoints", async () => {
    let badField = "authorization_endpoint";
    const idp = Bun.serve({
      port: 0,
      fetch() {
        const issuer = `http://127.0.0.1:${idp.port}`;
        const doc: Record<string, string> = {
          issuer,
          jwks_uri: `${issuer}/jwks`,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          userinfo_endpoint: `${issuer}/userinfo`,
        };
        doc[badField] = "http://idp.example.com/endpoint";
        return Response.json(doc);
      },
    });
    try {
      const issuer = `http://127.0.0.1:${idp.port}`;
      for (const field of [
        "authorization_endpoint",
        "token_endpoint",
        "userinfo_endpoint",
      ]) {
        badField = field;
        resetOidcCache();
        await expect(getDiscovery(issuer)).rejects.toThrow(/must use https/i);
      }
    } finally {
      idp.stop(true);
    }
  });

  test("allows loopback http endpoints for local test/dev IdPs", async () => {
    const idp = Bun.serve({
      port: 0,
      fetch() {
        const issuer = `http://127.0.0.1:${idp.port}`;
        return Response.json({
          issuer,
          jwks_uri: `${issuer}/jwks`,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
        });
      },
    });
    try {
      resetOidcCache();
      const issuer = `http://127.0.0.1:${idp.port}`;
      const discovery = await getDiscovery(issuer);
      expect(discovery.jwks_uri).toBe(`${issuer}/jwks`);
      expect(discovery.authorization_endpoint).toBe(`${issuer}/authorize`);
      expect(discovery.token_endpoint).toBe(`${issuer}/token`);
    } finally {
      idp.stop(true);
    }
  });
});
