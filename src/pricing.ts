import { getSetting, setSetting } from "./store";

/** USD per 1M tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  /**
   * Optional explicit cache prices. When absent they are estimated from the
   * input rate (Anthropic-style: reads are 10% of input, writes 125%).
   */
  cacheReadUsdPerMtok?: number;
  cacheWriteUsdPerMtok?: number;
}

/**
 * Anthropic-style cache price estimates, used when a price entry (or built-in
 * default) does not specify explicit cache rates. These are estimates only, not
 * billing-grade prices; set `cacheReadUsdPerMtok` / `cacheWriteUsdPerMtok` to
 * override them.
 */
export const CACHE_READ_INPUT_MULTIPLIER = 0.1;
export const CACHE_WRITE_INPUT_MULTIPLIER = 1.25;

/** Token counts accepted by {@link computeCost} for one request. */
export interface CostUsage {
  input?: number;
  output?: number;
  /** Normalized internal names (see stream.ts Usage). */
  cacheRead?: number;
  cacheCreation?: number;
  /** Raw Anthropic usage names, accepted for convenience. */
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/**
 * Approximate fallback prices, used only when no explicit override matches.
 * They are ballpark figures for cost *estimates* and are editable in Settings —
 * do not treat them as billing-grade.
 */
const DEFAULT_PRICES: { pattern: RegExp; input: number; output: number }[] = [
  { pattern: /claude.*opus/, input: 15, output: 75 },
  { pattern: /claude.*sonnet/, input: 3, output: 15 },
  { pattern: /claude.*haiku/, input: 0.8, output: 4 },
  { pattern: /gpt-4o/, input: 2.5, output: 10 },
  { pattern: /gpt-4\.1/, input: 2, output: 8 },
  { pattern: /gpt-5/, input: 1.25, output: 10 },
  { pattern: /glm/, input: 0.6, output: 2.2 },
  { pattern: /kimi/, input: 0.6, output: 2.5 },
  { pattern: /deepseek/, input: 0.27, output: 1.1 },
  { pattern: /qwen/, input: 0.4, output: 1.2 },
  { pattern: /gemini/, input: 0.3, output: 2.5 },
  { pattern: /grok/, input: 2, output: 10 },
  { pattern: /llama/, input: 0.2, output: 0.6 },
  { pattern: /mistral/, input: 0.4, output: 1.2 },
  { pattern: /minimax/, input: 0.3, output: 1.2 },
];

function optionalRate(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate < 0) return undefined;
  return rate;
}

function sanitizePrice(value: unknown): ModelPrice | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  const input = Number(obj.input);
  const output = Number(obj.output);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  if (input < 0 || output < 0) return null;
  const price: ModelPrice = { input, output };
  // Canonical names plus snake_case aliases accepted from stored/legacy JSON.
  const cacheRead = optionalRate(
    obj.cacheReadUsdPerMtok ?? obj.cache_read_usd_per_mtok,
  );
  const cacheWrite = optionalRate(
    obj.cacheWriteUsdPerMtok ?? obj.cache_write_usd_per_mtok,
  );
  if (cacheRead !== undefined) price.cacheReadUsdPerMtok = cacheRead;
  if (cacheWrite !== undefined) price.cacheWriteUsdPerMtok = cacheWrite;
  return price;
}

let cachedOverrides: Record<string, ModelPrice> | null = null;
const globCache = new Map<string, RegExp>();

export function getPriceOverrides(): Record<string, ModelPrice> {
  if (cachedOverrides) return cachedOverrides;
  const raw = getSetting<Record<string, unknown>>("model_prices", {});
  const out: Record<string, ModelPrice> = {};
  for (const [key, value] of Object.entries(raw)) {
    const name = key.trim().toLowerCase();
    if (!name || isDangerousKey(name)) continue;
    const price = sanitizePrice(value);
    if (price) out[name] = price;
  }
  cachedOverrides = out;
  return out;
}

export function setPriceOverrides(map: Record<string, unknown>): Record<string, ModelPrice> {
  const clean: Record<string, ModelPrice> = {};
  for (const [key, value] of Object.entries(map ?? {})) {
    const name = key.trim().toLowerCase();
    if (!name || isDangerousKey(name)) continue;
    const price = sanitizePrice(value);
    if (price) clean[name] = price;
  }
  setSetting("model_prices", clean);
  cachedOverrides = clean;
  globCache.clear();
  return clean;
}

function isDangerousKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function globMatches(pattern: string, value: string): boolean {
  let regex = globCache.get(pattern);
  if (!regex) {
    regex = new RegExp(
      "^" +
        pattern
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*/g, ".*") +
        "$",
    );
    globCache.set(pattern, regex);
  }
  return regex.test(value);
}

export function priceFor(
  model: string,
  overrides: Record<string, ModelPrice> = getPriceOverrides(),
): ModelPrice | null {
  const name = String(model || "").toLowerCase();
  if (!name || isDangerousKey(name)) return null;

  if (Object.prototype.hasOwnProperty.call(overrides, name)) {
    return overrides[name] ?? null;
  }
  for (const [pattern, price] of Object.entries(overrides)) {
    if (pattern.includes("*") && globMatches(pattern, name)) return price;
  }

  for (const entry of DEFAULT_PRICES) {
    if (entry.pattern.test(name)) {
      return { input: entry.input, output: entry.output };
    }
  }
  return null;
}

function tokenCount(value: unknown): number {
  const count = Number(value);
  return Number.isFinite(count) ? Math.max(0, count) : 0;
}

/** Effective cache rates for a price entry (explicit value or estimate). */
export function cacheRatesFor(price: ModelPrice): {
  read: number;
  write: number;
} {
  return {
    read:
      price.cacheReadUsdPerMtok ??
      price.input * CACHE_READ_INPUT_MULTIPLIER,
    write:
      price.cacheWriteUsdPerMtok ??
      price.input * CACHE_WRITE_INPUT_MULTIPLIER,
  };
}

/**
 * Compute request cost in USD.
 *
 * Accepts either positional token counts (backward compatible) or a usage
 * object with normalized (`cacheRead`/`cacheCreation`) or raw Anthropic
 * (`cache_read_input_tokens`/`cache_creation_input_tokens`) cache token names.
 * Anthropic reports cache tokens separately from `input_tokens`, so they are
 * priced additively and never double-counted as regular input.
 */
export function computeCost(
  model: string,
  usageOrInput: number | CostUsage,
  outputOrOverrides?: number | Record<string, ModelPrice>,
  overridesOrCacheRead?: Record<string, ModelPrice> | number,
  cacheReadTokens?: number,
  cacheWriteTokens?: number,
): number {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let overrides: Record<string, ModelPrice> | undefined;

  if (typeof usageOrInput === "number") {
    inputTokens = usageOrInput;
    outputTokens =
      typeof outputOrOverrides === "number" ? outputOrOverrides : 0;
    if (
      overridesOrCacheRead &&
      typeof overridesOrCacheRead === "object"
    ) {
      overrides = overridesOrCacheRead;
      cacheRead = cacheReadTokens ?? 0;
      cacheWrite = cacheWriteTokens ?? 0;
    } else {
      if (typeof overridesOrCacheRead === "number") {
        cacheRead = overridesOrCacheRead;
      }
      cacheWrite = cacheReadTokens ?? 0;
    }
  } else {
    const usage = usageOrInput ?? {};
    inputTokens = usage.input ?? usage.input_tokens ?? 0;
    outputTokens = usage.output ?? usage.output_tokens ?? 0;
    cacheRead =
      usage.cacheRead ?? usage.cache_read_input_tokens ?? 0;
    cacheWrite =
      usage.cacheCreation ?? usage.cache_creation_input_tokens ?? 0;
    if (outputOrOverrides && typeof outputOrOverrides === "object") {
      overrides = outputOrOverrides;
    }
  }

  const price = priceFor(model, overrides);
  if (!price) return 0;
  const cacheRates = cacheRatesFor(price);
  return (
    (tokenCount(inputTokens) / 1_000_000) * price.input +
    (tokenCount(outputTokens) / 1_000_000) * price.output +
    (tokenCount(cacheRead) / 1_000_000) * cacheRates.read +
    (tokenCount(cacheWrite) / 1_000_000) * cacheRates.write
  );
}
