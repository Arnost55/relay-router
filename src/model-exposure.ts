import { createHash } from "node:crypto";
import { getSetting, setSetting } from "./store";
import type { CatalogModel } from "./types";

/**
 * Claude Desktop's managed-profile validator rejects gateway `inferenceModels`
 * whose names contain a competitor brand token (verified against Claude Desktop
 * 19.9903.1), even when the ID also contains "claude".
 */
const COMPETITOR_BRAND_RE =
  /ark-code|astron|command-r|deepseek|doubao|gemini|gemma|glm|gpt|grok|hermes|hy3|kimi|lfm|\bling\b|llama|longcat|mimo|minimax|mistral|mixtral|moonshot|nemotron|openai|phi-|qianfan|qwen|tc-code|\bunic\b|yi-|stepfun|step-3|seed-|bytedance|hunyuan|granite|amazon\.nova|nova-|devstral|ministral|ernie|codex|arcee|trinity|abab|phi\d|\bk2\.|\bm2\.|jamba|arctic|solar|mercury|zamba|kat-coder|\bds-|dpsk/i;

export type ClaudeExposure = "off" | "all" | "selected";

const EXPOSURE_KEY = "claude_exposure";

export function getClaudeExposure(): ClaudeExposure {
  const value = getSetting<string>(EXPOSURE_KEY, "off");
  return value === "all" || value === "selected" ? value : "off";
}

export function setClaudeExposure(mode: string): ClaudeExposure {
  const value: ClaudeExposure =
    mode === "all" || mode === "selected" ? mode : "off";
  setSetting(EXPOSURE_KEY, value);
  return value;
}

/**
 * Claude Desktop/Code only lists model IDs containing "claude" or "anthropic",
 * and also drops IDs that don't match Anthropic's `[a-z0-9-]` convention (dots,
 * uppercase and colons make models silently disappear). Normalize to that shape.
 */
function normalizeId(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || "model";
}

/**
 * Whether Claude Desktop's gateway model validator accepts `id`: it must look
 * like an Anthropic model (`claude`/`anthropic` plus the `[a-z0-9-]` shape) and
 * must not contain any competitor brand token.
 */
export function isClaudeDesktopSafeModelId(id: string): boolean {
  const value = id.toLowerCase();
  if (COMPETITOR_BRAND_RE.test(value)) return false;
  return /claude|anthropic/.test(value) && /^[a-z0-9-]+$/.test(value);
}

const HAIKU_TOKENS = new Set(["haiku", "flash", "lite", "mini", "nano"]);
const OPUS_TOKENS = new Set(["opus", "pro", "max", "ultra", "reasoning"]);

function aliasTierFor(slug: string): "haiku" | "sonnet" | "opus" {
  const tokens = slug
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (tokens.some((token) => HAIKU_TOKENS.has(token))) return "haiku";
  if (tokens.some((token) => OPUS_TOKENS.has(token))) return "opus";
  return "sonnet";
}

/**
 * Public alias for a catalog slug.
 *
 * Real Claude/anthropic slugs that contain no competitor brand token keep their
 * normalized Anthropic ID (`claude-3-5-sonnet`, `anthropic-claude`). Every other
 * model — and any slug carrying a brand token such as `glm` or `deepseek` — gets
 * a brand-free `claude-<tier>--<short-hash>` alias so Claude Desktop's validator
 * keeps it. Deterministic per slug.
 */
const aliasCache = new Map<string, string>();
const ALIAS_CACHE_MAX = 4096;

export function aliasFor(slug: string): string {
  const cached = aliasCache.get(slug);
  if (cached !== undefined) return cached;

  let alias: string;
  if (/claude|anthropic/i.test(slug) && !COMPETITOR_BRAND_RE.test(slug)) {
    const normalized = normalizeId(slug);
    if (isClaudeDesktopSafeModelId(normalized)) {
      alias = normalized;
      cacheAlias(slug, alias);
      return alias;
    }
  }

  const tier = aliasTierFor(slug);
  alias = `claude-${tier}--00000000`;
  for (let salt = 0; salt < 128; salt++) {
    const input = salt === 0 ? slug : `${slug}:${salt}`;
    const token = createHash("sha256").update(input).digest("hex").slice(0, 8);
    const candidate = `claude-${tier}--${token}`;
    if (isClaudeDesktopSafeModelId(candidate)) {
      alias = candidate;
      break;
    }
  }
  cacheAlias(slug, alias);
  return alias;
}

function cacheAlias(slug: string, alias: string): void {
  if (aliasCache.size >= ALIAS_CACHE_MAX) aliasCache.clear();
  aliasCache.set(slug, alias);
}

const publicIdMapCache = new WeakMap<
  CatalogModel[],
  Map<ClaudeExposure, Map<string, string>>
>();

/**
 * Deterministic public-ID map for a catalog. Real Claude/anthropic IDs are
 * claimed first; models whose normalized aliases collide get `-2`, `-3`, …
 */
