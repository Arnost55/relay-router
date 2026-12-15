import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { adminInsights } from "../src/routes/admin-insights";
import { buildOnboardingStatus } from "../src/onboarding";
import { db } from "../src/db";
import * as store from "../src/store";
import * as keys from "../src/keys";
import { getCatalog, invalidateCatalog } from "../src/catalog";
import {
  getClaudeExposure,
  setClaudeExposure,
  setAliasTier,
} from "../src/model-exposure";
import {
  clearEnterprisePolicy,
  setEnterprisePolicy,
} from "../src/enterprise-policy";
import {
  DESKTOP_BOOTSTRAP_SETTING_KEY,
  saveDesktopBootstrapConfig,
} from "../src/desktop-bootstrap";

const app = new Hono();
app.route("/admin", adminInsights);

const auth = { "x-api-key": "test-key" };

let mockServer: ReturnType<typeof Bun.serve>;

function resetState(): void {
  store.clearLogs();
  for (const provider of store.listProviders()) {
    store.deleteProvider(provider.id);
  }
  db.run("DELETE FROM api_keys");
  keys.invalidateKeyCache();
  keys.invalidateBudgetCache();
  store.setSetting("claude_exposure", "off");
  store.setSetting("hidden_models", []);
  store.setSetting(DESKTOP_BOOTSTRAP_SETTING_KEY, null);
  clearEnterprisePolicy();
  setAliasTier("none");
  invalidateCatalog();
}

function createMockProvider(enabled = true): string {
  const provider = store.createProvider({
    name: "OnboardingMock",
    type: "openai",
    base_url: `http://127.0.0.1:${mockServer.port}/v1`,
    api_key: "mock-key",
    enabled,
  });
  invalidateCatalog();
  return provider.id;
}

function stepById(
  status: Awaited<ReturnType<typeof buildOnboardingStatus>>,
  id: string,
) {
  return status.steps.find((step) => step.id === id)!;
}

