import { Hono } from "hono";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import { setCookie, deleteCookie, getCookie } from "hono/cookie";
import {
  adminAuth,
  authenticate,
  isAdmin,
  isValidMasterKey,
  SESSION_COOKIE_NAME,
} from "../auth";
import { config } from "../config";
import {
  clearLogs,
  createProvider,
  deleteProvider,
  getChatSyncEnabled,
  getFallbackChain,
  getHiddenModels,
  getKeyUsageMap,
  getLog,
  getProvider,
  getProviderHealth,
  getStats,
  getTimeseries,
  listProviders,
  logsAfter,
  maxLogId,
  PROVIDER_TYPES,
  queryLogs,
  reorderProviders,
  setChatSyncEnabled,
  setFallbackChain,
  setModelVisibility,
  setModelsVisibility,
  updateProvider,
  type LogQuery,
  type ProviderInput,
  clearAudit,
  insertAudit,
  queryAudit,
  createDashboardSession,
  listDashboardSessions,
  resolveDashboardSession,
  revokeAllDashboardSessions,
  revokeDashboardSession,
  revokeDashboardSessionByToken,
} from "../store";
import {
  getCatalog,
  invalidateCatalog,
  probeProvider,
  validateProviderUrl,
} from "../catalog";
import { timingSafeEqualString } from "../constant-time";
import { takeToken } from "../limits";
import { executeMessages } from "../core";
import {
  addProviderKey,
  deleteProviderKey,
  listProviderKeys,
} from "../provider-keys";
import {
  ApiKeyValidationError,
  createApiKey,
  listApiKeys,
  resolveApiKey,
  revokeApiKey,
  rotateApiKey,
  updateApiKey,
  type UpdateKeyInput,
} from "../keys";
import { getPriceOverrides, setPriceOverrides } from "../pricing";
import {
  ensureWebSearchMcpToken,
  getWebSearchMcpToken,
  saveWebSearchConfig,
  webSearchPublicInfo,
} from "../server-tools";
import {
  isManagedWebSearchEntry,
  syncWebSearchEnterpriseConnector,
  WEB_SEARCH_CONNECTOR_NAME,
  WEB_SEARCH_MCP_SERVER_NAME,
  webSearchMcpUrl,
} from "../web-search-mcp";
import { cacheClear, cacheStats } from "../cache";
import { getRequestClassModels, setRequestClassModels } from "../routing";
import {
  buildFamilyMetadata,
  buildPublicIdMap,
  getAliasTier,
  getClaudeExposure,
  setAliasTier,
  setClaudeExposure,
} from "../model-exposure";
import { secretHint } from "../secrets";
import { oidcPublicInfo, saveOidcConfig } from "../oidc";
import { getOidcPolicies, setOidcPolicies } from "../policies";
import {
  completeOidcLogin,
  OidcLoginError,
  publicOrigin,
  startOidcLogin,
} from "../oidc-login";
import {
  buildDesktopConfig,
  decodeDesktopConfig,
  DesktopConfigError,
  encodeDesktopConfig,
  resolveDesktopModels,
} from "../desktop-config";
import type { DesktopConfigInput } from "../desktop-config";
import {
  clearEnterprisePolicy,
  EnterprisePolicyError,
  enterprisePolicyView,
  getEnterprisePolicy,
  setEnterprisePolicy,
} from "../enterprise-policy";
import {
  destroyLocalUserSession,
  getContextLocalSession,
  needsFirstAdminSetup,
  USER_SESSION_COOKIE_NAME,
} from "../oidc-provider";
import { revokeAllDeviceTokens } from "../device-flow";
import {
  buildBootstrapInput,
  buildMinimalLocalConfig,
  DesktopBootstrapError,
  desktopBootstrapViewForRequest,
  getDesktopBootstrapConfig,
  getDesktopBootstrapToken,
  saveDesktopBootstrapConfig,
  verifyBootstrapToken,
} from "../desktop-bootstrap";
import { clientIp, isSecureCookieEnabled } from "../middleware";
import { bodyLimitMiddleware, MAX_ADMIN_BODY_BYTES } from "../body-limit";
import type { Provider, RequestLog } from "../types";

export const admin = new Hono();

admin.use("*", bodyLimitMiddleware(MAX_ADMIN_BODY_BYTES));

/* -------------------------------------------------------------------------- */
/* Logout + public auth metadata                                              */
/* -------------------------------------------------------------------------- */

/**
 * Browser dashboard login is intentionally local-account only (`/login`).
 * The master key stays an API/bootstrap credential and must never be exchanged
 * for a browser session.
 */
admin.all("/login", (c) => {
  c.header("cache-control", "no-store");
  return c.json(
    {
      error: {
        message:
          "Dashboard login uses /login with a Relay account; master-key browser login is disabled",
      },
    },
    410,
  );
});

admin.post("/logout", (c) => {
  const cookie = getCookie(c, SESSION_COOKIE_NAME);
  let email: string | null = null;
  if (cookie) {
    const session = resolveDashboardSession(cookie);
    email = session?.email ?? null;
    revokeDashboardSessionByToken(cookie);
  }
  deleteCookie(c, SESSION_COOKIE_NAME, { path: "/" });
  // Also terminate any local provider session so logging out of the admin
  // dashboard does not leave a parallel Relay account session active.
  const localCookie = getCookie(c, USER_SESSION_COOKIE_NAME);
  if (localCookie) {
    destroyLocalUserSession(localCookie);
    deleteCookie(c, USER_SESSION_COOKIE_NAME, { path: "/" });
  }
  insertAudit({
    event: "admin.logout",
    outcome: "success",
    email: email ?? undefined,
    ip: clientIp(c),
  });
  return c.json({ ok: true });
});

/* Public auth metadata + OIDC authorization-code flow (no session required). */

admin.get("/auth-methods", (c) => {
  const oidc = oidcPublicInfo();
  const local = getContextLocalSession(c);
  return c.json({
    oidc: oidc.enabled && !!oidc.clientId,
    setup_required: needsFirstAdminSetup(),
    local: local
      ? {
          signed_in: true,
          admin: !!local.role?.admin,
          email: local.view.email,
        }
      : { signed_in: false, admin: false, email: null },
  });
});

admin.get("/oidc/login", async (c) => {
  const rate = takeToken(`admin:oidc:login:${clientIp(c)}`, 30);
  if (!rate.ok) {
    c.header("retry-after", String(rate.retryAfter ?? 60));
    return c.text("Too many sign-in attempts. Try again later.", 429);
  }
  try {
    const { url, state } = await startOidcLogin(c, c.req.query("next"));
    setCookie(c, "rc_oidc_state", state, {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      maxAge: 600,
      secure: isSecureCookieEnabled(c),
    });
    return c.redirect(url, 302);
  } catch (error) {
    return c.text(
      error instanceof Error ? error.message : "OIDC login unavailable",
      503,
    );
  }
});

