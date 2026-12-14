import { getSetting, setSetting } from "./store";

/** USD per 1M tokens. */
export interface ModelPrice {
  input: number;
  output: number;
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

function sanitizePrice(value: unknown): ModelPrice | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  const input = Number(obj.input);
  const output = Number(obj.output);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  if (input < 0 || output < 0) return null;
  return { input, output };
}

let cachedOverrides: Record<string, ModelPrice> | null = null;
const globCache = new Map<string, RegExp>();

export function getPriceOverrides(): Record<string, ModelPrice> {
  if (cachedOverrides) return cachedOverrides;
  const raw = getSetting<Record<string, unknown>>("model_prices", {});
  const out: Record<string, ModelPrice> = {};
  for (const [key, value] of Object.entries(raw)) {
    const price = sanitizePrice(value);
    if (price) out[key.toLowerCase()] = price;
  }
  cachedOverrides = out;
  return out;
}

export function setPriceOverrides(map: Record<string, unknown>): Record<string, ModelPrice> {
  const clean: Record<string, ModelPrice> = {};
  for (const [key, value] of Object.entries(map ?? {})) {
    const name = key.trim().toLowerCase();
    if (!name) continue;
    const price = sanitizePrice(value);
    if (price) clean[name] = price;
  }
  setSetting("model_prices", clean);
  cachedOverrides = clean;
  globCache.clear();
  return clean;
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
  if (!name) return null;

  if (overrides[name]) return overrides[name];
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

export function computeCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  overrides?: Record<string, ModelPrice>,
): number {
  const price = priceFor(model, overrides);
  if (!price) return 0;
  return (
    (Math.max(0, inputTokens) / 1_000_000) * price.input +
    (Math.max(0, outputTokens) / 1_000_000) * price.output
  );
}
