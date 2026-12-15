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
  type ClaudeExposure,
} from "./model-exposure";
import { markProviderKeyCooldown, pickProviderKey } from "./provider-keys";
import type { Catalog, CatalogModel, Provider } from "./types";
import { anthropicToOpenAI, mapStopReason, openAIToAnthropic } from "./translate";
import {
  createBackpressure,
  createSseNormalizer,
  MAX_STREAM_BYTES,
  passthroughAnthropicStream,
  transformOpenAIStream,
  type BackpressureControl,
  type StreamOutcome,
  type Usage,
} from "./stream";
import {
  allocateServerFunctionName,
  collectClientToolNames,
  executeWebSearch,
  extractWebSearchTools,
  newServerToolUseId,
  serverToolUseBlock,
  webSearchResultBlock,
  webSearchToolMessageContent,
  type WebSearchOutcome,
  type WebSearchToolConfig,
} from "./server-tools";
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
  /** Stop the upstream timeout without detaching the client abort listener. */
  clearTimeout(): void;
  clear(): void;
  abort(): void;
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
  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  return {
    signal: controller.signal,
    get timedOut() {
      return timedOut;
    },
    get clientAborted() {
      return !!clientSignal?.aborted;
    },
    clearTimeout: clearTimer,
    clear() {
      clearTimer();
      clientSignal?.removeEventListener("abort", onAbort);
    },
    abort() {
      clearTimer();
      controller.abort();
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

function upstreamErrorObjectMessage(error: unknown): string {
  if (typeof error === "string" && error.trim()) return error;
  if (error && typeof error === "object") {
    const obj = error as Dict;
    if (typeof obj.message === "string" && obj.message) return obj.message;
    if (typeof obj.type === "string" && obj.type) return obj.type;
    if (typeof obj.error === "string" && obj.error) return obj.error;
  }
  return "upstream returned an error";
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

function resolveRequestedModel(
  catalog: Catalog,
  requested: string,
  mode: ClaudeExposure,
  publicIds: Map<string, string>,
): CatalogModel | undefined {
  let model = catalog.bySlug.get(requested);
  if (!model) model = catalog.byUpstreamId.get(requested);
  if (!model && mode !== "off") {
    model = findModelByPublicId(catalog.models, requested, mode, publicIds);
  }
  return model;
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
  const primary = resolveRequestedModel(catalog, requestedSlug, mode, publicIds);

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
    // A requested primary that exists but is blocked must not silently fall
    // through to an unrelated model in the fallback chain.
    if (!isModelAllowed(primary, resolveOptions)) return [];
    pushModel(primary);
  }

  // 4. Append configured fallback chain.
  for (const slug of getFallbackChain()) {
    if (slug === requestedSlug) continue;
    const model = resolveRequestedModel(catalog, slug, mode, publicIds);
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
    // The stream is established: stop the timeout timer so long-lived streams
    // are not aborted mid-flight, but keep the client-abort listener active.
    abort.clearTimeout();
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

interface ServerToolState {
  byFunctionName: Map<string, WebSearchToolConfig>;
  maxUses: Map<string, number>;
  uses: Map<string, number>;
  webSearchRequests: number;
  maxIterations: number;
}

function createServerToolState(
  configs: WebSearchToolConfig[],
  body: Dict = {},
): ServerToolState {
  const byFunctionName = new Map<string, WebSearchToolConfig>();
  const maxUses = new Map<string, number>();
  const taken = collectClientToolNames(body);
  let total = 0;
  for (const config of configs) {
    const fn = allocateServerFunctionName(config, taken);
    if (byFunctionName.has(fn)) continue;
    byFunctionName.set(fn, config);
    maxUses.set(fn, config.maxUses);
    total += config.maxUses;
  }
  return {
    byFunctionName,
    maxUses,
    uses: new Map(),
    webSearchRequests: 0,
    maxIterations: Math.min(15, Math.max(2, total + 3)),
  };
}

function parseToolArgs(raw: unknown): Dict {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Dict;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Dict)
      : {};
  } catch {
    return {};
  }
}

async function runServerSearch(
  state: ServerToolState,
  fnName: string,
  config: WebSearchToolConfig,
  query: string,
  signal?: AbortSignal,
): Promise<WebSearchOutcome> {
  const used = state.uses.get(fnName) ?? 0;
  const max = state.maxUses.get(fnName) ?? config.maxUses;
  if (used >= max) return { results: [], error: "max_uses_exceeded" };
  state.uses.set(fnName, used + 1);
  state.webSearchRequests += 1;
  return executeWebSearch(query, config, signal);
}

function applyServerToolUsage(
  result: Dict,
  usage: Usage,
  totalInput: number,
  totalOutput: number,
  state: ServerToolState,
  sawInput = false,
  sawOutput = false,
): void {
  const finalInput = sawInput ? totalInput : usage.input;
  const finalOutput = sawOutput ? totalOutput : usage.output;
  const resultUsage: Dict = { ...(result.usage ?? {}) };
  resultUsage.input_tokens = finalInput;
  resultUsage.output_tokens = finalOutput;
  if (state.webSearchRequests > 0) {
    const server = {
      web_search_requests: state.webSearchRequests,
      web_fetch_requests: 0,
    };
    resultUsage.server_tool_use = server;
    usage.serverToolUse = server;
  }
  result.usage = resultUsage;
  usage.input = finalInput;
  usage.output = finalOutput;
}

async function fetchUpstream(
  url: string,
  headers: Record<string, string>,
  payload: Dict,
  providerName: string,
  signal?: AbortSignal,
): Promise<{ res: Response; abort: AbortHandle }> {
  const abort = createAbort(signal, config.upstreamTimeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: abort.signal,
    });
    return { res, abort };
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
      `failed to reach ${providerName}: ${err instanceof Error ? err.message : String(err)}`,
      502,
      true,
    );
  }
}