admin.get("/oidc/callback", async (c) => {
  const rate = takeToken(`admin:oidc:callback:${clientIp(c)}`, 30);
  if (!rate.ok) {
    c.header("retry-after", String(rate.retryAfter ?? 60));
    return c.text("Too many sign-in attempts. Try again later.", 429);
  }
  const idpError = c.req.query("error");
  if (idpError) {
    const description = c.req.query("error_description") || idpError;
    insertAudit({
      event: "oidc.login",
      outcome: "failure",
      detail: description,
      ip: clientIp(c),
    });
    return c.text(`OIDC sign-in was rejected: ${description}`, 400);
  }
  const code = c.req.query("code") || "";
  const state = c.req.query("state") || "";
  if (!code || !state) {
    insertAudit({
      event: "oidc.login",
      outcome: "failure",
      detail: "missing code or state",
      ip: clientIp(c),
    });
    return c.text("OIDC callback is missing code or state", 400);
  }
  const stateCookie = getCookie(c, "rc_oidc_state");
  deleteCookie(c, "rc_oidc_state", { path: "/" });
  if (!stateCookie || !timingSafeEqualString(stateCookie, state)) {
    insertAudit({
      event: "oidc.login",
      outcome: "failure",
      detail: "state cookie mismatch",
      ip: clientIp(c),
    });
    return c.text("OIDC login state mismatch", 400);
  }
  try {
    const result = await completeOidcLogin(code, state);
    const { token: sessionCookie } = createDashboardSession({
      principal: result.email,
      email: result.email,
      groups: result.groups,
      policy: result.policy,
      admin: true,
      ttlMs: 8 * 60 * 60 * 1000,
    });
    setCookie(c, SESSION_COOKIE_NAME, sessionCookie, {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      maxAge: 8 * 60 * 60,
      secure: isSecureCookieEnabled(c),
    });
    insertAudit({
      event: "oidc.login",
      outcome: "success",
      principal: result.email,
      email: result.email,
      groups: result.groups,
      policy: result.policy,
      ip: clientIp(c),
    });
    return c.redirect(result.next || "/", 302);
  } catch (error) {
    const message = error instanceof Error ? error.message : "OIDC sign-in failed";
    if (error instanceof OidcLoginError && error.code === "forbidden") {
      insertAudit({
        event: "oidc.login",
        outcome: "denied",
        detail: message,
        ip: clientIp(c),
      });
      return c.text(`OIDC sign-in is not authorized: ${error.message}`, 403);
    }
    insertAudit({
      event: "oidc.login",
      outcome: "failure",
      detail: message,
      ip: clientIp(c),
    });
    return c.text(message, 400);
  }
});

/* -------------------------------------------------------------------------- */
/* Everything below requires a session or master key                           */
/* -------------------------------------------------------------------------- */

admin.use("*", adminAuth);

admin.get("/me", async (c) => {
  const cookie = getCookie(c, SESSION_COOKIE_NAME);
  const session = cookie ? resolveDashboardSession(cookie) : null;
  const local = getContextLocalSession(c);
  const auth = await authenticate(c);
  const principal = session
    ? {
        email: session.email,
        principal: session.principal,
        groups: session.groups,
        policy: session.policy,
      }
    : local
      ? {
          email: local.view.email,
          principal: local.view.id,
          groups: local.view.groups,
          policy: null,
        }
      : auth?.oidc
        ? {
            email: auth.oidc.email ?? null,
            principal: auth.oidc.sub,
            groups: auth.oidc.groups,
            policy: auth.oidcPolicy ?? null,
          }
        : null;
  return c.json({
    ok: true,
    authenticated: await isAdmin(c),
    version: config.version,
    masterKeyGenerated: config.generatedMasterKey,
    principal,
  });
});

admin.get("/audit", (c) => {
  const rawLimit = Number(c.req.query("limit"));
  const before = Number(c.req.query("before"));
  return c.json({
    events: queryAudit({
      limit: Number.isFinite(rawLimit) ? rawLimit : 100,
      beforeId: Number.isFinite(before) && before > 0 ? before : undefined,
      event: c.req.query("event") || undefined,
      outcome: c.req.query("outcome") || undefined,
    }),
  });
});

admin.delete("/audit", (c) => {
  clearAudit();
  return c.json({ ok: true });
});

admin.get("/sessions", (c) => {
  return c.json({ sessions: listDashboardSessions() });
});

admin.delete("/sessions", (c) => {
  const revoked = revokeAllDashboardSessions();
  return c.json({ ok: true, revoked });
});

admin.delete("/sessions/:id", (c) => {
  const ok = revokeDashboardSession(c.req.param("id"));
  if (!ok) return c.json({ error: { message: "session not found" } }, 404);
  return c.json({ ok: true });
});

/* -------------------------------------------------------------------------- */
/* Providers                                                                  */
/* -------------------------------------------------------------------------- */

function publicProvider(provider: Provider) {
  return {
    id: provider.id,
    name: provider.name,
    type: provider.type,
    base_url: provider.base_url,
    enabled: !!provider.enabled,
    has_key: !!provider.api_key,
    key_hint: secretHint(provider.api_key),
    priority: provider.priority,
    created_at: provider.created_at,
  };
}

admin.get("/providers", (c) => {
  return c.json({
    providers: listProviders().map(publicProvider),
  });
});

admin.post("/providers", async (c) => {
  const input = await readProviderInput(c);
  if (!input) return c.json({ error: { message: "invalid body" } }, 400);
  if (!input.name || !input.base_url) {
    return c.json({ error: { message: "name and base_url are required" } }, 400);
  }
  try {
    validateProviderUrl(input.base_url);
  } catch (err) {
    return c.json(
      { error: { message: err instanceof Error ? err.message : "invalid base_url" } },
      400,
    );
  }
  const provider = createProvider(input);
  return c.json({ provider: publicProvider(provider) }, 201);
});

admin.patch("/providers/:id", async (c) => {
  const input = await readProviderInput(c);
  if (!input) return c.json({ error: { message: "invalid body" } }, 400);
  const id = c.req.param("id");
  const existing = getProvider(id);
  if (!existing) return c.json({ error: { message: "provider not found" } }, 404);
  if (input.base_url !== undefined) {
    try {
      validateProviderUrl(input.base_url);
    } catch (err) {
      return c.json(
        { error: { message: err instanceof Error ? err.message : "invalid base_url" } },
        400,
      );
    }
    try {
      const oldUrl = new URL(existing.base_url);
      const newUrl = new URL(input.base_url);
      if (oldUrl.origin !== newUrl.origin) {
        if (listProviderKeys(id).length > 0) {
          return c.json(
            {
              error: {
                message:
                  "remove provider keys before changing base_url origin",
              },
            },
            400,
          );
        }
        if (existing.api_key && !input.api_key) {
          return c.json(
            {
              error: {
                message:
                  "re-enter api_key when changing base_url origin",
              },
            },
            400,
          );
        }
      }
    } catch {
      return c.json({ error: { message: "invalid base_url" } }, 400);
    }
  }
  const provider = updateProvider(id, input);
  if (!provider) return c.json({ error: { message: "provider not found" } }, 404);
  return c.json({ provider: publicProvider(provider) });
});

admin.delete("/providers/:id", (c) => {
  const ok = deleteProvider(c.req.param("id"));
  if (!ok) return c.json({ error: { message: "provider not found" } }, 404);
  return c.json({ ok: true });
});

admin.get("/providers/:id/keys", (c) => {
  return c.json({ keys: listProviderKeys(c.req.param("id")) });
});

admin.post("/providers/:id/keys", async (c) => {
  const providerId = c.req.param("id");
  if (!getProvider(providerId)) {
    return c.json({ error: { message: "provider not found" } }, 404);
  }
  const body = (await c.req.json().catch(() => null)) as {
    label?: unknown;
    api_key?: unknown;
  } | null;
  if (!body || typeof body.api_key !== "string" || !body.api_key.trim()) {
    return c.json({ error: { message: "api_key is required" } }, 400);
  }
  const label = typeof body.label === "string" ? body.label.trim() : "";
  const key = addProviderKey(providerId, label, body.api_key);
  return c.json({ key }, 201);
});

