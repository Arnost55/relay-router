import { config } from "./config";
import { pickProviderKey } from "./provider-keys";
import { decryptSecret } from "./secrets";
import { getState } from "./state";
import { listProviders } from "./store";
import type { Catalog, CatalogError, CatalogModel, Provider } from "./types";

const NON_CHAT_PATTERN =
  /(embed|embedding|whisper|tts|dall-?e|moderation|rerank|audio|transcribe|speech|image-1|stable-diffusion|sdxl|clip)/i;

const SHARED_CATALOG_KEY = "relay:catalog";

let cache: Catalog | null = null;
let inflight: Promise<Catalog> | null = null;
let generation = 0;

export function invalidateCatalog(): void {
  generation += 1;
  cache = null;
  inflight = null;
  void getState().del(SHARED_CATALOG_KEY).catch(() => {});
}

function normalizeBase(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * Provider URLs must be absolute http(s) URLs with a host. Rejects file://,
 * javascript:, credential-bearing URLs, and anything fetch could interpret
 * unexpectedly before any credential header is attached.
 */
function isLinkLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "0.0.0.0" ||
    host === "::" ||
    host === "metadata.google.internal" ||
    /^169\.254\./.test(host) ||
    /^fe80:/.test(host) ||
    host === "fd00:ec2::254"
  );
}

export function validateProviderUrl(raw: string, label = "provider URL"): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} must be a valid http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use http or https`);
  }
  if (!parsed.hostname) {
    throw new Error(`${label} must include a hostname`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not include credentials`);
  }
  if (isLinkLocalHost(parsed.hostname)) {
    throw new Error(`${label} must not target link-local or metadata addresses`);
  }
  return parsed;
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

function authHeaders(provider: Provider): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  const pooled = pickProviderKey(provider.id);
  const key = pooled?.apiKey ?? (provider.api_key ? decryptSecret(provider.api_key) : "");
  if (key) {
    headers.authorization = `Bearer ${key}`;
    if (provider.type === "commandcode" || provider.type === "anthropic") {
      headers["x-api-key"] = key;
    }
  }
  return headers;
}

/** Strip an `org/` (or any single leading path segment) prefix to make a flat slug. */
export function makeSlug(upstreamId: string): string {
  const id = upstreamId.trim();
  const slash = id.indexOf("/");
  return slash === -1 ? id : id.slice(slash + 1);
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function toIso(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Accept seconds or milliseconds.
    const ms = value > 1e12 ? value : value * 1000;
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  if (typeof value === "string") {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  // Stable fallback so repeated calls don't churn created_at values.
  return "2024-01-01T00:00:00.000Z";
}

interface RawModel {
  id: string;
  displayName: string;
  createdAt: string;
  description?: string;
  maxInputTokens?: number;
}

function contextLength(obj: Record<string, unknown>): number | undefined {
  const candidates = [
    obj.max_input_tokens,
    obj.context_length,
    obj.context,
    obj.max_context_length,
    (obj.top_provider as Record<string, unknown> | undefined)?.context_length,
  ];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return undefined;
}

function familyTier(id: string): string | undefined {
  const match = /(haiku|sonnet|opus)/i.exec(id);
  return match ? match[1]!.toLowerCase() : undefined;
}

function extractModels(payload: unknown): RawModel[] {
  let rows: unknown[] = [];
  if (Array.isArray(payload)) rows = payload;
  else if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) rows = obj.data;
    else if (Array.isArray(obj.models)) rows = obj.models;
  }

  const out: RawModel[] = [];
  for (const row of rows) {
    if (typeof row === "string") {
      out.push({ id: row, displayName: row, createdAt: toIso(undefined) });
      continue;
    }
    if (!row || typeof row !== "object") continue;
    const obj = row as Record<string, unknown>;
    const id =
      (typeof obj.id === "string" && obj.id) ||
      (typeof obj.name === "string" && obj.name) ||
      (typeof obj.model === "string" && obj.model) ||
      "";
    if (!id) continue;
    const display =
      (typeof obj.display_name === "string" && obj.display_name) ||
      (typeof obj.name === "string" && obj.name) ||
      (typeof obj.title === "string" && obj.title) ||
      id;
    out.push({
      id,
      displayName: display,
      createdAt: toIso(obj.created_at ?? obj.created),
      description:
        typeof obj.description === "string" ? obj.description : undefined,
      maxInputTokens: contextLength(obj),
    });
  }
  return out;
}

