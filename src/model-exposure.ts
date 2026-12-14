import { getSetting, setSetting } from "./store";
import type { CatalogModel } from "./types";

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

export function aliasFor(slug: string): string {
  const base = /claude|anthropic/i.test(slug) ? slug : `claude-${slug}`;
  return normalizeId(base);
}

/**
 * Deterministic public-ID map for a catalog. Real Claude/anthropic IDs are
 * claimed first; models whose normalized aliases collide get `-2`, `-3`, …
 */
export function buildPublicIdMap(
  models: CatalogModel[],
  mode: ClaudeExposure,
): Map<string, string> {
  const map = new Map<string, string>();
  if (mode === "off") {
    for (const model of models) map.set(model.slug, model.slug);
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