admin.delete("/providers/keys/:keyId", (c) => {
  const ok = deleteProviderKey(c.req.param("keyId"));
  if (!ok) return c.json({ error: { message: "key not found" } }, 404);
  return c.json({ ok: true });
});

function providerForProbe(
  body: Record<string, any>,
): { provider: Provider } | { error: string } {
  const existing = body.id ? getProvider(String(body.id)) : null;
  const type = PROVIDER_TYPES.includes(body.type as Provider["type"])
    ? (body.type as Provider["type"])
    : (existing?.type ?? "openai");

  let baseUrl: string;
  if (existing) {
    const savedBase = existing.base_url.trim().replace(/\/+$/, "");
    const requestedBase =
      typeof body.base_url === "string"
        ? body.base_url.trim().replace(/\/+$/, "")
        : "";
    // Never allow a saved provider's stored credential to be sent to a
    // caller-chosen URL. The saved base_url is authoritative for saved probes.
    if (requestedBase && requestedBase.toLowerCase() !== savedBase.toLowerCase()) {
      return { error: "base_url cannot be changed when testing a saved provider" };
    }
    baseUrl = savedBase;
  } else {
    baseUrl = String(body.base_url ?? "")
      .trim()
      .replace(/\/+$/, "");
  }

  return {
    provider: {
      id: existing?.id ?? "probe",
      name:
        typeof body.name === "string" && body.name.trim()
          ? body.name.trim()
          : (existing?.name ?? "probe"),
      type,
      base_url: baseUrl,
      api_key:
        typeof body.api_key === "string" && body.api_key.trim()
          ? body.api_key.trim()
          : (existing?.api_key ?? ""),
      enabled: 1,
      priority: existing?.priority ?? 100,
      created_at: existing?.created_at ?? new Date().toISOString(),
    },
  };
}

/** Probe a saved provider or unsaved form values against its `/models` endpoint. */
admin.post("/providers/test", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<
    string,
    any
  > | null;
  if (!body || (!body.base_url && !body.id)) {
    return c.json({ error: { message: "base_url or id is required" } }, 400);
  }
  const resolved = providerForProbe(body);
  if ("error" in resolved) {
    return c.json({ error: { message: resolved.error } }, 400);
  }
  const provider = resolved.provider;
  if (!provider.base_url) {
    return c.json({ error: { message: "base_url is required" } }, 400);
  }
  const result = await probeProvider(provider);
  return c.json(result);
});

admin.post("/providers/reorder", async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    ids?: unknown;
  } | null;
  if (!body || !Array.isArray(body.ids)) {
    return c.json({ error: { message: "ids array is required" } }, 400);
  }
  reorderProviders(body.ids.filter((s): s is string => typeof s === "string"));
  invalidateCatalog();
  return c.json({ ok: true, providers: listProviders().map(publicProvider) });
});

admin.get("/providers/health", (c) => {
  const minutes = Number(c.req.query("minutes") ?? 60);
  return c.json({
    providers: getProviderHealth(Number.isFinite(minutes) ? minutes : 60),
  });
});

async function readProviderInput(c: any): Promise<ProviderInput | null> {
  try {
    const body = (await c.req.json()) as Record<string, unknown>;
    const input: ProviderInput = {};
    if (typeof body.name === "string") input.name = body.name;
    if (typeof body.type === "string") {
      if (!PROVIDER_TYPES.includes(body.type as Provider["type"])) return null;
      input.type = body.type as Provider["type"];
    }
    if (typeof body.base_url === "string") input.base_url = body.base_url;
    // Only overwrite the key when the client actually sends one.
    if (typeof body.api_key === "string" && body.api_key.trim() !== "") {
      input.api_key = body.api_key.trim();
    }
    if (body.enabled !== undefined) input.enabled = body.enabled as boolean;
    return input;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Catalog                                                                    */
/* -------------------------------------------------------------------------- */

admin.get("/models", async (c) => {
  const force = c.req.query("refresh") === "1";
  const catalog = await getCatalog(force);
  const hidden = getHiddenModels();
  const exposure = getClaudeExposure();
  const publicIds = buildPublicIdMap(catalog.models, exposure);
  const family = buildFamilyMetadata(catalog.models, exposure, getAliasTier());

  const groups = new Map<
    string,
    {
      providerId: string;
      providerName: string;
      models: {
        slug: string;
        upstreamId: string;
        displayName: string;
        createdAt: string;
        visible: boolean;
        publicId: string;
        familyTier: string | null;
        isFamilyDefault: boolean;
      }[];
    }
  >();

  for (const model of catalog.models) {
    let group = groups.get(model.providerId);
    if (!group) {
      group = {
        providerId: model.providerId,
        providerName: model.providerName,
        models: [],
      };
      groups.set(model.providerId, group);
    }
    group.models.push({
      slug: model.slug,
      upstreamId: model.upstreamId,
      displayName: model.displayName,
      createdAt: model.createdAt,
      visible: !hidden.has(model.slug),
      publicId: publicIds.get(model.slug) ?? model.slug,
      familyTier: family.get(model.slug)?.tier ?? null,
      isFamilyDefault: family.get(model.slug)?.isDefault ?? false,
    });
  }

  return c.json({
    refreshedAt: new Date(catalog.at).toISOString(),
    total: catalog.models.length,
    visible: catalog.models.filter((m) => !hidden.has(m.slug)).length,
    exposure,
    errors: catalog.errors,
    groups: [...groups.values()],
  });
});

admin.post("/models/refresh", async (c) => {
  invalidateCatalog();
  const catalog = await getCatalog(true);
  return c.json({
    ok: true,
    total: catalog.models.length,
    errors: catalog.errors,
  });
});

admin.post("/models/visibility", async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    slug?: string;
    visible?: boolean;
  } | null;
  if (!body || typeof body.slug !== "string") {
    return c.json({ error: { message: "slug is required" } }, 400);
  }
  setModelVisibility(body.slug, body.visible !== false);
  return c.json({ ok: true, slug: body.slug, visible: body.visible !== false });
});

admin.post("/models/visibility/bulk", async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    providerId?: string;
    slugs?: unknown;
    visible?: boolean;
  } | null;
  if (!body) return c.json({ error: { message: "invalid body" } }, 400);

  let slugs = Array.isArray(body.slugs)
    ? body.slugs.filter((s): s is string => typeof s === "string")
    : [];

  if (body.providerId) {
    const catalog = await getCatalog();
    slugs = catalog.models
      .filter((m) => m.providerId === body.providerId)
      .map((m) => m.slug);
  }

  if (!slugs.length) {
    return c.json({ error: { message: "no models matched" } }, 400);
  }
  setModelsVisibility(slugs, body.visible !== false);
  return c.json({
    ok: true,
    updated: slugs.length,
    visible: body.visible !== false,
  });
});