beforeAll(() => {
  mockServer = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            { id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
            { id: "z-ai/glm-5.2", name: "GLM 5.2" },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
});

afterAll(() => {
  resetState();
  try {
    mockServer.stop(true);
  } catch {
    /* ignore */
  }
});

beforeEach(() => {
  resetState();
});

afterEach(() => {
  resetState();
});

describe("buildOnboardingStatus", () => {
  test("fresh/empty state reports all steps pending without throwing", async () => {
    const status = await buildOnboardingStatus();

    expect(status.providers).toEqual({ total: 0, enabled: 0 });
    expect(status.catalog.discovered).toBe(false);
    expect(status.catalog.total).toBe(0);
    expect(status.keys).toEqual({ total: 0, active: 0, activeInference: 0 });
    expect(status.claude_exposure.state).toBe("off");
    expect(status.claude_exposure.enabled).toBe(false);
    expect(status.desktop_delivery).toEqual({
      bootstrapConfigured: false,
      enterprisePolicyConfigured: false,
      desktopBundleAvailable: false,
    });
    expect(status.first_request.seen).toBe(false);

    expect(status.total).toBe(6);
    expect(status.completed).toBe(0);
    expect(status.requiredTotal).toBe(5);
    expect(status.requiredCompleted).toBe(0);
    expect(status.ready).toBe(false);
    for (const step of status.steps) {
      expect(step.done).toBe(false);
      expect(step.target.startsWith("#view-")).toBe(true);
      expect(typeof step.title).toBe("string");
    }
    expect(status.steps.map((s) => s.id)).toEqual([
      "provider",
      "models",
      "client_key",
      "claude_exposure",
      "desktop_delivery",
      "first_request",
    ]);
    expect(stepById(status, "desktop_delivery").optional).toBe(true);
  });

  test("provider step requires an enabled provider", async () => {
    createMockProvider(false);
    let status = await buildOnboardingStatus();
    expect(status.providers).toEqual({ total: 1, enabled: 0 });
    expect(stepById(status, "provider").done).toBe(false);
    expect(stepById(status, "models").done).toBe(false);

    createMockProvider(true);
    invalidateCatalog();
    await getCatalog(true);
    status = await buildOnboardingStatus();
    expect(status.providers).toEqual({ total: 2, enabled: 1 });
    expect(stepById(status, "provider").done).toBe(true);
    expect(stepById(status, "models").done).toBe(true);
    expect(status.catalog.discovered).toBe(true);
    expect(status.catalog.total).toBe(2);
    expect(status.catalog.visible).toBe(2);
    // Exposure is still "off" here, so public ids are raw slugs: only the real
    // Claude slug is Claude-desktop-safe.
    expect(status.catalog.claudeSafeVisible).toBe(1);
  });

  test("key step counts active inference keys only", async () => {
    const admin = keys.createApiKey({ name: "admin key", scope: "admin" });
    expect(stepById(await buildOnboardingStatus(), "client_key").done).toBe(
      false,
    );

    const inference = keys.createApiKey({
      name: "inference key",
      scope: "inference",
    });
    let status = await buildOnboardingStatus();
    expect(stepById(status, "client_key").done).toBe(true);
    expect(status.keys.activeInference).toBe(1);

    keys.revokeApiKey(inference.key.id);
    status = await buildOnboardingStatus();
    expect(stepById(status, "client_key").done).toBe(false);
    expect(status.keys.activeInference).toBe(0);

    keys.revokeApiKey(admin.key.id);
  });

  test("exposure step requires non-off exposure and a Claude-safe visible model", async () => {
    createMockProvider(true);
    await getCatalog(true);

    setClaudeExposure("off");
    let status = await buildOnboardingStatus();
    expect(status.claude_exposure.state).toBe("off");
    expect(stepById(status, "claude_exposure").done).toBe(false);

    setClaudeExposure("all");
    status = await buildOnboardingStatus();
    expect(status.claude_exposure).toEqual({
      state: "all",
      enabled: true,
      claudeSafeVisible: 2,
    });
    expect(stepById(status, "claude_exposure").done).toBe(true);

    // Hidden models are ignored by "all" exposure but respected by "selected".
    store.setModelsVisibility(["glm-5.2"], false);
    setClaudeExposure("selected");
    status = await buildOnboardingStatus();
    expect(status.catalog.visible).toBe(1);
    expect(status.catalog.total).toBe(2);
    expect(status.claude_exposure.state).toBe("selected");
    expect(stepById(status, "claude_exposure").done).toBe(true);
  });

  test("desktop delivery step accepts bootstrap config or enterprise policy", async () => {
    let status = await buildOnboardingStatus();
    expect(stepById(status, "desktop_delivery").done).toBe(false);
    // Optional step does not gate readiness.
    expect(status.requiredTotal).toBe(5);

    setEnterprisePolicy({ skills: { disableBundledSkills: true } });
    status = await buildOnboardingStatus();
    expect(status.desktop_delivery.enterprisePolicyConfigured).toBe(true);
    expect(status.desktop_delivery.bootstrapConfigured).toBe(false);
    expect(stepById(status, "desktop_delivery").done).toBe(true);

    clearEnterprisePolicy();
    saveDesktopBootstrapConfig({ base_url: "https://relay.example.com" });
    status = await buildOnboardingStatus();
    expect(status.desktop_delivery.bootstrapConfigured).toBe(true);
    expect(status.desktop_delivery.enterprisePolicyConfigured).toBe(false);
    expect(stepById(status, "desktop_delivery").done).toBe(true);
    expect(status.completed).toBe(1);
  });

  test("full transition reaches ready after a successful request", async () => {
    createMockProvider(true);
    await getCatalog(true);
    keys.createApiKey({ name: "client", scope: "inference" });
    setClaudeExposure("all");

    let status = await buildOnboardingStatus();
    expect(status.requiredCompleted).toBe(4);
    expect(stepById(status, "first_request").done).toBe(false);
    expect(status.ready).toBe(false);

    // An error log must not satisfy the first-request step.
    store.insertLog({
      method: "POST",
      path: "/v1/messages",
      model: "claude-sonnet-4-6",
      upstreamModel: "claude-sonnet-4-6",
      provider: "OnboardingMock",
      status: 500,
      ok: false,
      latencyMs: 10,
      stream: false,
      inputTokens: 1,
      outputTokens: 0,
    });
    expect(stepById(await buildOnboardingStatus(), "first_request").done).toBe(
      false,
    );

    store.insertLog({
      method: "POST",
      path: "/v1/messages",
      model: "claude-sonnet-4-6",
      upstreamModel: "claude-sonnet-4-6",
      provider: "OnboardingMock",
      status: 200,
      ok: true,
      latencyMs: 10,
      stream: false,
      inputTokens: 2,
      outputTokens: 3,
    });
    status = await buildOnboardingStatus();
    expect(status.first_request.seen).toBe(true);
    expect(stepById(status, "first_request").done).toBe(true);
    expect(status.requiredCompleted).toBe(5);
    expect(status.ready).toBe(true);
  });
});

describe("GET /admin/onboarding", () => {
  test("requires admin authentication", async () => {
    const res = await app.request("/admin/onboarding");
    expect(res.status).toBe(401);
    const bad = await app.request("/admin/onboarding", {
      headers: { "x-api-key": "wrong" },
    });
    expect(bad.status).toBe(401);
  });

  test("returns ok + onboarding status for the master key", async () => {
    const res = await app.request("/admin/onboarding", { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.onboarding.ready).toBe(false);
    expect(body.onboarding.steps).toHaveLength(6);
    expect(body.onboarding.steps.map((s: any) => s.id)).toEqual([
      "provider",
      "models",
      "client_key",
      "claude_exposure",
      "desktop_delivery",
      "first_request",
    ]);
    expect(body.onboarding.steps.map((s: any) => s.target)).toEqual([
      "#view-providers",
      "#view-catalog",
      "#view-clients",
      "#view-settings",
      "#view-enterprise",
      "#view-logs",
    ]);
    expect(typeof body.onboarding.completed).toBe("number");
    expect(typeof body.onboarding.total).toBe("number");
    expect(getClaudeExposure()).toBe("off");
  });
});