export function buildPublicIdMap(
  models: CatalogModel[],
  mode: ClaudeExposure,
): Map<string, string> {
  let byMode = publicIdMapCache.get(models);
  if (!byMode) {
    byMode = new Map();
    publicIdMapCache.set(models, byMode);
  }
  const cached = byMode.get(mode);
  if (cached) return cached;

  const map = new Map<string, string>();
  if (mode === "off") {
    for (const model of models) map.set(model.slug, model.slug);
    byMode.set(mode, map);
    return map;
  }

  const used = new Set<string>();
  const ordered = [...models].sort((a, b) => {
    const ra = /claude|anthropic/i.test(a.slug) ? 0 : 1;
    const rb = /claude|anthropic/i.test(b.slug) ? 0 : 1;
    return ra - rb || a.slug.localeCompare(b.slug);
  });

  for (const model of ordered) {
    const base = aliasFor(model.slug);
    let id = base;
    let suffix = 2;
    while (used.has(id)) id = `${base}-${suffix++}`;
    used.add(id);
    map.set(model.slug, id);
  }
  byMode.set(mode, map);
  return map;
}

export function publicIdFor(
  model: CatalogModel,
  mode: ClaudeExposure,
  ids?: Map<string, string>,
): string {
  if (mode === "off") return model.slug;
  return ids?.get(model.slug) ?? aliasFor(model.slug);
}

export function isModelExposed(
  model: CatalogModel,
  mode: ClaudeExposure,
  hidden: Set<string>,
): boolean {
  if (mode === "all") return true;
  return !hidden.has(model.slug);
}

export type AliasTier = "none" | "haiku" | "sonnet" | "opus";

const ALIAS_TIER_KEY = "claude_alias_tier";

export function getAliasTier(): AliasTier {
  const value = getSetting<string>(ALIAS_TIER_KEY, "none");
  return value === "haiku" || value === "sonnet" || value === "opus"
    ? value
    : "none";
}

export function setAliasTier(value: string): AliasTier {
  const tier: AliasTier =
    value === "haiku" || value === "sonnet" || value === "opus"
      ? value
      : "none";
  setSetting(ALIAS_TIER_KEY, tier);
  return tier;
}

export interface FamilyMetadata {
  tier?: string;
  isDefault: boolean;
}

/**
 * Claude Desktop uses `anthropic_family_tier` + `is_family_default` so sessions
 * that ask for a tier (e.g. sub-agents requesting "sonnet") resolve to a known
 * model. Real Claude models keep their detected tier; aliases can be assigned a
 * configurable tier. One model per tier is marked default (real Claude preferred).
 */
const familyMetadataCache = new WeakMap<
  CatalogModel[],
  Map<string, Map<string, FamilyMetadata>>
>();

export function buildFamilyMetadata(
  models: CatalogModel[],
  mode: ClaudeExposure,
  aliasTier: AliasTier,
): Map<string, FamilyMetadata> {
  let byKey = familyMetadataCache.get(models);
  if (!byKey) {
    byKey = new Map();
    familyMetadataCache.set(models, byKey);
  }
  const cacheKey = `${mode}:${aliasTier}`;
  const cached = byKey.get(cacheKey);
  if (cached) return cached;

  const entries = models.map((model) => {
    const own = model.familyTier;
    const tier =
      own ?? (mode !== "off" && aliasTier !== "none" ? aliasTier : undefined);
    return { model, tier, real: !!own };
  });

  const byTier = new Map<string, typeof entries>();
  for (const entry of entries) {
    if (!entry.tier) continue;
    const list = byTier.get(entry.tier) ?? [];
    list.push(entry);
    byTier.set(entry.tier, list);
  }

  const defaults = new Set<string>();
  for (const list of byTier.values()) {
    list.sort((a, b) => {
      const real = Number(b.real) - Number(a.real);
      if (real !== 0) return real;
      const latest =
        Number(b.model.slug.includes("latest")) -
        Number(a.model.slug.includes("latest"));
      if (latest !== 0) return latest;
      return a.model.slug.localeCompare(b.model.slug);
    });
    defaults.add(list[0]!.model.slug);
  }

  const out = new Map<string, FamilyMetadata>();
  for (const entry of entries) {
    out.set(entry.model.slug, {
      tier: entry.tier,
      isDefault: entry.tier ? defaults.has(entry.model.slug) : false,
    });
  }
  byKey.set(cacheKey, out);
  return out;
}

export function findModelByPublicId(
  models: CatalogModel[],
  id: string,
  mode: ClaudeExposure,
  ids?: Map<string, string>,
): CatalogModel | undefined {
  const direct = models.find((m) => m.slug === id);
  if (direct) return direct;
  const upstream = models.find((m) => m.upstreamId === id);
  if (upstream) return upstream;
  if (mode === "off") return undefined;
  const map = ids ?? buildPublicIdMap(models, mode);
  for (const [slug, publicId] of map) {
    if (publicId === id) return models.find((m) => m.slug === slug);
  }
  return undefined;
}