admin.post("/models/test", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { model?: string } | null;
  if (!body || typeof body.model !== "string" || !body.model) {
    return c.json({ error: { message: "model is required" } }, 400);
  }

  const started = Date.now();
  const response = await executeMessages(
    {
      model: body.model,
      max_tokens: 48,
      messages: [
        { role: "user", content: "Reply with exactly the word: pong" },
      ],
      stream: false,
    },
    { path: "/admin/test", allowHidden: true },
  );
  const latencyMs = Date.now() - started;
  const data = (await response.json().catch(() => null)) as any;

  if (!response.ok) {
    return c.json({
      ok: false,
      status: response.status,
      latency_ms: latencyMs,
      error: data?.error?.message ?? "request failed",
    });
  }

  const output = Array.isArray(data?.content)
    ? data.content
        .filter((block: any) => block?.type === "text")
        .map((block: any) => block.text)
        .join("")
        .trim()
    : "";

  return c.json({
    ok: true,
    status: response.status,
    latency_ms: latencyMs,
    model: data?.model,
    output,
    usage: data?.usage ?? { input_tokens: 0, output_tokens: 0 },
  });
});

/* -------------------------------------------------------------------------- */
/* Client API keys                                                            */
/* -------------------------------------------------------------------------- */

admin.get("/keys", (c) => {
  const usage = getKeyUsageMap();
  const keys = listApiKeys().map((key) => ({
    ...key,
    usage:
      usage.get(key.id) ?? {
        requests: 0,
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
      },
  }));
  return c.json({ keys });
});

function pickField(
  body: Record<string, unknown>,
  ...names: string[]
): unknown {
  for (const name of names) {
    if (body[name] !== undefined) return body[name];
  }
  return undefined;
}

function modelListField(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new ApiKeyValidationError(`${label} must be an array of strings`);
  }
  return (value as string[]).map((item) => item.trim()).filter(Boolean);
}

admin.post("/keys", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: { message: "invalid body" } }, 400);
  }
  if (typeof body.name !== "string" || !body.name.trim()) {
    return c.json({ error: { message: "name is required" } }, 400);
  }

  try {
    const allowedModels = modelListField(
      pickField(body, "allowed_models", "allowedModels"),
      "allowedModels",
    );
    const deniedModels = modelListField(
      pickField(body, "denied_models", "deniedModels"),
      "deniedModels",
    );

    const rawConfigDelivery = pickField(
      body,
      "config_delivery",
      "configDelivery",
    );
    let configDelivery = false;
    if (rawConfigDelivery !== undefined && rawConfigDelivery !== null) {
      if (typeof rawConfigDelivery !== "boolean") {
        throw new ApiKeyValidationError("configDelivery must be a boolean");
      }
      configDelivery = rawConfigDelivery;
    }

    const rawRpm = pickField(body, "rpm");
    let rpm: number | undefined;
    if (rawRpm !== undefined && rawRpm !== null) {
      if (
        typeof rawRpm !== "number" ||
        !Number.isInteger(rawRpm) ||
        rawRpm < 0 ||
        rawRpm > 1_000_000
      ) {
        throw new ApiKeyValidationError(
          "rpm must be an integer between 0 and 1000000",
        );
      }
      rpm = rawRpm;
    }

    const rawExpires = pickField(body, "expires_at", "expiresAt");
    let expiresAt: string | null = null;
    if (rawExpires !== undefined) {
      if (rawExpires === null) {
        expiresAt = null;
      } else if (
        typeof rawExpires === "string" &&
        !Number.isNaN(Date.parse(rawExpires))
      ) {
        expiresAt = new Date(Date.parse(rawExpires)).toISOString();
      } else {
        throw new ApiKeyValidationError(
          "expiresAt must be null or a valid ISO date string",
        );
      }
    } else {
      const days = Number(body.expires_in_days);
      expiresAt =
        Number.isFinite(days) && days > 0
          ? new Date(Date.now() + days * 86_400_000).toISOString()
          : null;
    }

    const rawBudgetUsd = pickField(body, "budget_usd", "budgetUsd");
    let budgetUsd: number | undefined;
    if (rawBudgetUsd !== undefined && rawBudgetUsd !== null) {
      if (
        typeof rawBudgetUsd !== "number" ||
        !Number.isFinite(rawBudgetUsd) ||
        rawBudgetUsd < 0
      ) {
        throw new ApiKeyValidationError(
          "budgetUsd must be a non-negative number",
        );
      }
      budgetUsd = rawBudgetUsd;
    }

    const rawBudgetPeriod = pickField(body, "budget_period", "budgetPeriod");
    let budgetPeriod: string | undefined;
    if (rawBudgetPeriod !== undefined && rawBudgetPeriod !== null) {
      if (
        typeof rawBudgetPeriod !== "string" ||
        !["monthly", "daily", "total"].includes(rawBudgetPeriod)
      ) {
        throw new ApiKeyValidationError(
          "budgetPeriod must be monthly, daily, or total",
        );
      }
      budgetPeriod = rawBudgetPeriod;
    }

    const { secret, key } = createApiKey({
      name: body.name,
      scope: typeof body.scope === "string" ? body.scope : undefined,
      allowedModels,
      deniedModels,
      expiresAt,
      budgetUsd,
      budgetPeriod,
      configDelivery,
      rpm,
    });
    // The secret is returned exactly once; only its hash and prefix are stored.
    return c.json({ secret, key }, 201);
  } catch (error) {
    if (error instanceof ApiKeyValidationError) {
      return c.json({ error: { message: error.message } }, 400);
    }
    throw error;
  }
});

admin.patch("/keys/:id", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: { message: "invalid body" } }, 400);
  }

  const update: UpdateKeyInput = {};
  if (body.name !== undefined) update.name = body.name as string;
  const rawAllowed = pickField(body, "allowed_models", "allowedModels");
  if (rawAllowed !== undefined) {
    if (rawAllowed === null) update.allowedModels = [];
    else if (
      !Array.isArray(rawAllowed) ||
      rawAllowed.some((item) => typeof item !== "string")
    ) {
      return c.json(
        { error: { message: "allowedModels must be an array of strings" } },
        400,
      );
    } else update.allowedModels = rawAllowed as string[];
  }
  const rawDenied = pickField(body, "denied_models", "deniedModels");
  if (rawDenied !== undefined) {
    if (rawDenied === null) update.deniedModels = [];
    else if (
      !Array.isArray(rawDenied) ||
      rawDenied.some((item) => typeof item !== "string")
    ) {
      return c.json(
        { error: { message: "deniedModels must be an array of strings" } },
        400,
      );
    } else update.deniedModels = rawDenied as string[];
  }
  const rawExpires = pickField(body, "expires_at", "expiresAt");
  if (rawExpires !== undefined) {
    update.expiresAt = rawExpires as string | null;
  }
  const rawConfigDelivery = pickField(
    body,
    "config_delivery",
    "configDelivery",
  );
  if (rawConfigDelivery !== undefined) {
    update.configDelivery = rawConfigDelivery as boolean;
  }
  const rawBudgetUsd = pickField(body, "budget_usd", "budgetUsd");
  if (rawBudgetUsd !== undefined) {
    update.budgetUsd = rawBudgetUsd as number;
  }
  const rawBudgetPeriod = pickField(body, "budget_period", "budgetPeriod");
  if (rawBudgetPeriod !== undefined) {
    update.budgetPeriod = rawBudgetPeriod as string;
  }
  const rawRpm = pickField(body, "rpm");
  if (rawRpm !== undefined) {
    update.rpm = rawRpm as number;
  }

  try {
    const key = updateApiKey(c.req.param("id"), update);
    if (!key) return c.json({ error: { message: "key not found" } }, 404);
    return c.json({ ok: true, key });
  } catch (error) {
    if (error instanceof ApiKeyValidationError) {
      return c.json({ error: { message: error.message } }, 400);
    }
    throw error;
  }
});

