import { getCatalog } from "./catalog";
import { config } from "./config";
import { canAttempt, onFailure, onSuccess } from "./breaker";
import { release, tryAcquire } from "./concurrency";
import {
  getFallbackChain,
  getHiddenModels,
  getProvider,
  insertLog,
  listProviders,
} from "./store";
import { checkBudget, matchesAnyModel, type ResolvedAuth } from "./keys";
import { cacheEnabled, cacheGet, cacheKey, cacheSet } from "./cache";
import { computeCost } from "./pricing";
import { routedModelForClass } from "./routing";
import { recordRequest } from "./metrics";
import { decryptSecret } from "./secrets";
import {
  aliasFor,
  buildPublicIdMap,
  findModelByPublicId,
  getClaudeExposure,
} from "./model-exposure";
import { markProviderKeyCooldown, pickProviderKey } from "./provider-keys";
import type { CatalogModel, Provider } from "./types";
import { anthropicToOpenAI, openAIToAnthropic } from "./translate";
import {
  passthroughAnthropicStream,
  transformOpenAIStream,
  type StreamOutcome,
  type Usage,
} from "./stream";
import { estimateTokens } from "./tokens";

type Dict = Record<string, any>;

interface Attempt {
  slug: string;
  upstreamId: string;
  provider: Provider;
}

type StreamResult = {
  kind: "stream";
  status: number;
  stream: ReadableStream<Uint8Array>;
  abort?: AbortHandle;
};
type JsonResult = { kind: "json"; status: number; payload: unknown };
type AttemptResult = StreamResult | JsonResult;

class UpstreamError extends Error {
  status: number;
  retryable: boolean;
  rawBody?: string;
  contentType?: string;
  constructor(
    message: string,
    status: number,
    retryable: boolean,
    rawBody?: string,
    contentType?: string,
  ) {
    super(message);
    this.name = "UpstreamError";
    this.status = status;
    this.retryable = retryable;
    this.rawBody = rawBody;
    this.contentType = contentType;
  }
}

function jsonHeaders(): Record<string, string> {
  return { "content-type": "application/json" };
}

function sseHeaders(): Record<string, string> {
  return {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  };
}

function errorTypeForStatus(status: number): string {
  switch (status) {
    case 400:
    case 422:
      return "invalid_request_error";
    case 401:
    case 403:
      return "authentication_error";
    case 404:
      return "not_found_error";
    case 413:
      return "request_too_large";
    case 429:
      return "rate_limit_error";
    case 529:
      return "overloaded_error";
    default:
      return status >= 500 ? "api_error" : "invalid_request_error";
  }
}

function errorPayload(message: string, type: string, requestId?: string): Dict {
  const payload: Dict = { type: "error", error: { type, message } };
  if (requestId) payload.request_id = requestId;
  return payload;
}

function errorResponse(
  status: number,
  message: string,
  type?: string,
  requestId?: string,
): Response {
  return Response.json(
    errorPayload(message, type ?? errorTypeForStatus(status), requestId),
    { status, headers: jsonHeaders() },
  );
}

/** Full-jitter exponential backoff between retries of the same attempt. */
function backoffDelayMs(tryIndex: number): number {
  const ceiling = Math.min(2000, Math.max(0, config.retryBaseMs) * 2 ** tryIndex);
  return Math.random() * ceiling;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface AbortHandle {
  signal: AbortSignal;
  readonly timedOut: boolean;
  readonly clientAborted: boolean;
  clear(): void;
}

/** Combine the client's AbortSignal with a per-attempt upstream timeout. */
function createAbort(
  clientSignal: AbortSignal | undefined,
  timeoutMs: number,
): AbortHandle {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }
  const onAbort = () => controller.abort();
  if (clientSignal) {
    if (clientSignal.aborted) controller.abort();
    else clientSignal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    get timedOut() {
      return timedOut;
    },
    get clientAborted() {
      return !!clientSignal?.aborted;
    },
    clear() {
      if (timer) clearTimeout(timer);
      clientSignal?.removeEventListener("abort", onAbort);
    },
  };
}