async function fetchJson(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 6000,
): Promise<unknown> {
  const parsed = validateProviderUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(parsed.toString(), {
      headers,
      signal: controller.signal,
      // Never follow redirects on credentialed discovery requests: a 3xx
      // could exfiltrate the Authorization header to another host.
      redirect: "manual",
    });
    if (isRedirectStatus(res.status)) {
      throw new Error(`HTTP ${res.status} redirect from ${url} is not allowed`);
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function discoverProvider(provider: Provider): Promise<RawModel[]> {
  const base = normalizeBase(provider.base_url);
  if (!base) throw new Error("no base_url configured");
  validateProviderUrl(base, "provider base_url");
  const headers = authHeaders(provider);

  try {
    const payload = await fetchJson(`${base}/models`, headers);
    return extractModels(payload);
  } catch (err) {
    // Ollama also exposes a native tag listing.
    if (provider.type === "ollama") {
      const nativeBase = base.replace(/\/v1$/, "");
      const payload = await fetchJson(`${nativeBase}/api/tags`, headers);
      return extractModels(payload);
    }
    throw err;
  }
}

export interface ProbeResult {
  ok: boolean;
  modelCount: number;
  error?: string;
  latencyMs: number;
}

function authProbeDetail(raw: string): string {
  try {
    const parsed = JSON.parse(raw);
    const message = parsed?.error?.message || parsed?.message;
    if (typeof message === "string") return message.slice(0, 160);
  } catch {
    /* ignore */
  }
  return raw.slice(0, 160).replace(/\s+/g, " ");
}

/**
 * Many providers serve `/models` publicly, so a successful model list does not
 * prove the key works. Send a deliberately invalid model to an authenticated
 * endpoint and treat 401/403 as a credential failure (400/404 means the key was
 * accepted and only the fake model was rejected).
 */
async function probeAuth(provider: Provider): Promise<{ ok: boolean; error?: string }> {
  if (provider.type === "ollama") return { ok: true };

  const headers: Record<string, string> = {
    ...authHeaders(provider),
    "content-type": "application/json",
  };
  if (!headers.authorization && !headers["x-api-key"]) return { ok: true };

  const anthropic =
    provider.type === "anthropic" || provider.type === "commandcode";
  const url = anthropic
    ? `${normalizeBase(provider.base_url)}/messages`
    : `${normalizeBase(provider.base_url)}/chat/completions`;
  if (anthropic && !headers["anthropic-version"]) {
    headers["anthropic-version"] = "2023-06-01";
  }

  let parsedUrl: URL;
  try {
    parsedUrl = validateProviderUrl(url);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(parsedUrl.toString(), {
      method: "POST",
      headers,
      signal: controller.signal,
      redirect: "manual",
      body: JSON.stringify({
        model: "__router_auth_probe__",
        max_tokens: 1,
        messages: [{ role: "user", content: "ping" }],
      }),
    });
    if (isRedirectStatus(res.status)) {
      return {
        ok: false,
        error: `HTTP ${res.status} redirect from ${url} is not allowed`,
      };
    }
    if (res.status === 401 || res.status === 403) {
      let detail = "";
      try {
        detail = authProbeDetail(await res.text());
      } catch {
        /* ignore */
      }
      const label =
        res.status === 401 ? "API key rejected" : "provider rejected the request";
      return {
        ok: false,
        error: `${label} (HTTP ${res.status})${detail ? `: ${detail}` : ""}`,
      };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: `auth probe failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Probe a provider's `/models` endpoint and validate its credential. */
export async function probeProvider(provider: Provider): Promise<ProbeResult> {
  const started = Date.now();
  try {
    const raw = await discoverProvider(provider);
    const auth = await probeAuth(provider);
    if (!auth.ok) {
      return {
        ok: false,
        modelCount: raw.length,
        error: auth.error,
        latencyMs: Date.now() - started,
      };
    }
    return { ok: true, modelCount: raw.length, latencyMs: Date.now() - started };
  } catch (err) {
    return {
      ok: false,
      modelCount: 0,
      error: err instanceof Error ? err.message : String(err),
      latencyMs: Date.now() - started,
    };
  }
}

const TYPE_PRIORITY: Record<Provider["type"], number> = {
  commandcode: 0,
  anthropic: 1,
  openai: 2,
  ollama: 3,
};

async function buildCatalog(): Promise<Catalog> {
  const providers = listProviders()
    .filter((p) => p.enabled)
    .sort((a, b) => {
      const priority = (a.priority ?? 100) - (b.priority ?? 100);
      if (priority !== 0) return priority;
      const pa = TYPE_PRIORITY[a.type] ?? 9;
      const pb = TYPE_PRIORITY[b.type] ?? 9;
      return pa - pb || a.name.localeCompare(b.name);
    });

  const errors: CatalogError[] = [];
  const models: CatalogModel[] = [];
  const bySlug = new Map<string, CatalogModel>();
  const byUpstreamId = new Map<string, CatalogModel>();
  const usedSlugs = new Set<string>();

  const results = await Promise.all(
    providers.map(async (provider) => {
      try {
        return { provider, raw: await discoverProvider(provider) };
      } catch (err) {
        errors.push({
          providerId: provider.id,
          providerName: provider.name,
          error: err instanceof Error ? err.message : String(err),
        });
        return { provider, raw: [] as RawModel[] };
      }
    }),
  );

  for (const { provider, raw } of results) {
    for (const item of raw) {
      if (NON_CHAT_PATTERN.test(item.id)) continue;

      let slug = makeSlug(item.id);
      if (!slug) continue;

      // Handle collisions across providers without losing either model.
      if (usedSlugs.has(slug)) {
        const existing = bySlug.get(slug);
        if (existing && existing.upstreamId === item.id) continue;
        slug = `${slug}-${slugify(provider.name) || provider.id.slice(0, 6)}`;
      }
      let unique = slug;
      let suffix = 2;
      while (usedSlugs.has(unique)) unique = `${slug}-${suffix++}`;

      const model: CatalogModel = {
        slug: unique,
        upstreamId: item.id,
        providerId: provider.id,
        providerName: provider.name,
        displayName: item.displayName || item.id,
        createdAt: item.createdAt,
        description: item.description,
        maxInputTokens: item.maxInputTokens,
        supports1m:
          item.maxInputTokens !== undefined ? item.maxInputTokens >= 1_000_000 : undefined,
        familyTier: familyTier(item.id),
      };
      usedSlugs.add(unique);
      bySlug.set(unique, model);
      if (!byUpstreamId.has(item.id)) byUpstreamId.set(item.id, model);
      models.push(model);
    }
  }

  models.sort((a, b) => a.slug.localeCompare(b.slug));

  return { at: Date.now(), models, bySlug, byUpstreamId, errors };
}

/** Wire shape for the shared cache: `Catalog` minus the derived Maps. */
export interface CatalogCache {
  at: number;
  models: CatalogModel[];
  errors: CatalogError[];
}

export function serializeCatalog(catalog: Catalog): CatalogCache {
  return { at: catalog.at, models: catalog.models, errors: catalog.errors };
}

export function hydrateCatalog(shape: CatalogCache): Catalog {
  const models = Array.isArray(shape.models)
    ? shape.models.filter((m): m is CatalogModel => !!m && typeof m.slug === "string")
    : [];
  const bySlug = new Map<string, CatalogModel>();
  const byUpstreamId = new Map<string, CatalogModel>();
  for (const model of models) {
    bySlug.set(model.slug, model);
    if (!byUpstreamId.has(model.upstreamId)) byUpstreamId.set(model.upstreamId, model);
  }
  return {
    at: Number.isFinite(shape.at) ? shape.at : Date.now(),
    models,
    bySlug,
    byUpstreamId,
    errors: Array.isArray(shape.errors) ? shape.errors : [],
  };
}

async function readSharedCatalog(): Promise<Catalog | null> {
  try {
    const shape = await getState().getJson<CatalogCache>(SHARED_CATALOG_KEY);
    if (!shape || typeof shape !== "object" || !Array.isArray(shape.models)) {
      return null;
    }
    if (!Number.isFinite(shape.at) || Date.now() - shape.at >= config.modelCacheTtlMs) {
      return null;
    }
    return hydrateCatalog(shape);
  } catch {
    return null;
  }
}

async function writeSharedCatalog(catalog: Catalog): Promise<void> {
  try {
    await getState().setJson(
      SHARED_CATALOG_KEY,
      serializeCatalog(catalog),
      config.modelCacheTtlMs,
    );
  } catch {
    /* shared cache is best-effort */
  }
}

interface CatalogSource {
  catalog: Catalog;
  shared: boolean;
}

async function refreshCatalog(force: boolean, gen: number): Promise<Catalog> {
  let source: CatalogSource | null = null;
  if (!force) {
    const shared = await readSharedCatalog();
    if (shared) source = { catalog: shared, shared: true };
  }
  if (!source) {
    source = { catalog: await buildCatalog(), shared: false };
  }
  const next = source.catalog;
  if (gen !== generation) return next;
  const degraded = next.errors.length > 0 && next.models.length === 0;
  const previous = cache;
  if (degraded && previous && previous.models.length > 0) {
    // Keep serving the last known-good models while the provider recovers;
    // never publish a zero-model catalog to other instances.
    cache = { ...previous, at: Date.now(), errors: next.errors };
    return cache;
  }
  cache = next;
  if (!source.shared) await writeSharedCatalog(next);
  return next;
}

export async function getCatalog(force = false): Promise<Catalog> {
  if (!force && cache && Date.now() - cache.at < config.modelCacheTtlMs) {
    return cache;
  }
  if (inflight) {
    if (force || !cache) return inflight;
    return cache;
  }

  const gen = generation;
  const request = refreshCatalog(force, gen)
    .catch((err) => {
      if (gen === generation && cache) return cache;
      throw err;
    })
    .finally(() => {
      if (inflight === request) inflight = null;
    });
  inflight = request;

  if (!force && cache) {
    // Stale-while-revalidate: serve the last good catalog while the refresh
    // runs in the background so a slow provider cannot stall inference.
    void inflight;
    return cache;
  }
  return inflight;
}