admin.post("/keys/:id/rotate", (c) => {
  const rotated = rotateApiKey(c.req.param("id"));
  if (!rotated) {
    return c.json({ error: { message: "key not found or revoked" } }, 404);
  }
  return c.json({ ok: true, key: rotated.key, secret: rotated.secret });
});

admin.delete("/keys/:id", (c) => {
  const ok = revokeApiKey(c.req.param("id"));
  if (!ok) {
    return c.json({ error: { message: "key not found or already revoked" } }, 404);
  }
  return c.json({ ok: true });
});

/* -------------------------------------------------------------------------- */
/* Portable Claude Desktop setup config                                       */
/* -------------------------------------------------------------------------- */

const DESKTOP_KEY_PERIODS = new Set(["monthly", "daily", "total"]);

admin.post("/desktop-config", async (c) => {
  const parsed = await c.req.json().catch(() => null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return c.json({ error: { message: "invalid body" } }, 400);
  }
  const raw = parsed as Record<string, unknown>;
  const hasApiKey = raw.api_key !== undefined && raw.api_key !== null;
  const hasCreateKey = raw.create_key !== undefined && raw.create_key !== null;
  if (hasApiKey && hasCreateKey) {
    return c.json(
      { error: { message: "api_key and create_key cannot be used together" } },
      400,
    );
  }

  const input: Record<string, unknown> = { ...raw };
  delete input.create_key;

  // When a Desktop bootstrap server is configured, generated setup bundles
  // also enable polling (bootstrap keys) unless the caller supplied explicit
  // bootstrap fields.
  const explicitBootstrap = [
    "bootstrap_enabled",
    "bootstrap_url",
    "bootstrap_headers",
    "bootstrap_headers_helper",
    "bootstrap_oidc",
  ].some((key) => raw[key] !== undefined);
  if (!explicitBootstrap) {
    const bootstrapConfig = getDesktopBootstrapConfig();
    if (bootstrapConfig.updatedAt) {
      const endpoint = `${publicOrigin(c)}/desktop/bootstrap`;
      const token = getDesktopBootstrapToken();
      const minimal = buildMinimalLocalConfig(endpoint, token ?? undefined);
      let include = true;
      if (minimal.bootstrapOidc) {
        input.bootstrap_oidc = minimal.bootstrapOidc;
      } else if (minimal.bootstrapHeaders) {
        const headerValues = Object.values(
          minimal.bootstrapHeaders as Record<string, unknown>,
        );
        if (headerValues.some((value) => value === "<bootstrap-token>")) {
          include = false;
        } else {
          input.bootstrap_headers = minimal.bootstrapHeaders;
        }
      } else if (bootstrapConfig.require_token) {
        include = false;
      }
      if (include) {
        input.bootstrap_enabled = true;
        input.bootstrap_url = minimal.bootstrapUrl;
        input.trust_bootstrap_delivery = true;
      }
    }
  }

  let createdKey: {
    id: string;
    name: string;
    prefix: string;
    allowed_models: string[];
    expires_at: string | null;
  } | null = null;

  if (hasApiKey) {
    if (typeof raw.api_key !== "string" || !raw.api_key.trim()) {
      return c.json(
        { error: { message: "api_key must be a non-empty string" } },
        400,
      );
    }
    const apiKey = raw.api_key.trim();
    if (isValidMasterKey(apiKey)) {
      return c.json(
        {
          error: {
            message: "use a scoped client key, not the master key",
          },
        },
        400,
      );
    }
    const resolved = resolveApiKey(apiKey);
    if (!resolved) {
      return c.json(
        {
          error: {
            message: "api_key is not a valid active Relay client key",
          },
        },
        400,
      );
    }
    if (resolved.scope !== "inference") {
      return c.json(
        { error: { message: "api_key must be an inference-scoped client key" } },
        400,
      );
    }
    input.api_key = apiKey;
  }

  if (hasCreateKey) {
    const createKey = raw.create_key;
    if (
      !createKey ||
      typeof createKey !== "object" ||
      Array.isArray(createKey)
    ) {
      return c.json({ error: { message: "create_key must be an object" } }, 400);
    }
    const ck = createKey as Record<string, unknown>;
    if (
      raw.credential_kind !== undefined &&
      raw.credential_kind !== null &&
      raw.credential_kind !== "" &&
      raw.credential_kind !== "static"
    ) {
      return c.json(
        {
          error: {
            message: 'create_key requires credential_kind "static"',
          },
        },
        400,
      );
    }

    let name = "Claude Desktop setup";
    if (ck.name !== undefined && ck.name !== null) {
      if (typeof ck.name !== "string") {
        return c.json(
          { error: { message: "create_key.name must be a string" } },
          400,
        );
      }
      if (ck.name.trim()) name = ck.name.trim();
    }

    let allowedModels: string[] | undefined;
    if (ck.allowed_models !== undefined && ck.allowed_models !== null) {
      if (
        !Array.isArray(ck.allowed_models) ||
        ck.allowed_models.some((item) => typeof item !== "string")
      ) {
        return c.json(
          {
            error: {
              message: "create_key.allowed_models must be an array of strings",
            },
          },
          400,
        );
      }
      allowedModels = ck.allowed_models
        .map((item) => (item as string).trim())
        .filter(Boolean);
    }

    let budgetUsd: number | undefined;
    if (ck.budget_usd !== undefined && ck.budget_usd !== null) {
      if (
        typeof ck.budget_usd !== "number" ||
        !Number.isFinite(ck.budget_usd) ||
        ck.budget_usd < 0
      ) {
        return c.json(
          {
            error: {
              message: "create_key.budget_usd must be a non-negative number",
            },
          },
          400,
        );
      }
      budgetUsd = ck.budget_usd;
    }

    let budgetPeriod: string | undefined;
    if (ck.budget_period !== undefined && ck.budget_period !== null) {
      if (
        typeof ck.budget_period !== "string" ||
        !DESKTOP_KEY_PERIODS.has(ck.budget_period)
      ) {
        return c.json(
          {
            error: {
              message:
                "create_key.budget_period must be monthly, daily, or total",
            },
          },
          400,
        );
      }
      budgetPeriod = ck.budget_period;
    }

    let expiresInDays = 30;
    if (ck.expires_in_days !== undefined && ck.expires_in_days !== null) {
      if (
        typeof ck.expires_in_days !== "number" ||
        !Number.isFinite(ck.expires_in_days) ||
        ck.expires_in_days <= 0
      ) {
        return c.json(
          {
            error: {
              message: "create_key.expires_in_days must be a positive number",
            },
          },
          400,
        );
      }
      expiresInDays = ck.expires_in_days;
    }

    // Default the key's allow-list to the public IDs embedded in the profile.
    let resolvedAllowed = allowedModels;
    if (resolvedAllowed === undefined) {
      try {
        const entries = await resolveDesktopModels(
          (raw.models === undefined || raw.models === null
            ? "all"
            : raw.models) as never,
        );
        resolvedAllowed = entries.map((entry) => entry.name);
      } catch (error) {
        if (error instanceof DesktopConfigError) {
          return c.json({ error: { message: error.message } }, 400);
        }
        throw error;
      }
    }

    const expiresAt = new Date(
      Date.now() + expiresInDays * 86_400_000,
    ).toISOString();
    const created = createApiKey({
      name,
      scope: "inference",
      allowedModels: resolvedAllowed,
      expiresAt,
      budgetUsd,
      budgetPeriod,
    });
    createdKey = {
      id: created.key.id,
      name: created.key.name,
      prefix: created.key.prefix,
      allowed_models: created.key.allowed_models,
      expires_at: created.key.expires_at,
    };
    input.api_key = created.secret;
    input.credential_kind = "static";
  }

  try {
    const config = await buildDesktopConfig(
      input as unknown as DesktopConfigInput,
      publicOrigin(c),
    );
    const base64 = encodeDesktopConfig(config);
    return c.json({
      ok: true,
      format: config.format,
      version: config.version,
      base64,
      config,
      modelCount: config.modelCount,
      ...(createdKey ? { key: createdKey } : {}),
      note: "base64 is encoding, not encryption; handle like a secret",
    });
  } catch (error) {
    if (createdKey) {
      try {
        revokeApiKey(createdKey.id);
      } catch {
        /* ignore cleanup failure */
      }
    }
    if (error instanceof DesktopConfigError) {
      return c.json({ error: { message: error.message } }, 400);
    }
    return c.json(
      { error: { message: "failed to generate desktop config" } },
      500,
    );
  }
});

