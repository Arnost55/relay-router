import { db } from "./db";
import { getCatalog } from "./catalog";
import {
  buildPublicIdMap,
  getClaudeExposure,
  isClaudeDesktopSafeModelId,
  isModelExposed,
} from "./model-exposure";
import { listApiKeys } from "./keys";
import { getDesktopBootstrapView } from "./desktop-bootstrap";
import { getEnterprisePolicy } from "./enterprise-policy";
import { getHiddenModels, listProviders } from "./store";
import type { CatalogModel } from "./types";

/**
 * First-run readiness model for the dashboard onboarding checklist.
 *
 * Everything here is read-only and best-effort: a fresh/empty database (or a
 * partially migrated one) must always produce a valid status rather than a
 * throw. Each section degrades to its "not configured" defaults on error.
 */

export type OnboardingStepId =
  | "provider"
  | "models"
  | "client_key"
  | "claude_exposure"
  | "desktop_delivery"
  | "first_request";

export interface OnboardingStep {
  id: OnboardingStepId;
  title: string;
  done: boolean;
  /** Optional step does not gate `ready`, but still counts toward completion. */
  optional?: boolean;
  detail?: string;
  /** Dashboard deep link (hash route) for the step. */
  target: string;
}

export interface OnboardingStatus {
  ready: boolean;
  completed: number;
  total: number;
  requiredCompleted: number;
  requiredTotal: number;
  steps: OnboardingStep[];
  providers: {
    total: number;
    enabled: number;
  };
  catalog: {
    discovered: boolean;
    total: number;
    visible: number;
    claudeSafeVisible: number;
  };
  keys: {
    total: number;
    active: number;
    activeInference: number;
  };
  claude_exposure: {
    state: "off" | "all" | "selected";
    enabled: boolean;
    claudeSafeVisible: number;
  };
  desktop_delivery: {
    bootstrapConfigured: boolean;
    enterprisePolicyConfigured: boolean;
    desktopBundleAvailable: boolean;
  };
  first_request: {
    seen: boolean;
  };
}

function safe<T>(fallback: T, fn: () => T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

async function safeAsync<T>(fallback: T, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

export async function buildOnboardingStatus(): Promise<OnboardingStatus> {
  // ----- Providers --------------------------------------------------------
  const providerRows = safe([], () => listProviders());
  const providerTotal = providerRows.length;
  const providerEnabled = providerRows.filter((p) => p.enabled).length;

  // ----- Catalog / models -------------------------------------------------
  const exposure = safe<"off" | "all" | "selected">("off", () =>
    getClaudeExposure(),
  );
  const hidden = safe(new Set<string>(), () => getHiddenModels());

  const catalog = await safeAsync(
    { models: [] as CatalogModel[] },
    async () => {
      const value = await getCatalog();
      return { models: value.models };
    },
  );

  const models = catalog.models;
  const publicIds = safe(new Map<string, string>(), () =>
    buildPublicIdMap(models, exposure),
  );

  let visibleCount = 0;
  let claudeSafeVisible = 0;
  for (const model of models) {
    const visible = isModelExposed(model, exposure, hidden);
    if (!visible) continue;
    visibleCount += 1;
    const publicId = publicIds.get(model.slug) ?? model.slug;
    if (isClaudeDesktopSafeModelId(publicId)) claudeSafeVisible += 1;
  }

  // ----- Client API keys --------------------------------------------------
  const apiKeys = safe([], () => listApiKeys());
  const activeKeys = apiKeys.filter((k) => k.status === "active");
  const activeInferenceKeys = activeKeys.filter((k) => k.scope === "inference");

  // ----- Desktop delivery / enterprise policy -----------------------------
  const bootstrapView = safe(
    { updatedAt: null as string | null, has_token: false },
    () => {
      const view = getDesktopBootstrapView();
      return { updatedAt: view.updatedAt, has_token: view.has_token };
    },
  );
  const bootstrapConfigured =
    bootstrapView.updatedAt !== null || bootstrapView.has_token;

  const enterprisePolicyConfigured = safe(false, () => {
    const policy = getEnterprisePolicy();
    return policy.updatedAt !== null;
  });

  // ----- First successful request -----------------------------------------
  const firstRequestSeen = safe(false, () => {
    const row = db
      .query<{ id: number }, []>(
        "SELECT id FROM logs WHERE ok = 1 LIMIT 1",
      )
      .get();
    return !!row;
  });

  // ----- Steps ------------------------------------------------------------
  const exposureReady = exposure !== "off" && claudeSafeVisible >= 1;
  const deliveryReady = bootstrapConfigured || enterprisePolicyConfigured;

  const steps: OnboardingStep[] = [
    {
      id: "provider",
      title: "Connect a provider",
      done: providerEnabled > 0,
      detail:
        providerTotal > 0
          ? `${providerEnabled} of ${providerTotal} provider(s) enabled`
          : "Add and enable at least one upstream provider",
      target: "#view-providers",
    },
    {
      id: "models",
      title: "Discover models",
      done: models.length > 0,
      detail:
        models.length > 0
          ? `${visibleCount} of ${models.length} discovered model(s) visible`
          : "Refresh the catalog after connecting a provider",
      target: "#view-catalog",
    },
    {
      id: "client_key",
      title: "Create a client key",
      done: activeInferenceKeys.length > 0,
      detail:
        activeInferenceKeys.length > 0
          ? `${activeInferenceKeys.length} active inference key(s)`
          : "Create an inference-scoped key for clients",
      target: "#view-clients",
    },
    {
      id: "claude_exposure",
      title: "Enable Claude model exposure",
      done: exposureReady,
      detail:
        exposure === "off"
          ? "Claude exposure is off"
          : `${exposure} exposure with ${claudeSafeVisible} Claude-safe visible model(s)`,
      target: "#view-settings",
    },
    {
      id: "desktop_delivery",
      title: "Configure Desktop or enterprise delivery",
      done: deliveryReady,
      optional: true,
      detail:
        bootstrapConfigured || enterprisePolicyConfigured
          ? [
              bootstrapConfigured ? "bootstrap config saved" : null,
              enterprisePolicyConfigured ? "enterprise policy set" : null,
            ]
              .filter(Boolean)
              .join(", ")
          : "Optional: configure desktop bootstrap or an enterprise policy",
      target: "#view-enterprise",
    },
    {
      id: "first_request",
      title: "Send your first successful request",
      done: firstRequestSeen,
      detail: firstRequestSeen
        ? "At least one successful request logged"
        : "Make a test request through the gateway",
      target: "#view-logs",
    },
  ];

  const completed = steps.filter((s) => s.done).length;
  const requiredSteps = steps.filter((s) => !s.optional);
  const requiredCompleted = requiredSteps.filter((s) => s.done).length;

  return {
    ready: requiredCompleted === requiredSteps.length,
    completed,
    total: steps.length,
    requiredCompleted,
    requiredTotal: requiredSteps.length,
    steps,
    providers: {
      total: providerTotal,
      enabled: providerEnabled,
    },
    catalog: {
      discovered: models.length > 0,
      total: models.length,
      visible: visibleCount,
      claudeSafeVisible,
    },
    keys: {
      total: apiKeys.length,
      active: activeKeys.length,
      activeInference: activeInferenceKeys.length,
    },
    claude_exposure: {
      state: exposure,
      enabled: exposure !== "off",
      claudeSafeVisible,
    },
    desktop_delivery: {
      bootstrapConfigured,
      enterprisePolicyConfigured,
      desktopBundleAvailable: false,
    },
    first_request: {
      seen: firstRequestSeen,
    },
  };
}