function authHeaders(provider: Provider): {
  headers: Record<string, string>;
  keyId: string | null;
} {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  const pooled = pickProviderKey(provider.id);
  const key = pooled?.apiKey ?? (provider.api_key ? decryptSecret(provider.api_key) : "");
  if (key) {
    headers.authorization = `Bearer ${key}`;
    if (provider.type === "commandcode" || provider.type === "anthropic") {
      headers["x-api-key"] = key;
    }
  }
  return { headers, keyId: pooled?.id ?? null };
}

function anthropicHeaders(
  auth: { headers: Record<string, string>; keyId: string | null },
  forward?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    ...auth.headers,
    ...(forward ?? {}),
  };
  if (!headers["anthropic-version"]) {
    headers["anthropic-version"] = "2023-06-01";
  }
  return headers;
}

/** Only credential rejection / rate limiting is attributed to the key itself. */
function cooldownKeyForStatus(status: number, keyId: string | null): void {
  if (!keyId) return;
  if (status === 401 || status === 403 || status === 429) {
    markProviderKeyCooldown(keyId, 60_000);
  }
}

function modeFor(provider: Provider, upstreamId: string): "anthropic" | "openai" {
  if (provider.type === "anthropic") return "anthropic";
  if (provider.type === "commandcode") {
    return upstreamId.toLowerCase().includes("claude") ? "anthropic" : "openai";
  }
  return "openai";
}

function extractUpstreamMessage(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw);
    const message =
      parsed?.error?.message || parsed?.message || parsed?.error?.type || null;
    return typeof message === "string" ? message : null;
  } catch {
    return raw.slice(0, 300) || null;
  }
}

async function readLimitedBody(res: Response, limit = 8192): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  let bytes = 0;
  try {
    while (bytes < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = limit - bytes;
      const slice =
        value.length > remaining ? value.subarray(0, remaining) : value;
      out += decoder.decode(slice, { stream: true });
      bytes += slice.length;
      if (value.length > remaining) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        break;
      }
    }
    out += decoder.decode();
  } catch {
    /* ignore */
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
  return out;
}

async function throwUpstreamError(
  res: Response,
  keyId: string | null = null,
): Promise<never> {
  const rawBody = await readLimitedBody(res, 8192);
  const contentType = res.headers.get("content-type") || undefined;
  const message =
    (rawBody ? extractUpstreamMessage(rawBody) : null) ||
    `upstream returned HTTP ${res.status}`;
  const retryable = res.status === 429 || res.status >= 500;
  cooldownKeyForStatus(res.status, keyId);
  throw new UpstreamError(message, res.status, retryable, rawBody, contentType);
}

function authAttribution(clientKey?: ResolvedAuth | null) {
  const oidc = clientKey?.oidc;
  if (!oidc) {
    return {
      principalSub: null,
      principalEmail: null,
      principalGroups: null,
      policyName: null,
    };
  }
  return {
    principalSub: oidc.sub,
    principalEmail: oidc.email ?? null,
    principalGroups: JSON.stringify(oidc.groups),
    policyName: clientKey?.oidcPolicy ?? null,
  };
}

function toAttempt(model: CatalogModel): Attempt | null {
  const provider = getProvider(model.providerId);
  if (!provider) return null;
  return { slug: model.slug, upstreamId: model.upstreamId, provider };
}

interface ResolveOptions {
  hidden?: Set<string>;
  allowedModels?: string[];
  deniedModels?: string[];
  publicIds?: Map<string, string>;
}

function isModelAllowed(model: CatalogModel, options: ResolveOptions): boolean {
  if (options.hidden?.has(model.slug)) return false;
  const allowed = options.allowedModels ?? [];
  const publicId = options.publicIds?.get(model.slug) ?? aliasFor(model.slug);
  if (
    allowed.length &&
    !matchesAnyModel(model.slug, allowed) &&
    !matchesAnyModel(model.upstreamId, allowed) &&
    !matchesAnyModel(publicId, allowed)
  ) {
    return false;
  }
  const denied = options.deniedModels ?? [];
  if (
    denied.length &&
    (matchesAnyModel(model.slug, denied) ||
      matchesAnyModel(model.upstreamId, denied) ||
      matchesAnyModel(publicId, denied))
  ) {
    return false;
  }
  return true;
}