admin.post("/desktop-config/decode", async (c) => {
  const parsed = await c.req.json().catch(() => null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return c.json({ error: { message: "invalid body" } }, 400);
  }
  const base64 = (parsed as Record<string, unknown>).base64;
  if (typeof base64 !== "string" || !base64.trim()) {
    return c.json({ error: { message: "base64 is required" } }, 400);
  }
  try {
    const config = decodeDesktopConfig(base64);
    return c.json({ ok: true, config });
  } catch (error) {
    if (error instanceof DesktopConfigError) {
      return c.json({ error: { message: error.message } }, 400);
    }
    return c.json(
      { error: { message: "failed to decode desktop config" } },
      500,
    );
  }
});

/* -------------------------------------------------------------------------- */
/* Enterprise policy                                                          */
/* -------------------------------------------------------------------------- */

function enterprisePolicyResponse(c: any) {
  return {
    ok: true,
    ...enterprisePolicyView(),
    endpoint: `${publicOrigin(c)}/managed/settings`,
  };
}

admin.get("/enterprise-policy", (c) => {
  return c.json(enterprisePolicyResponse(c));
});

admin.post("/enterprise-policy", async (c) => {
  const parsed = await c.req.json().catch(() => null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return c.json({ error: { message: "invalid body" } }, 400);
  }
  const raw = parsed as Record<string, unknown>;
  const input = Object.prototype.hasOwnProperty.call(raw, "policy")
    ? raw.policy
    : raw;
  try {
    setEnterprisePolicy(input);
  } catch (error) {
    if (error instanceof EnterprisePolicyError) {
      return c.json({ error: { message: error.message } }, 400);
    }
    throw error;
  }
  return c.json(enterprisePolicyResponse(c));
});

admin.delete("/enterprise-policy", (c) => {
  clearEnterprisePolicy();
  return c.json(enterprisePolicyResponse(c));
});

/* -------------------------------------------------------------------------- */
/* Claude Desktop bootstrap config server                                     */
/* -------------------------------------------------------------------------- */

admin.get("/bootstrap-config", (c) => {
  const view = desktopBootstrapViewForRequest(publicOrigin(c));
  return c.json({
    ok: true,
    ...view,
  });
});

admin.post("/bootstrap-config", async (c) => {
  const parsed = await c.req.json().catch(() => null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return c.json({ error: { message: "invalid body" } }, 400);
  }
  let result: ReturnType<typeof saveDesktopBootstrapConfig>;
  try {
    result = saveDesktopBootstrapConfig(parsed);
  } catch (error) {
    if (error instanceof DesktopBootstrapError) {
      return c.json({ error: { message: error.message } }, 400);
    }
    throw error;
  }
  const view = desktopBootstrapViewForRequest(publicOrigin(c), result.token);
  return c.json({
    ok: true,
    ...view,
  });
});

/**
 * Admin diagnostic: simulate exactly what a Claude Desktop device would get
 * from GET /desktop/bootstrap (same token verification, config build and
 * profile generation) without making an HTTP loop back into the server.
 */
admin.post("/bootstrap-config/test", async (c) => {
  const rawText = await c.req.text().catch(() => "");
  let body: Record<string, unknown> = {};
  if (rawText.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return c.json({ error: { message: "invalid body" } }, 400);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: { message: "invalid body" } }, 400);
    }
    body = parsed as Record<string, unknown>;
  }
  if (
    body.token !== undefined &&
    body.token !== null &&
    typeof body.token !== "string"
  ) {
    return c.json({ error: { message: "token must be a string" } }, 400);
  }
  const token =
    typeof body.token === "string" ? body.token : undefined;

  const config = getDesktopBootstrapConfig();
  const origin = publicOrigin(c);
  const warnings: string[] = [];

  const effectiveBase = (config.base_url ?? origin).replace(/\/+$/, "");
  try {
    const parsedUrl = new URL(effectiveBase);
    if (parsedUrl.protocol !== "https:") {
      warnings.push(
        `gateway base URL uses ${parsedUrl.protocol}// — use HTTPS for production devices`,
      );
    }
    const host = parsedUrl.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]" ||
      host.endsWith(".localhost")
    ) {
      warnings.push(
        `gateway base URL points at loopback host "${parsedUrl.hostname}" — only reachable on this machine`,
      );
    }
  } catch {
    warnings.push("gateway base URL is not a valid URL");
  }
  if (!(process.env.PUBLIC_URL || "").trim()) {
    warnings.push(
      "PUBLIC_URL is not set — the device profile base URL is derived from the request origin",
    );
  }
  if (!config.require_token) {
    warnings.push(
      config.credential_kind === "static"
        ? "bootstrap token requirement is disabled (require_token=false) — static credentials still require token or admin authentication"
        : "bootstrap token requirement is disabled (require_token=false) — anyone who can reach the endpoint can fetch the profile",
    );
  }
  if (config.require_token && !config.token_encrypted) {
    warnings.push(
      "require_token is enabled but no bootstrap token is stored — devices cannot authenticate",
    );
  }

  const openAllowed =
    !config.require_token && config.credential_kind !== "static";
  const tokenAccepted = verifyBootstrapToken(token) || openAllowed;
  if (!tokenAccepted) {
    return c.json({
      ok: false,
      status: 401,
      tokenAccepted: false,
      error: "bootstrap token rejected",
      warnings,
    });
  }

  try {
    const input = buildBootstrapInput(config);
    if (config.credential_kind === "static" && input.api_key) {
      const resolved = resolveApiKey(input.api_key);
      if (!resolved) {
        warnings.push(
          "stored static api_key is not an active Relay client key (expired or revoked)",
        );
      } else {
        const prefix = input.api_key.slice(0, 20);
        const publicKey = listApiKeys().find((key) => key.prefix === prefix);
        if (publicKey?.expires_at) {
          const remainingMs =
            new Date(publicKey.expires_at).getTime() - Date.now();
          if (remainingMs <= 0) {
            warnings.push(
              `static api_key expired at ${publicKey.expires_at}`,
            );
          } else if (remainingMs < 7 * 86_400_000) {
            warnings.push(
              `static api_key expires soon (${publicKey.expires_at})`,
            );
          }
        }
      }
    }

    const built = await buildDesktopConfig(input, origin);
    const profile = built.profile;
    const models = Array.isArray(profile.inferenceModels)
      ? profile.inferenceModels
      : [];
    if (models.length === 0) {
      warnings.push(
        "generated profile contains no inference models — check model visibility or the bootstrap models selection",
      );
    }
    return c.json({
      ok: true,
      status: 200,
      tokenAccepted: true,
      profileKeys: Object.keys(profile),
      modelCount: models.length,
      credentialKind:
        (profile.inferenceCredentialKind as string | undefined) ??
        config.credential_kind,
      baseUrl: profile.inferenceGatewayBaseUrl,
      warnings,
    });
  } catch (error) {
    if (
      error instanceof DesktopBootstrapError ||
      error instanceof DesktopConfigError
    ) {
      return c.json({
        ok: false,
        status: 500,
        tokenAccepted: true,
        error: error.message,
        warnings,
      });
    }
    throw error;
  }
});