async function openStreamTurn(
  url: string,
  headers: Record<string, string>,
  payload: Dict,
  providerName: string,
  keyId: string | null,
  signal: AbortSignal,
): Promise<{ res: Response; abort: AbortHandle }> {
  const { res, abort } = await fetchUpstream(
    url,
    headers,
    payload,
    providerName,
    signal,
  );
  if (!res.ok) {
    abort.clear();
    await throwUpstreamError(res, keyId);
  }
  if (!res.body) {
    abort.clear();
    throw new UpstreamError("upstream returned no stream body", 502, true);
  }
  abort.clearTimeout();
  return { res, abort };
}

interface StreamToolCall {
  index: number;
  id: string | null;
  name: string;
  args: string;
}

interface StreamTurnResult {
  finishReason: string | null;
  text: string;
  toolCalls: Map<number, StreamToolCall>;
  usagePrompt?: number;
  usageCompletion?: number;
}

async function consumeOpenAISSE(
  res: Response,
  onText: (delta: string) => void,
  onReasoning: (delta: string) => void,
  waitForCapacity?: () => Promise<void>,
  isCancelled?: () => boolean,
): Promise<StreamTurnResult> {
  if (!res.body) {
    throw new UpstreamError("upstream returned no stream body", 502, true);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const normalizer = createSseNormalizer();
  let buffer = "";
  let sawDone = false;
  const result: StreamTurnResult = {
    finishReason: null,
    text: "",
    toolCalls: new Map(),
  };
  let anonOrder = -1;
  let lastAnonTool: { order: number; id: string | null } | null = null;
  const resolveToolOrder = (call: any, id: string | null): number => {
    if (typeof call?.index === "number") return call.index;
    if (id) {
      if (lastAnonTool && lastAnonTool.id === id) return lastAnonTool.order;
      anonOrder -= 1;
      lastAnonTool = { order: anonOrder, id };
      return anonOrder;
    }
    if (lastAnonTool) return lastAnonTool.order;
    anonOrder -= 1;
    lastAnonTool = { order: anonOrder, id: null };
    return anonOrder;
  };
  const handleChunk = (chunk: any) => {
    if (!chunk || typeof chunk !== "object") return;
    if (chunk.error !== undefined && chunk.error !== null) {
      throw new UpstreamError(upstreamErrorObjectMessage(chunk.error), 502, false);
    }
    if (chunk.usage) {
      if (typeof chunk.usage.prompt_tokens === "number") {
        result.usagePrompt = chunk.usage.prompt_tokens;
      }
      if (typeof chunk.usage.completion_tokens === "number") {
        result.usageCompletion = chunk.usage.completion_tokens;
      }
    }
    const choice = chunk.choices?.[0];
    if (!choice) return;
    const delta = choice.delta ?? {};
    const reasoning =
      typeof delta.reasoning_content === "string"
        ? delta.reasoning_content
        : typeof delta.reasoning === "string"
          ? delta.reasoning
          : "";
    if (reasoning) onReasoning(reasoning);
    if (typeof delta.content === "string" && delta.content.length > 0) {
      result.text += delta.content;
      onText(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        if (!call || typeof call !== "object") continue;
        const id = typeof call.id === "string" && call.id ? call.id : null;
        const order = resolveToolOrder(call, id);
        let buf = result.toolCalls.get(order);
        if (!buf) {
          buf = { index: order, id: null, name: "", args: "" };
          result.toolCalls.set(order, buf);
        }
        if (id && !buf.id) buf.id = id;
        const name = call.function?.name;
        if (typeof name === "string" && name) {
          if (!buf.name) buf.name = name;
          else if (buf.name !== name && !buf.name.endsWith(name)) buf.name += name;
        }
        const args = call.function?.arguments;
        if (typeof args === "string") buf.args += args;
      }
    }
    if (choice.finish_reason) result.finishReason = choice.finish_reason;
  };
  const processEvent = (raw: string) => {
    let errorEvent = false;
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("event:")) {
        if (trimmed.slice(6).trim() === "error") errorEvent = true;
        continue;
      }
      if (!trimmed.startsWith("data:")) continue;
      const data = trimmed.slice(5).trim();
      if (data === "[DONE]") {
        sawDone = true;
        return;
      }
      let parsed: any;
      try {
        parsed = JSON.parse(data);
      } catch {
        continue; /* ignore malformed keepalive noise */
      }
      if (parsed && typeof parsed === "object" && parsed.error !== undefined && parsed.error !== null) {
        throw new UpstreamError(upstreamErrorObjectMessage(parsed.error), 502, false);
      }
      if (errorEvent) {
        throw new UpstreamError(upstreamErrorObjectMessage(parsed), 502, false);
      }
      handleChunk(parsed);
    }
    if (errorEvent) {
      throw new UpstreamError("upstream returned an error", 502, false);
    }
  };
  const drain = () => {
    let start = 0;
    let idx: number;
    while ((idx = buffer.indexOf("\n\n", start)) >= 0) {
      processEvent(buffer.slice(start, idx));
      start = idx + 2;
    }
    if (start > 0) buffer = buffer.slice(start);
  };
  try {
    while (!sawDone && !(isCancelled?.() ?? false)) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const normalized = normalizer.push(decoder.decode(value, { stream: true }));
        if (normalized) {
          buffer += normalized;
          drain();
        }
      }
      if (waitForCapacity) await waitForCapacity();
    }
    if (!(isCancelled?.() ?? false)) {
      const tail = decoder.decode();
      if (tail) buffer += normalizer.push(tail);
      const trailing = normalizer.flush();
      if (trailing) buffer += trailing;
      if (buffer.trim()) processEvent(buffer);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
  return result;
}