/** Build the ordered attempt list: requested model first, then the fallback chain. */
async function resolveAttempts(
  requestedSlug: string,
  options: ResolveOptions = {},
): Promise<Attempt[]> {
  const catalog = await getCatalog();
  const mode = getClaudeExposure();
  const publicIds = buildPublicIdMap(catalog.models, mode);
  const resolveOptions: ResolveOptions = { ...options, publicIds };
  const attempts: Attempt[] = [];
  const seen = new Set<string>();

  const pushModel = (model: CatalogModel | undefined) => {
    if (!model) return;
    if (!isModelAllowed(model, resolveOptions)) return;
    if (seen.has(model.providerId + "::" + model.upstreamId)) return;
    const attempt = toAttempt(model);
    if (!attempt) return;
    seen.add(model.providerId + "::" + model.upstreamId);
    attempts.push(attempt);
  };

  // 1. Exact slug, full upstream id, or Claude-compatible alias.
  let primary = catalog.bySlug.get(requestedSlug);
  if (!primary) primary = catalog.byUpstreamId.get(requestedSlug);
  if (!primary && mode !== "off") {
    primary = findModelByPublicId(
      catalog.models,
      requestedSlug,
      mode,
      publicIds,
    );
  }

  // 3. Unknown model — pass it straight to the primary provider so fresh models
  //    work before discovery catches up, subject to visibility/allow-list rules.
  const unknownAllowed =
    !options.hidden?.has(requestedSlug) &&
    matchesAnyModel(requestedSlug, options.allowedModels ?? []) &&
    !(
      options.deniedModels?.length &&
      matchesAnyModel(requestedSlug, options.deniedModels)
    );
  if (!primary) {
    const fallbackProvider = unknownAllowed
      ? (getProviderByPreferredType("commandcode") ??
        getProviderByPreferredType("openai") ??
        getProviderByPreferredType("anthropic"))
      : null;
    if (fallbackProvider) {
      attempts.push({
        slug: requestedSlug,
        upstreamId: requestedSlug,
        provider: fallbackProvider,
      });
      seen.add(fallbackProvider.id + "::" + requestedSlug);
    }
  } else {
    pushModel(primary);
  }

  // 4. Append configured fallback chain.
  for (const slug of getFallbackChain()) {
    if (slug === requestedSlug) continue;
    let model = catalog.bySlug.get(slug) ?? catalog.byUpstreamId.get(slug);
    if (!model && mode !== "off") {
      model = findModelByPublicId(catalog.models, slug, mode, publicIds);
    }
    if (model) pushModel(model);
  }

  return attempts;
}

function getProviderByPreferredType(type: Provider["type"]): Provider | null {
  return listProviders().find((p) => p.type === type && p.enabled) ?? null;
}

async function callAnthropic(
  attempt: Attempt,
  body: Dict,
  usage: Usage,
  forward?: Record<string, string>,
  signal?: AbortSignal,
  outcome?: StreamOutcome,
): Promise<AttemptResult> {
  const base = attempt.provider.base_url.replace(/\/+$/, "");
  const url = `${base}/messages`;
  const auth = authHeaders(attempt.provider);
  const headers = anthropicHeaders(auth, forward);
  const payload = { ...body, model: attempt.upstreamId };

  const abort = createAbort(signal, config.upstreamTimeoutMs);
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: abort.signal,
    });
  } catch (err) {
    abort.clear();
    if (abort.clientAborted) {
      throw new UpstreamError("client disconnected", 499, false);
    }
    if (abort.timedOut) {
      throw new UpstreamError(
        `upstream timed out after ${config.upstreamTimeoutMs}ms`,
        504,
        true,
      );
    }
    throw new UpstreamError(
      `failed to reach ${attempt.provider.name}: ${err instanceof Error ? err.message : String(err)}`,
      502,
      true,
    );
  }
  if (!res.ok) {
    abort.clear();
    await throwUpstreamError(res, auth.keyId);
  }

  if (body.stream) {
    if (!res.body) {
      abort.clear();
      throw new UpstreamError("upstream returned no stream body", 502, true);
    }
    return {
      kind: "stream",
      status: 200,
      stream: passthroughAnthropicStream(res.body, usage, outcome),
      abort,
    };
  }

  try {
    const json = (await res.json()) as Dict;
    usage.input = json?.usage?.input_tokens ?? 0;
    usage.output = json?.usage?.output_tokens ?? 0;
    usage.cacheRead = json?.usage?.cache_read_input_tokens ?? usage.cacheRead;
    usage.cacheCreation =
      json?.usage?.cache_creation_input_tokens ?? usage.cacheCreation;
    if (json && typeof json === "object") json.model = body.model;
    return { kind: "json", status: 200, payload: json };
  } finally {
    abort.clear();
  }
}