/* -------------------------------------------------------------------------- */
/* Logs & stats                                                               */
/* -------------------------------------------------------------------------- */

function parseLogQuery(c: any, defaultLimit = 100): LogQuery {
  const rawLimit = Number(c.req.query("limit"));
  const before = Number(c.req.query("before"));
  return {
    limit: Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : defaultLimit,
    beforeId: Number.isFinite(before) && before > 0 ? before : undefined,
    model: c.req.query("model") || undefined,
    provider: c.req.query("provider") || undefined,
    status: c.req.query("status") || undefined,
    q: c.req.query("q") || undefined,
    since: c.req.query("since") || undefined,
    until: c.req.query("until") || undefined,
    includeTest: c.req.query("include_test") === "1",
  };
}

function csvCell(value: unknown): string {
  let text = value == null ? "" : String(value);
  // Neutralize spreadsheet formulas (Excel/LibreOffice execute cells starting
  // with these characters unless prefixed with a literal quote).
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

admin.get("/logs/export.csv", (c) => {
  const options = parseLogQuery(c, 10_000);
  options.limit = Math.min(options.limit ?? 10_000, 10_000);
  const rows = queryLogs(options);
  const columns = [
    "id",
    "ts",
    "model",
    "upstream_model",
    "provider",
    "status",
    "ok",
    "latency_ms",
    "stream",
    "input_tokens",
    "output_tokens",
    "attempt",
    "key_name",
    "principal_email",
    "policy_name",
    "error",
    "error_body",
  ];
  const csv = [
    columns.join(","),
    ...rows.map((row) =>
      columns
        .map((col) =>
          csvCell((row as unknown as Record<string, unknown>)[col]),
        )
        .join(","),
    ),
  ].join("\n");
  c.header("content-type", "text/csv; charset=utf-8");
  c.header("content-disposition", 'attachment; filename="relay-logs.csv"');
  return c.body(csv);
});

const MAX_LOG_STREAMS = 50;
const LOG_STREAM_POLL_MS = 1500;
const LOG_STREAM_BATCH = 500;

interface LogStreamHandle {
  closed: boolean;
  ready: boolean;
  lastId: number;
  send: ((rows: RequestLog[]) => Promise<void>) | null;
  abort: (() => void) | null;
  onClose: (() => void) | null;
}
const logStreamHandles = new Set<LogStreamHandle>();
let logPollerTimer: ReturnType<typeof setInterval> | null = null;
let logPollerInFlight = false;

function stopLogPollerIfIdle(): void {
  if (logStreamHandles.size > 0 || !logPollerTimer) return;
  clearInterval(logPollerTimer);
  logPollerTimer = null;
}

/** Start the single shared log poller (unref'd) if it isn't running. */
function ensureLogPoller(): void {
  if (logPollerTimer) return;
  logPollerTimer = setInterval(() => {
    void pollLogStreams();
  }, LOG_STREAM_POLL_MS);
  (logPollerTimer as { unref?: () => void }).unref?.();
}

/** One DB query per interval, fanned out to every active log stream. */
async function pollLogStreams(): Promise<void> {
  if (logPollerInFlight) return;
  const clients = [...logStreamHandles].filter(
    (handle) => !handle.closed && handle.ready && handle.send,
  );
  if (!clients.length) {
    stopLogPollerIfIdle();
    return;
  }
  logPollerInFlight = true;
  try {
    let minLastId = clients[0]!.lastId;
    for (const client of clients) {
      if (client.lastId < minLastId) minLastId = client.lastId;
    }
    const rows = logsAfter(minLastId, LOG_STREAM_BATCH);
    if (!rows.length) return;
    await Promise.all(
      clients.map(async (client) => {
        if (client.closed || !client.send) return;
        const fresh = rows.filter((row) => row.id > client.lastId);
        if (!fresh.length) return;
        try {
          await client.send(fresh);
          const maxId = fresh[fresh.length - 1]!.id;
          if (maxId > client.lastId) client.lastId = maxId;
        } catch (err) {
          // DB may be closing during shutdown; don't crash the poller.
          console.error(
            "[router] log stream write failed:",
            err instanceof Error ? err.message : err,
          );
        }
      }),
    );
  } catch (err) {
    // DB may be closing during shutdown; keep the stream from crashing.
    console.error(
      "[router] log stream poll failed:",
      err instanceof Error ? err.message : err,
    );
  } finally {
    logPollerInFlight = false;
  }
}

/** Terminate every active `/admin/logs/stream` SSE connection (graceful shutdown). */
export function closeLogStreams(): void {
  for (const handle of [...logStreamHandles]) {
    handle.closed = true;
    try {
      handle.onClose?.();
    } catch {
      /* ignore */
    }
    try {
      handle.abort?.();
    } catch {
      /* ignore */
    }
  }
  logStreamHandles.clear();
  if (logPollerTimer) {
    clearInterval(logPollerTimer);
    logPollerTimer = null;
  }
}

export function activeLogStreamCount(): number {
  return logStreamHandles.size;
}

/** Parse a positive integer log cursor from `?after=` or Last-Event-ID. */
function parseLogCursor(raw: string | undefined | null): number | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

admin.get("/logs/stream", (c) => {
  if (logStreamHandles.size >= MAX_LOG_STREAMS) {
    return c.json({ error: { message: "too many open log streams" } }, 503);
  }
  // The query cursor wins when supplied and valid; Last-Event-ID is the
  // reconnect fallback (browsers send it automatically). Invalid values are
  // ignored and fall back to the next source so a bad cursor cannot wedge a
  // stream. With neither cursor present, start from the newest row.
  const queryCursor = parseLogCursor(c.req.query("after"));
  const headerCursor = parseLogCursor(c.req.header("last-event-id"));
  const initialLastId = queryCursor ?? headerCursor ?? maxLogId();

  // Register synchronously so a shutdown that races the stream callback still
  // closes this connection and the shared poller accounts for its cursor.
  const handle: LogStreamHandle = {
    closed: false,
    ready: false,
    lastId: initialLastId,
    send: null,
    abort: null,
    onClose: null,
  };
  logStreamHandles.add(handle);
  ensureLogPoller();

  c.header("cache-control", "no-store");
  const response = streamSSE(c, async (stream) => {
    handle.abort = () => stream.abort();
    if (handle.closed) {
      logStreamHandles.delete(handle);
      stopLogPollerIfIdle();
      try {
        stream.abort();
      } catch {
        /* ignore */
      }
      return;
    }
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const stop = () => {
      handle.closed = true;
      resolveClosed();
    };
    handle.onClose = stop;
    stream.onAbort(stop);
    handle.send = async (rows) => {
      for (const row of rows) {
        if (handle.closed) break;
        await stream.writeSSE({
          event: "log",
          id: String(row.id),
          data: JSON.stringify(row),
        });
        // Advance only after a successful write so a poller retry cannot
        // duplicate a partially-delivered batch.
        if (row.id > handle.lastId) handle.lastId = row.id;
      }
    };

    try {
      // Replay rows the reconnect missed before switching to live polling.
      // `ready` stays false so the shared poller cannot race this backfill.
      if (handle.lastId > 0) {
        const missed = logsAfter(handle.lastId, LOG_STREAM_BATCH);
        if (missed.length) await handle.send(missed);
      }
      // `retry` tells EventSource how quickly to reconnect after a drop.
      await stream.writeSSE({
        event: "ready",
        retry: 3000,
        data: JSON.stringify({ lastId: handle.lastId }),
      });
      handle.ready = true;
      ensureLogPoller();
      await closed;
    } finally {
      handle.closed = true;
      handle.ready = false;
      handle.send = null;
      logStreamHandles.delete(handle);
      stopLogPollerIfIdle();
    }
  });
  // streamSSE sets Cache-Control: no-cache; enforce no-store for log data.
  response.headers.set("cache-control", "no-store");
  return response;
});

admin.get("/logs/:id", (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) {
    return c.json({ error: { message: "invalid id" } }, 400);
  }
  const log = getLog(id);
  if (!log) return c.json({ error: { message: "log not found" } }, 404);
  return c.json({ log });
});

