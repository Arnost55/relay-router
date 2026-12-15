import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { Hono } from "hono";

import { admin } from "../src/routes/admin";
import * as store from "../src/store";
import { getCatalog, invalidateCatalog } from "../src/catalog";
import {
  getAliasTier,
  getClaudeExposure,
  setAliasTier,
  setClaudeExposure,
} from "../src/model-exposure";
import { DESKTOP_BOOTSTRAP_SETTING_KEY } from "../src/desktop-bootstrap";

const app = new Hono();
app.route("/admin", admin);

const auth = { "x-api-key": "test-key" };
const origin = "https://relay.example.com";

let server: ReturnType<typeof Bun.serve>;
let providerId = "";
let originalExposure: string;
let originalTier: string;
let originalPublicUrl: string | undefined;

function clearBootstrap(): void {
  store.setSetting(DESKTOP_BOOTSTRAP_SETTING_KEY, null);
}

async function configure(
  body: Record<string, unknown>,
): Promise<{ token?: string; view: any }> {
  const res = await app.request("/admin/bootstrap-config", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as any;
}

async function testEndpoint(body?: unknown): Promise<Response> {
  return app.request("/admin/bootstrap-config/test", {
    method: "POST",
    headers: body === undefined ? auth : { ...auth, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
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
              id: "anthropic/claude-opus-4-6",
              name: "Claude Opus 4.6",
              description: "A mock Claude",
              max_input_tokens: 1_000_000,
            },
            { id: "anthropic/claude-haiku-4-5", name: "Claude Haiku 4.5" },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const provider = store.createProvider({
    name: "BootstrapTestMock",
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
  clearBootstrap();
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

beforeEach(() => {
  clearBootstrap();
});

afterEach(() => {
  if (originalPublicUrl === undefined) delete process.env.PUBLIC_URL;
  else process.env.PUBLIC_URL = originalPublicUrl;
});

describe("POST /admin/bootstrap-config/test", () => {
  test("requires admin authentication", async () => {
    const res = await app.request("/admin/bootstrap-config/test", {
      method: "POST",
    });
    expect(res.status).toBe(401);
  });

  test("simulates 401 when no token is provided", async () => {
    await configure({ base_url: origin, models: ["claude-opus-4-6"] });
    const res = await testEndpoint();
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(false);
    expect(data.status).toBe(401);
    expect(data.tokenAccepted).toBe(false);
    expect(data.error).toBe("bootstrap token rejected");
    expect(Array.isArray(data.warnings)).toBe(true);
    expect(data.warnings.some((w: string) => w.includes("PUBLIC_URL"))).toBe(
      true,
    );
  });

  test("simulates 401 for a wrong token", async () => {
    await configure({ base_url: origin, models: ["claude-opus-4-6"] });
    const res = await testEndpoint({ token: "relay-boot-wrong" });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(false);
    expect(data.status).toBe(401);
    expect(data.tokenAccepted).toBe(false);
  });

  test("returns the generated profile summary for a valid token", async () => {
    const configured = await configure({
      base_url: origin,
      models: ["claude-opus-4-6"],
    });
    const res = await testEndpoint({ token: configured.token });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(true);
    expect(data.status).toBe(200);
    expect(data.tokenAccepted).toBe(true);
    expect(data.modelCount).toBeGreaterThan(0);
    expect(data.credentialKind).toBe("interactive");
    expect(data.baseUrl).toBe(origin);
    expect(data.profileKeys).toContain("inferenceModels");
    expect(data.profileKeys).toContain("inferenceGatewayBaseUrl");
    expect(Array.isArray(data.warnings)).toBe(true);
    // https base URL should not trigger the http warning.
    expect(
      data.warnings.some((w: string) => w.includes("uses http://")),
    ).toBe(false);
  });

  test("warns when base_url uses plain http", async () => {
    const configured = await configure({
      base_url: "http://relay.example.com",
      models: ["claude-opus-4-6"],
    });
    const res = await testEndpoint({ token: configured.token });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(true);
    expect(
      data.warnings.some((w: string) => w.includes("http://")),
    ).toBe(true);
  });

  test("allows no token when require_token is false", async () => {
    await configure({
      base_url: origin,
      models: ["claude-opus-4-6"],
      require_token: false,
    });
    const res = await testEndpoint();
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(true);
    expect(data.status).toBe(200);
    expect(data.tokenAccepted).toBe(true);
    expect(data.modelCount).toBeGreaterThan(0);
    expect(
      data.warnings.some((w: string) => w.includes("require_token=false")),
    ).toBe(true);
  });

  test("rejects malformed bodies", async () => {
    const badToken = await testEndpoint({ token: 123 });
    expect(badToken.status).toBe(400);

    const invalidJson = await app.request("/admin/bootstrap-config/test", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: "not json",
    });
    expect(invalidJson.status).toBe(400);

    const arrayBody = await testEndpoint([]);
    expect(arrayBody.status).toBe(400);
  });
});