async function callOpenAI(
  attempt: Attempt,
  body: Dict,
  usage: Usage,
  signal?: AbortSignal,
  outcome?: StreamOutcome,
): Promise<AttemptResult> {
  const base = attempt.provider.base_url.replace(/\/+$/, "");
  const url = `${base}/chat/completions`;
  const auth = authHeaders(attempt.provider);
  const headers = auth.headers;
  const payload = anthropicToOpenAI(body);
  payload.model = attempt.upstreamId;

  const abort = createAbort(signal, config.upstreamTimeoutMs);
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: abort.signal,
    });
  } catch (err) {
    abort.clear();
    if (abort.clientAborted) {
      throw new UpstreamError("client disconnected", 499, false);
    }
    if (abort.timedOut) {
      throw new UpstreamError(
        `upstream timed out after ${config.upstreamTimeoutMs}ms`,
        504,
        true,
      );
    }
    throw new UpstreamError(
      `failed to reach ${attempt.provider.name}: ${err instanceof Error ? err.message : String(err)}`,
      502,
      true,
    );
  }
  if (!res.ok) {
    abort.clear();
    await throwUpstreamError(res, auth.keyId);
  }

  if (body.stream) {
    if (!res.body) {
      abort.clear();
      throw new UpstreamError("upstream returned no stream body", 502, true);
    }
    return {
      kind: "stream",
      status: 200,
      stream: transformOpenAIStream(res.body, body.model, usage, outcome),
      abort,
    };
  }

  try {
    const json = (await res.json()) as Dict;
    usage.input = json?.usage?.prompt_tokens ?? usage.input;
    usage.output = json?.usage?.completion_tokens ?? 0;
    return { kind: "json", status: 200, payload: openAIToAnthropic(json, body.model) };
  } finally {
    abort.clear();
  }
}

/** Wrap a stream so we can persist a log entry when it actually finishes. */
function wrapWithLogging(
  stream: ReadableStream<Uint8Array>,
  outcome: StreamOutcome,
  finalize: (ok: boolean) => void,
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) controller.enqueue(value);
        }
      } catch {
        outcome.errored = true;
      } finally {
        try {
          controller.close();
        } catch {
          /* ignore */
        }
        finalize(!outcome.errored);
      }
    },
    cancel(reason) {
      finalize(false);
      return reader.cancel(reason);
    },
  });
}

function logEntry(
  attempt: Attempt,
  body: Dict,
  meta: ExecuteMeta,
  status: number,
  ok: boolean,
  latencyMs: number,
  usage: Usage,
  error: string | null,
  index: number,
  errorBody: string | null = null,
  cached = false,
  costModel?: string,
): void {
  try {
    const costUsd = computeCost(
      typeof costModel === "string"
        ? costModel
        : typeof body.model === "string"
          ? body.model
          : "",
      usage.input,
      usage.output,
    );
    insertLog({
      method: "POST",
      path: meta.path,
      model: typeof body.model === "string" ? body.model : "",
      upstreamModel: attempt.upstreamId,
      provider: attempt.provider.name,
      status,
      ok,
      latencyMs,
      stream: body.stream === true,
      inputTokens: usage.input,
      outputTokens: usage.output,
      error,
      attempt: index,
      keyId: meta.clientKey?.id ?? null,
      keyName: meta.clientKey?.name ?? null,
      errorBody,
      costUsd,
      cached,
      requestId: meta.requestId ?? null,
      ...authAttribution(meta.clientKey),
    });
    recordRequest({
      model: typeof body.model === "string" ? body.model : "",
      provider: attempt.provider.name,
      status,
      ok,
      input: usage.input,
      output: usage.output,
      cost: costUsd,
      fallback: index > 0,
    });
  } catch (err) {
    console.error("[router] failed to write log", err);
  }
}

export interface ExecuteMeta {
  path: string;
  /** Allowlisted `anthropic-*` request headers to forward to native upstreams. */
  headers?: Record<string, string>;
  /** Client disconnect signal, propagated to upstream fetches. */
  signal?: AbortSignal;
  /** Credential identity for allow-listing and log attribution. */
  clientKey?: ResolvedAuth | null;
  /** Admin/internal callers may target hidden models. */
  allowHidden?: boolean;
  /** Optional request class header (e.g. auxiliary/compaction) for cheap routing. */
  requestClass?: string;
  /** Correlation id propagated to logs and error payloads. */
  requestId?: string;
}