admin.get("/logs", (c) => {
  return c.json({ logs: queryLogs(parseLogQuery(c)), lastId: maxLogId() });
});

admin.delete("/logs", (c) => {
  clearLogs();
  return c.json({ ok: true });
});

admin.get("/stats", (c) => {
  const includeTest = c.req.query("include_test") === "1";
  return c.json({
    stats: getStats({ includeTest }),
    timestamp: new Date().toISOString(),
  });
});

admin.get("/stats/timeseries", (c) => {
  const raw = Number(c.req.query("hours") ?? 24);
  const hours = Number.isFinite(raw) ? raw : 24;
  return c.json({ hours, points: getTimeseries(hours) });
});

/* -------------------------------------------------------------------------- */
/* Settings                                                                   */
/* -------------------------------------------------------------------------- */

admin.post("/cache/clear", (c) => {
  cacheClear();
  return c.json({ ok: true });
});

admin.post("/oauth/revoke-all", (c) => {
  const revoked = revokeAllDeviceTokens();
  return c.json({ ok: true, revoked });
});

function webSearchAdminView(c: Context) {
  const info = webSearchPublicInfo();
  const token = info.mcpEnabled ? getWebSearchMcpToken() : null;
  const mcpServerUrl = webSearchMcpUrl(publicOrigin(c), token);
  const server = getEnterprisePolicy().mcp.servers.find(
    isManagedWebSearchEntry,
  );
  const headers = server?.headers;
  const headerAuth = !!(
    headers &&
    Object.keys(headers).some((name) => /^(authorization|x-api-key)$/i.test(name))
  );
  return {
    ...info,
    mcpServerName: WEB_SEARCH_MCP_SERVER_NAME,
    enterpriseConnectorName: WEB_SEARCH_CONNECTOR_NAME,
    mcpServerUrl,
    mcpTokenConfigured: !!token,
    mcpAuthConfigured: !!token || headerAuth,
    mcpUrlHttps: mcpServerUrl.startsWith("https://"),
    mcpBootstrapConfigured: !!getDesktopBootstrapConfig().updatedAt,
  };
}

admin.get("/settings", (c) => {
  return c.json({
    fallback_chain: getFallbackChain(),
    hidden_count: getHiddenModels().size,
    model_cache_ttl_ms: config.modelCacheTtlMs,
    model_prices: getPriceOverrides(),
    response_cache: cacheStats(),
    request_class_models: getRequestClassModels(),
    claude_exposure: getClaudeExposure(),
    claude_alias_tier: getAliasTier(),
    oidc: oidcPublicInfo(),
    oidc_policies: getOidcPolicies(),
    web_search: webSearchAdminView(c),
    chat_sync_enabled: getChatSyncEnabled(),
    generated_master_key: config.generatedMasterKey,
  });
});

admin.post("/settings", async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    fallback_chain?: unknown;
    model_prices?: unknown;
    request_class_models?: unknown;
    claude_exposure?: unknown;
    claude_alias_tier?: unknown;
    oidc_config?: unknown;
    oidc_policies?: unknown;
    web_search_config?: unknown;
    chat_sync_enabled?: unknown;
  } | null;
  if (!body) return c.json({ error: { message: "invalid body" } }, 400);
  if (Array.isArray(body.fallback_chain)) {
    setFallbackChain(
      body.fallback_chain.filter((s): s is string => typeof s === "string"),
    );
  }
  if (body.model_prices && typeof body.model_prices === "object") {
    setPriceOverrides(body.model_prices as Record<string, unknown>);
  }
  if (
    body.request_class_models &&
    typeof body.request_class_models === "object"
  ) {
    setRequestClassModels(body.request_class_models as Record<string, unknown>);
  }
  if (typeof body.claude_exposure === "string") {
    setClaudeExposure(body.claude_exposure);
  }
  if (typeof body.claude_alias_tier === "string") {
    setAliasTier(body.claude_alias_tier);
  }
  if (typeof body.chat_sync_enabled === "boolean") {
    setChatSyncEnabled(body.chat_sync_enabled);
  }
  try {
    if (body.oidc_config !== undefined) {
      saveOidcConfig(body.oidc_config);
    }
    if (body.oidc_policies !== undefined) {
      setOidcPolicies(body.oidc_policies);
    }
    if (body.web_search_config !== undefined) {
      const saved = saveWebSearchConfig(body.web_search_config);
      const raw = body.web_search_config as Record<string, unknown> | null;
      if (
        raw &&
        typeof raw === "object" &&
        !Array.isArray(raw) &&
        typeof raw.mcpEnabled === "boolean"
      ) {
        const token = saved.mcpEnabled ? ensureWebSearchMcpToken() : null;
        syncWebSearchEnterpriseConnector(
          saved.mcpEnabled,
          publicOrigin(c),
          token,
        );
      }
    }
  } catch (error) {
    return c.json(
      {
        error: {
          message: error instanceof Error ? error.message : "invalid settings",
        },
      },
      400,
    );
  }
  return c.json({
    ok: true,
    fallback_chain: getFallbackChain(),
    model_prices: getPriceOverrides(),
    request_class_models: getRequestClassModels(),
    claude_exposure: getClaudeExposure(),
    claude_alias_tier: getAliasTier(),
    oidc: oidcPublicInfo(),
    oidc_policies: getOidcPolicies(),
    web_search: webSearchAdminView(c),
    chat_sync_enabled: getChatSyncEnabled(),
  });
});

admin.get("/providers/:id", (c) => {
  const provider = getProvider(c.req.param("id"));
  if (!provider) return c.json({ error: { message: "provider not found" } }, 404);
  return c.json({ provider: publicProvider(provider) });
});