async function callOpenAIServerToolsJson(
  attempt: Attempt,
  url: string,
  headers: Record<string, string>,
  keyId: string | null,
  payload: Dict,
  body: Dict,
  usage: Usage,
  state: ServerToolState,
  signal?: AbortSignal,
): Promise<JsonResult> {
  const messages: Dict[] = Array.isArray(payload.messages)
    ? payload.messages
    : (payload.messages = []);
  const accumulated: Dict[] = [];
  let totalInput = 0;
  let totalOutput = 0;
  let sawInput = false;
  let sawOutput = false;

  const combineContent = (result: Dict): void => {
    const content = Array.isArray(result.content) ? result.content : [];
    if (!accumulated.length) {
      result.content = content;
      return;
    }
    const thinking = content.filter((block) => block?.type === "thinking");
    const rest = content.filter((block) => block?.type !== "thinking");
    result.content = [...thinking, ...accumulated, ...rest];
  };

  for (let iter = 0; iter < state.maxIterations; iter++) {
    if (signal?.aborted) {
      throw new UpstreamError("client disconnected", 499, false);
    }
    const { res, abort } = await fetchUpstream(
      url,
      headers,
      payload,
      attempt.provider.name,
      signal,
    );
    if (!res.ok) {
      abort.clear();
      await throwUpstreamError(res, keyId);
    }
    let json: Dict;
    try {
      json = (await res.json()) as Dict;
    } finally {
      abort.clear();
    }
    const hasChoices = Array.isArray(json?.choices) && json.choices.length > 0;
    if (!hasChoices && json?.error !== undefined && json?.error !== null) {
      throw new UpstreamError(upstreamErrorObjectMessage(json.error), 502, false);
    }
    if (typeof json?.usage?.prompt_tokens === "number") {
      totalInput += json.usage.prompt_tokens;
      sawInput = true;
    }
    if (typeof json?.usage?.completion_tokens === "number") {
      totalOutput += json.usage.completion_tokens;
      sawOutput = true;
    }
    const choice = json?.choices?.[0];
    const message = choice?.message ?? {};
    const toolCalls: Dict[] = Array.isArray(message.tool_calls)
      ? message.tool_calls
      : [];
    const serverCalls = toolCalls.filter((call) =>
      state.byFunctionName.has(call?.function?.name),
    );
    const clientCalls = toolCalls.filter(
      (call) => !state.byFunctionName.has(call?.function?.name),
    );

    if (serverCalls.length) {
      if (
        clientCalls.length === 0 &&
        typeof message.content === "string" &&
        message.content
      ) {
        accumulated.push({ type: "text", text: message.content });
      }
      const toolMessages: Dict[] = [];
      for (const call of serverCalls) {
        const fnName = String(call.function?.name ?? "");
        const config = state.byFunctionName.get(fnName)!;
        const args = parseToolArgs(call.function?.arguments);
        const rawQuery = args.query;
        const query = typeof rawQuery === "string" ? rawQuery : "";
        const id = newServerToolUseId();
        const outcome = await runServerSearch(
          state,
          fnName,
          config,
          query,
          signal,
        );
        accumulated.push(
          serverToolUseBlock(id, config.name, { query }),
          webSearchResultBlock(id, outcome),
        );
        if (typeof call.id !== "string" || !call.id) {
          call.id = `call_${crypto.randomUUID().replace(/-/g, "")}`;
        }
        toolMessages.push({
          role: "tool",
          tool_call_id: call.id,
          content: webSearchToolMessageContent(query, outcome),
        });
      }

      if (clientCalls.length) {
        const finalJson = {
          ...json,
          choices: [
            { ...choice, message: { ...message, tool_calls: clientCalls } },
            ...(Array.isArray(json.choices) ? json.choices.slice(1) : []),
          ],
        };
        const result = openAIToAnthropic(finalJson, body.model);
        combineContent(result);
        applyServerToolUsage(
          result,
          usage,
          totalInput,
          totalOutput,
          state,
          sawInput,
          sawOutput,
        );
        return { kind: "json", status: 200, payload: result };
      }

      messages.push({
        role: "assistant",
        content: message.content ?? null,
        tool_calls: serverCalls,
      });
      messages.push(...toolMessages);
      continue;
    }

    const result = openAIToAnthropic(json, body.model);
    combineContent(result);
    applyServerToolUsage(
      result,
      usage,
      totalInput,
      totalOutput,
      state,
      sawInput,
      sawOutput,
    );
    return { kind: "json", status: 200, payload: result };
  }

  throw new UpstreamError("server tool loop exceeded iteration limit", 502, false);
}