interface SlotState {
  released: boolean;
  streaming: boolean;
}

/**
 * The single entry point used by `/v1/messages` and the dashboard model tester.
 * Returns a fully formed `Response` (JSON or SSE).
 */
export async function executeMessages(
  body: Dict,
  meta: ExecuteMeta,
): Promise<Response> {
  if (!tryAcquire()) {
    return errorResponse(
      429,
      "too many concurrent requests",
      "rate_limit_error",
      meta.requestId,
    );
  }
  const slot: SlotState = { released: false, streaming: false };
  const releaseSlot = () => {
    if (slot.released) return;
    slot.released = true;
    release();
  };
  try {
    return await dispatchMessages(body, meta, slot, releaseSlot);
  } finally {
    // Streaming responses hold the slot until their stream finalizes.
    if (!slot.streaming) releaseSlot();
  }
}

async function dispatchMessages(
  body: Dict,
  meta: ExecuteMeta,
  slot: SlotState,
  releaseSlot: () => void,
): Promise<Response> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return errorResponse(400, "request body must be a JSON object", undefined, meta.requestId);
  }
  if (typeof body.model !== "string" || !body.model.trim()) {
    return errorResponse(400, "model is required", undefined, meta.requestId);
  }
  if (!Array.isArray(body.messages)) {
    return errorResponse(400, "messages must be an array", undefined, meta.requestId);
  }
  if (body.messages.length > config.maxMessages) {
    return errorResponse(
      413,
      `too many messages (max ${config.maxMessages})`,
      "request_too_large",
      meta.requestId,
    );
  }

  // Per-key spend cap.
  if (meta.clientKey && !meta.clientKey.isMaster) {
    const budget = checkBudget(meta.clientKey);
    if (budget?.over) {
      recordRequest({
        model: body.model,
        provider: "router",
        status: 402,
        ok: false,
        input: 0,
        output: 0,
        cost: 0,
      });
      return errorResponse(
        402,
        `budget exceeded: $${budget.spent.toFixed(4)} of $${budget.budget.toFixed(2)} (${budget.period})`,
        "billing_error",
        meta.requestId,
      );
    }
  }

  // "all" exposure intentionally surfaces every discovered model, so the
  // per-model visibility filter does not apply in that mode.
  const exposureMode = getClaudeExposure();
  const hidden =
    meta.allowHidden || exposureMode === "all"
      ? new Set<string>()
      : getHiddenModels();
  if (hidden.has(body.model)) {
    return errorResponse(
      404,
      `model '${body.model}' is not available`,
      "not_found_error",
      meta.requestId,
    );
  }
  const allowedModels = meta.clientKey?.allowedModels ?? [];
  const deniedModels = meta.clientKey?.deniedModels ?? [];
  if (
    (allowedModels.length && !matchesAnyModel(body.model, allowedModels)) ||
    (deniedModels.length && matchesAnyModel(body.model, deniedModels))
  ) {
    return errorResponse(
      403,
      `this key is not allowed to use model '${body.model}'`,
      "permission_error",
      meta.requestId,
    );
  }

  // Route auxiliary/compaction traffic to a cheaper configured model.
  let routeSlug = routedModelForClass(body.model, meta.requestClass);
  if (routeSlug !== body.model) {
    const routeAllowed =
      !hidden.has(routeSlug) &&
      matchesAnyModel(routeSlug, allowedModels) &&
      !(deniedModels.length && matchesAnyModel(routeSlug, deniedModels));
    if (!routeAllowed) routeSlug = body.model;
  }
  const callBody = routeSlug === body.model ? body : { ...body, model: routeSlug };

  // Exact-match response cache (non-streaming, tenant-scoped).
  const wantCache = !body.stream && cacheEnabled();
  const cacheId = wantCache
    ? cacheKey({
        key: meta.clientKey?.id ?? "master",
        model: routeSlug,
        system: body.system ?? null,
        messages: body.messages,
        tools: body.tools ?? null,
        tool_choice: body.tool_choice ?? null,
        max_tokens: body.max_tokens ?? null,
        temperature: body.temperature ?? null,
        top_p: body.top_p ?? null,
        stop_sequences: body.stop_sequences ?? null,
      })
    : "";

  if (wantCache) {
    const cached = cacheGet(cacheId);
    if (cached !== null) {
      const cachedUsage = ((cached as Dict)?.usage ?? {}) as Dict;
      try {
        insertLog({
          method: "POST",
          path: meta.path,
          model: body.model,
          upstreamModel: "",
          provider: "cache",
          status: 200,
          ok: true,
          latencyMs: 0,
          stream: false,
          inputTokens: cachedUsage.input_tokens ?? 0,
          outputTokens: cachedUsage.output_tokens ?? 0,
          error: null,
          attempt: 0,
          keyId: meta.clientKey?.id ?? null,
          keyName: meta.clientKey?.name ?? null,
          costUsd: 0,
          cached: true,
          requestId: meta.requestId ?? null,
          ...authAttribution(meta.clientKey),
        });
        recordRequest({
          model: body.model,
          provider: "cache",
          status: 200,
          ok: true,
          input: cachedUsage.input_tokens ?? 0,
          output: cachedUsage.output_tokens ?? 0,
          cost: 0,
          cached: true,
        });
      } catch {
        /* ignore */
      }
      return Response.json(cached, {
        status: 200,
        headers: { ...jsonHeaders(), "x-router-cache": "hit" },
      });
    }
  }

  const attempts = await resolveAttempts(routeSlug, {
    hidden,
    allowedModels,
    deniedModels,
  });
  if (attempts.length === 0) {
    return errorResponse(
      404,
      `no provider available for model '${body.model}'`,
      "not_found_error",
      meta.requestId,
    );
  }

  let lastError: UpstreamError | null = null;
  let dispatched = 0;

  // Estimate once per request (not per fallback attempt), lazily.
  let estimatedInput: number | null = null;
  const inputEstimate = () => (estimatedInput ??= estimateTokens(body));
  const maxTries = Math.max(1, Math.floor(config.retryAttempts) + 1);

  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i]!;
    // Skip providers the breaker currently considers down.
    if (!canAttempt(attempt.provider.id)) {
      lastError = new UpstreamError(
        `provider '${attempt.provider.name}' is temporarily unavailable`,
        502,
        true,
      );
      continue;
    }
    dispatched += 1;

    // Seed with an estimate so streamed `message_start` never reports 0 input
    // tokens when the upstream only reports usage at the end.
    const usage: Usage = { input: inputEstimate(), output: 0 };
    const startedAt = Date.now();
    const mode = modeFor(attempt.provider, attempt.upstreamId);
    const outcome: StreamOutcome = { errored: false };

    let result: AttemptResult | null = null;
    let attemptError: UpstreamError | null = null;

    // Retry the same attempt while no stream has started yet.
    for (let tryIndex = 0; tryIndex < maxTries; tryIndex++) {
      try {
        result =
          mode === "anthropic"
            ? await callAnthropic(
                attempt,
                callBody,
                usage,
                meta.headers,
                meta.signal,
                outcome,
              )
            : await callOpenAI(attempt, callBody, usage, meta.signal, outcome);
        attemptError = null;
        break;
      } catch (err) {
        const upstreamErr =
          err instanceof UpstreamError
            ? err
            : new UpstreamError(
                err instanceof Error ? err.message : String(err),
                502,
                true,
              );
        attemptError = upstreamErr;
        lastError = upstreamErr;

        logEntry(
          attempt,
          body,
          meta,
          upstreamErr.status,
          false,
          Date.now() - startedAt,
          usage,
          upstreamErr.message,
          i,
          upstreamErr.rawBody ? upstreamErr.rawBody.slice(0, 8192) : null,
          false,
          attempt.slug,
        );

        // Never retry a client abort.
        const retryable = upstreamErr.retryable && upstreamErr.status !== 499;
        if (!retryable || tryIndex >= maxTries - 1) break;

        await sleep(backoffDelayMs(tryIndex));
        if (meta.signal?.aborted) {
          attemptError = new UpstreamError("client disconnected", 499, false);
          lastError = attemptError;
          break;
        }
      }
    }

    if (result) {
      const established = result;
      onSuccess(attempt.provider.id);

      if (established.kind === "json") {
        if (wantCache) cacheSet(cacheId, established.payload);
        logEntry(
          attempt,
          body,
          meta,
          established.status,
          true,
          Date.now() - startedAt,
          usage,
          null,
          i,
          null,
          false,
          attempt.slug,
        );
        return Response.json(established.payload, {
          status: established.status,
          headers: jsonHeaders(),
        });
      }

      const stream = wrapWithLogging(established.stream, outcome, (ok) => {
        established.abort?.clear();
        releaseSlot();
        logEntry(
          attempt,
          body,
          meta,
          ok ? 200 : 502,
          ok,
          Date.now() - startedAt,
          usage,
          ok ? null : "stream ended with an error",
          i,
          null,
          false,
          attempt.slug,
        );
      });

      slot.streaming = true;
      return new Response(stream, { status: 200, headers: sseHeaders() });
    }

    const upstreamErr =
      attemptError ??
      new UpstreamError("upstream attempt failed", 502, true);

    if (upstreamErr.status === 499) {
      return errorResponse(
        499,
        upstreamErr.message,
        "api_error",
        meta.requestId,
      );
    }
    // A provider 401 is a server-side credential problem, not the caller's
    // router key. Try another provider if possible, otherwise return a clear
    // 502 instead of leaking the upstream "invalid Authorization" body.
    if (upstreamErr.status === 401) {
      if (i < attempts.length - 1) continue;
      return errorResponse(
        502,
        `upstream provider '${attempt.provider.name}' rejected its API key (HTTP 401). Update that provider's key in the dashboard (Command Code: create one in Studio → API keys). Upstream said: ${upstreamErr.message}`,
        "authentication_error",
        meta.requestId,
      );
    }
    if (upstreamErr.retryable) onFailure(attempt.provider.id);

    const hasNext = i < attempts.length - 1;
    if (upstreamErr.retryable && hasNext) {
      continue; // fall back to the next model in the chain
    }

    // Native upstreams: return the error body verbatim (Anthropic clients
    // parse provider-specific error payloads).
    if (!upstreamErr.retryable && mode === "anthropic" && upstreamErr.rawBody) {
      return new Response(upstreamErr.rawBody, {
        status: upstreamErr.status || 502,
        headers: {
          "content-type": upstreamErr.contentType || "application/json",
        },
      });
    }

    const status = upstreamErr.retryable ? 502 : upstreamErr.status || 502;
    return errorResponse(
      status,
      upstreamErr.message,
      errorTypeForStatus(upstreamErr.status),
      meta.requestId,
    );
  }

  if (dispatched === 0) {
    return errorResponse(
      502,
      "all upstream providers are temporarily unavailable",
      "api_error",
      meta.requestId,
    );
  }

  return errorResponse(
    502,
    lastError?.message ?? "all upstream attempts failed",
    "api_error",
    meta.requestId,
  );
}

/**
 * Count input tokens. Proxies to an Anthropic-native upstream when possible so
 * Claude clients get exact numbers; otherwise falls back to the local estimate.
 */
export async function countTokens(
  body: Dict,
  meta?: {
    headers?: Record<string, string>;
    signal?: AbortSignal;
    clientKey?: ResolvedAuth | null;
  },
): Promise<number> {
  try {
    const attempts = await resolveAttempts(String(body?.model ?? ""), {
      allowedModels: meta?.clientKey?.allowedModels ?? [],
      deniedModels: meta?.clientKey?.deniedModels ?? [],
    });
    for (const attempt of attempts) {
      if (modeFor(attempt.provider, attempt.upstreamId) !== "anthropic") continue;
      const base = attempt.provider.base_url.replace(/\/+$/, "");
      const headers = anthropicHeaders(authHeaders(attempt.provider), meta?.headers);
      const abort = createAbort(meta?.signal, config.upstreamTimeoutMs);
      try {
        const res = await fetch(`${base}/messages/count_tokens`, {
          method: "POST",
          headers,
          body: JSON.stringify({ ...body, model: attempt.upstreamId }),
          signal: abort.signal,
        });
        if (!res.ok) continue;
        const json = (await res.json()) as Dict;
        if (typeof json?.input_tokens === "number") return json.input_tokens;
      } finally {
        abort.clear();
      }
    }
  } catch {
    /* fall through to estimate */
  }
  return estimateTokens(body);
}