async function callOpenAIServerToolsStream(
  attempt: Attempt,
  url: string,
  headers: Record<string, string>,
  keyId: string | null,
  payload: Dict,
  body: Dict,
  usage: Usage,
  state: ServerToolState,
  signal: AbortSignal | undefined,
  outcome: StreamOutcome | undefined,
): Promise<StreamResult> {
  const life = createAbort(signal, 0);
  let first: { res: Response; abort: AbortHandle };
  try {
    first = await openStreamTurn(
      url,
      headers,
      payload,
      attempt.provider.name,
      keyId,
      life.signal,
    );
  } catch (err) {
    life.clear();
    throw err;
  }
  const messages: Dict[] = Array.isArray(payload.messages)
    ? payload.messages
    : (payload.messages = []);
  let cancelled = false;
  let currentAbort: AbortHandle | null = first.abort;
  let bpRef: BackpressureControl | null = null;
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const bp = createBackpressure(controller);
      bpRef = bp;
      void (async () => {
      let emittedBytes = 0;
      let capExceeded = false;
      const emitRaw = (frame: Uint8Array) => {
        if (cancelled) return;
        try {
          controller.enqueue(frame);
        } catch {
          /* downstream cancelled */
        }
      };
      const emit = (event: string, data: unknown) => {
        if (cancelled) return;
        if (capExceeded) {
          throw new Error(
            `stream exceeded maximum size of ${MAX_STREAM_BYTES} bytes`,
          );
        }
        const frame = encoder.encode(
          `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
        );
        if (emittedBytes + frame.byteLength > MAX_STREAM_BYTES) {
          capExceeded = true;
          throw new Error(
            `stream exceeded maximum size of ${MAX_STREAM_BYTES} bytes`,
          );
        }
        emittedBytes += frame.byteLength;
        emitRaw(frame);
      };
      const messageId = `msg_${crypto.randomUUID().replace(/-/g, "")}`;
      let started = false;
      let closed = false;
      let nextIndex = 0;
      let textIndex = -1;
      let textOpen = false;
      let thinkingIndex = -1;
      let thinkingOpen = false;
      let totalInput = 0;
      let totalOutput = 0;
      let sawPrompt = false;
      let sawCompletion = false;
      let finalStopReason: string | null = null;

      const ensureStart = () => {
        if (started) return;
        started = true;
        emit("message_start", {
          type: "message_start",
          message: {
            id: messageId,
            type: "message",
            role: "assistant",
            model: body.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: usage.input, output_tokens: 0 },
          },
        });
      };
      const closeThinking = () => {
        if (!thinkingOpen) return;
        emit("content_block_stop", { type: "content_block_stop", index: thinkingIndex });
        thinkingOpen = false;
      };
      const closeText = () => {
        if (!textOpen) return;
        emit("content_block_stop", { type: "content_block_stop", index: textIndex });
        textOpen = false;
      };
      const openText = () => {
        if (textOpen) return;
        closeThinking();
        textIndex = nextIndex++;
        emit("content_block_start", {
          type: "content_block_start",
          index: textIndex,
          content_block: { type: "text", text: "" },
        });
        textOpen = true;
      };
      const openThinking = () => {
        if (thinkingOpen) return;
        // Only surface reasoning before any content block has been emitted;
        // late reasoning after server/text blocks is dropped for ordering.
        if (nextIndex > 0) return;
        closeText();
        thinkingIndex = nextIndex++;
        emit("content_block_start", {
          type: "content_block_start",
          index: thinkingIndex,
          content_block: { type: "thinking", thinking: "" },
        });
        thinkingOpen = true;
      };
      const emitClientToolUse = (call: StreamToolCall) => {
        const id = call.id || `toolu_${crypto.randomUUID().replace(/-/g, "")}`;
        call.id = id;
        const index = nextIndex++;
        emit("content_block_start", {
          type: "content_block_start",
          index,
          content_block: {
            type: "tool_use",
            id,
            name: call.name || "tool",
            input: {},
          },
        });
        if (call.args) {
          emit("content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: call.args },
          });
        }
        emit("content_block_stop", { type: "content_block_stop", index });
      };
      const finalize = () => {
        if (closed) return;
        closed = true;
        const serverUsage =
          state.webSearchRequests > 0
            ? {
                web_search_requests: state.webSearchRequests,
                web_fetch_requests: 0,
              }
            : null;
        const finalInput = sawPrompt ? totalInput : usage.input;
        const finalOutput = sawCompletion ? totalOutput : usage.output;
        usage.input = finalInput;
        usage.output = finalOutput;
        if (serverUsage) usage.serverToolUse = serverUsage;
        const deltaUsage: Dict = {
          input_tokens: finalInput,
          output_tokens: finalOutput,
        };
        if (serverUsage) deltaUsage.server_tool_use = serverUsage;
        emit("message_delta", {
          type: "message_delta",
          delta: {
            stop_reason: finalStopReason ?? "end_turn",
            stop_sequence: null,
          },
          usage: deltaUsage,
        });
        emit("message_stop", { type: "message_stop" });
      };

      try {
        ensureStart();
        let res = first.res;
        let turnAbort = first.abort;
        for (let iter = 0; iter < state.maxIterations; iter++) {
          if (life.signal.aborted) {
            throw new UpstreamError("client disconnected", 499, false);
          }
          let turn: StreamTurnResult;
          try {
            turn = await consumeOpenAISSE(
              res,
              (delta) => {
                openText();
                emit("content_block_delta", {
                  type: "content_block_delta",
                  index: textIndex,
                  delta: { type: "text_delta", text: delta },
                });
              },
              (delta) => {
                openThinking();
                if (thinkingOpen) {
                  emit("content_block_delta", {
                    type: "content_block_delta",
                    index: thinkingIndex,
                    delta: { type: "thinking_delta", thinking: delta },
                  });
                }
              },
              () => bp.waitForCapacity(),
              () => cancelled || bp.cancelled,
            );
          } finally {
            try {
              turnAbort.clear();
            } catch {
              /* ignore */
            }
            if (currentAbort === turnAbort) currentAbort = null;
          }
          totalInput += turn.usagePrompt ?? 0;
          totalOutput += turn.usageCompletion ?? 0;
          if (turn.usagePrompt !== undefined) sawPrompt = true;
          if (turn.usageCompletion !== undefined) sawCompletion = true;
          if (sawPrompt) usage.input = totalInput;
          if (sawCompletion) usage.output = totalOutput;

          const calls = [...turn.toolCalls.values()].sort(
            (a, b) => a.index - b.index,
          );
          const serverCalls = calls.filter((call) =>
            state.byFunctionName.has(call.name),
          );
          const clientCalls = calls.filter(
            (call) => !state.byFunctionName.has(call.name),
          );

          if (serverCalls.length) {
            closeThinking();
            closeText();
            const toolMessages: Dict[] = [];
            for (const call of serverCalls) {
              const config = state.byFunctionName.get(call.name)!;
              const args = parseToolArgs(call.args);
              const rawQuery = args.query;
              const query = typeof rawQuery === "string" ? rawQuery : "";
              const id = newServerToolUseId();
              const useIndex = nextIndex++;
              emit("content_block_start", {
                type: "content_block_start",
                index: useIndex,
                content_block: {
                  type: "server_tool_use",
                  id,
                  name: config.name,
                  input: {},
                },
              });
              emit("content_block_delta", {
                type: "content_block_delta",
                index: useIndex,
                delta: {
                  type: "input_json_delta",
                  partial_json: JSON.stringify({ query }),
                },
              });
              emit("content_block_stop", {
                type: "content_block_stop",
                index: useIndex,
              });
              const searchOutcome = await runServerSearch(
                state,
                call.name,
                config,
                query,
                life.signal,
              );
              const resultBlock = webSearchResultBlock(id, searchOutcome);
              const resultIndex = nextIndex++;
              emit("content_block_start", {
                type: "content_block_start",
                index: resultIndex,
                content_block: resultBlock,
              });
              emit("content_block_stop", {
                type: "content_block_stop",
                index: resultIndex,
              });
              if (!call.id) {
                call.id = `call_${crypto.randomUUID().replace(/-/g, "")}`;
              }
              toolMessages.push({
                role: "tool",
                tool_call_id: call.id,
                content: webSearchToolMessageContent(query, searchOutcome),
              });
            }
            if (clientCalls.length) {
              // Mixed turn: server calls already executed above; emit the
              // client tool_use blocks and stop looping so the client runs them.
              for (const call of clientCalls) emitClientToolUse(call);
              finalStopReason = "tool_use";
              finalize();
              return;
            }
            messages.push({
              role: "assistant",
              content: turn.text || null,
              tool_calls: serverCalls.map((call) => ({
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: call.args || "{}" },
              })),
            });
            messages.push(...toolMessages);
            const next = await openStreamTurn(
              url,
              headers,
              payload,
              attempt.provider.name,
              keyId,
              life.signal,
            );
            res = next.res;
            turnAbort = next.abort;
            currentAbort = next.abort;
            await bp.waitForCapacity();
            continue;
          }

          if (clientCalls.length) {
            closeThinking();
            closeText();
            for (const call of clientCalls) emitClientToolUse(call);
            finalStopReason = "tool_use";
            finalize();
            return;
          }

          closeThinking();
          closeText();
          finalStopReason = mapStopReason(turn.finishReason, false);
          finalize();
          return;
        }
        throw new Error("server tool loop exceeded iteration limit");
      } catch (err) {
        if (!cancelled && !bp.cancelled) {
          if (outcome) outcome.errored = true;
          try {
            emitRaw(
              encoder.encode(
                `event: error\ndata: ${JSON.stringify({
                  type: "error",
                  error: {
                    type: "api_error",
                    message: err instanceof Error ? err.message : String(err),
                  },
                })}\n\n`,
              ),
            );
          } catch {
            /* ignore */
          }
        }
      } finally {
        try {
          currentAbort?.clear();
        } catch {
          /* ignore */
        }
        try {
          first.abort.clear();
        } catch {
          /* ignore */
        }
        life.clear();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
      })();
    },
    pull() {
      bpRef?.onPull();
    },
    cancel() {
      cancelled = true;
      bpRef?.cancel();
      try {
        currentAbort?.abort();
      } catch {
        /* ignore */
      }
      try {
        life.abort();
      } catch {
        /* ignore */
      }
    },
  });

  return { kind: "stream", status: 200, stream, abort: life };
}

async function callOpenAI(
  attempt: Attempt,
  body: Dict,
  usage: Usage,
  signal?: AbortSignal,
  outcome?: StreamOutcome,
  serverToolState?: ServerToolState | null,
  precomputedWebTools?: WebSearchToolConfig[],
): Promise<AttemptResult> {
  const webTools = precomputedWebTools ?? extractWebSearchTools(body);
  if (webTools.length) {
    const base = attempt.provider.base_url.replace(/\/+$/, "");
    const url = `${base}/chat/completions`;
    const auth = authHeaders(attempt.provider);
    const headers = auth.headers;
    const payload = anthropicToOpenAI(body, { serverTools: true });
    payload.model = attempt.upstreamId;
    const state = serverToolState ?? createServerToolState(webTools, body);
    if (body.stream) {
      return callOpenAIServerToolsStream(
        attempt,
        url,
        headers,
        auth.keyId,
        payload,
        body,
        usage,
        state,
        signal,
        outcome,
      );
    }
    return callOpenAIServerToolsJson(
      attempt,
      url,
      headers,
      auth.keyId,
      payload,
      body,
      usage,
      state,
      signal,
    );
  }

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
    abort.clearTimeout();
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
  let finalized = false;
  let bpRef: BackpressureControl | null = null;
  const finish = (ok: boolean) => {
    if (finalized) return;
    finalized = true;
    finalize(ok);
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const bp = createBackpressure(controller);
      bpRef = bp;
      void (async () => {
      let streamedBytes = 0;
      let failed = false;
      try {
        while (!bp.cancelled) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            streamedBytes += value.byteLength;
            if (streamedBytes > MAX_STREAM_BYTES) {
              outcome.errored = true;
              failed = true;
              try {
                await reader.cancel();
              } catch {
                /* ignore */
              }
              try {
                controller.error(
                  new Error(
                    `stream exceeded maximum size of ${MAX_STREAM_BYTES} bytes`,
                  ),
                );
              } catch {
                /* ignore */
              }
              break;
            }
            try {
              controller.enqueue(value);
            } catch {
              /* downstream cancelled */
              bp.cancel();
              break;
            }
          }
          await bp.waitForCapacity();
        }
      } catch {
        outcome.errored = true;
      } finally {
        if (!failed) {
          try {
            controller.close();
          } catch {
            /* ignore */
          }
        }
        finish(!outcome.errored);
      }
      })();
    },
    pull() {
      bpRef?.onPull();
    },
    cancel(reason) {
      bpRef?.cancel();
      finish(false);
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
  const allowedModels = meta.clientKey?.allowedModels ?? [];
  const deniedModels = meta.clientKey?.deniedModels ?? [];

  const catalog = await getCatalog();
  const publicIds = buildPublicIdMap(catalog.models, exposureMode);
  const primaryModel = resolveRequestedModel(
    catalog,
    body.model,
    exposureMode,
    publicIds,
  );
  const publicIdForModel = (model: CatalogModel) =>
    publicIds.get(model.slug) ?? aliasFor(model.slug);
  const keyBlocksModel = (
    slug: string,
    upstreamId: string,
    publicId: string,
  ): boolean => {
    if (
      allowedModels.length &&
      !matchesAnyModel(slug, allowedModels) &&
      !matchesAnyModel(upstreamId, allowedModels) &&
      !matchesAnyModel(publicId, allowedModels)
    ) {
      return true;
    }
    if (
      deniedModels.length &&
      (matchesAnyModel(slug, deniedModels) ||
        matchesAnyModel(upstreamId, deniedModels) ||
        matchesAnyModel(publicId, deniedModels))
    ) {
      return true;
    }
    return false;
  };

  if (hidden.has(body.model) || (primaryModel && hidden.has(primaryModel.slug))) {
    return errorResponse(
      404,
      `model '${body.model}' is not available`,
      "not_found_error",
      meta.requestId,
    );
  }
  const blockedByKey = primaryModel
    ? keyBlocksModel(
        primaryModel.slug,
        primaryModel.upstreamId,
        publicIdForModel(primaryModel),
      )
    : keyBlocksModel(body.model, body.model, body.model);
  if (blockedByKey) {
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
    const routeModel = resolveRequestedModel(
      catalog,
      routeSlug,
      exposureMode,
      publicIds,
    );
    const routeAllowed =
      !hidden.has(routeSlug) &&
      !(routeModel && hidden.has(routeModel.slug)) &&
      (routeModel
        ? !keyBlocksModel(
            routeModel.slug,
            routeModel.upstreamId,
            publicIdForModel(routeModel),
          )
        : !keyBlocksModel(routeSlug, routeSlug, routeSlug));
    if (!routeAllowed) routeSlug = body.model;
  }
  const callBody = routeSlug === body.model ? body : { ...body, model: routeSlug };

  // Extract server web-search tool configs once per request and reuse them
  // for cache bypass, shared state, and upstream translation.
  const requestWebTools = extractWebSearchTools(body);

  // Exact-match response cache (non-streaming, tenant-scoped). Requests that
  // execute server-side tools have side effects and must never be served from
  // (or written to) the cache.
  const wantCache =
    !body.stream && cacheEnabled() && requestWebTools.length === 0;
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
        top_k: body.top_k ?? null,
        stop_sequences: body.stop_sequences ?? null,
        thinking: body.thinking ?? null,
        metadata: body.metadata ?? null,
        headers: meta.headers ?? null,
      })
    : "";

  if (wantCache) {
    const cachedBody = cacheGet(cacheId);
    if (cachedBody !== null) {
      let cachedUsage: Dict = {};
      try {
        const parsed = JSON.parse(cachedBody) as Dict;
        cachedUsage = (parsed?.usage ?? {}) as Dict;
      } catch {
        /* corrupt entry: serve raw body with zero usage */
      }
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
      return new Response(cachedBody, {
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

  // Server-tool state (search counters, max_uses) is shared across retries and
  // fallback attempts within one request, so budget/attribution cannot reset
  // and a request that already ran a search can stop retrying.
  const sharedServerToolState = requestWebTools.length
    ? createServerToolState(requestWebTools, body)
    : null;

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
            : await callOpenAI(
                attempt,
                callBody,
                usage,
                meta.signal,
                outcome,
                sharedServerToolState,
                requestWebTools,
              );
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

        // Never retry a client abort, and never retry once a server-side
        // search has run (retrying could duplicate side effects).
        const executedServerSearch =
          !!sharedServerToolState && sharedServerToolState.webSearchRequests > 0;
        const retryable =
          upstreamErr.retryable &&
          upstreamErr.status !== 499 &&
          !executedServerSearch;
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

    const executedServerSearch =
      !!sharedServerToolState && sharedServerToolState.webSearchRequests > 0;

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
      onFailure(attempt.provider.id);
      if (!executedServerSearch && i < attempts.length - 1) continue;
      return errorResponse(
        502,
        `upstream provider '${attempt.provider.name}' rejected its API key (HTTP 401). Update that provider's key in the dashboard (Command Code: create one in Studio → API keys). Upstream said: ${upstreamErr.message}`,
        "authentication_error",
        meta.requestId,
      );
    }
    if (upstreamErr.retryable) onFailure(attempt.provider.id);

    const hasNext = i < attempts.length - 1;
    if (upstreamErr.retryable && hasNext && !executedServerSearch) {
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

    let status: number;
    if (upstreamErr.status === 429 || upstreamErr.status === 529) {
      status = upstreamErr.status;
    } else if (upstreamErr.status === 504) {
      status = 504;
    } else {
      status = upstreamErr.retryable ? 502 : upstreamErr.status || 502;
    }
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
    const exposureMode = getClaudeExposure();
    const hidden =
      exposureMode === "all" ? new Set<string>() : getHiddenModels();
    const attempts = await resolveAttempts(String(body?.model ?? ""), {
      hidden,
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
