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

/** Claude Desktop/Code only lists model IDs containing "claude" or "anthropic". */
export function aliasFor(slug: string): string {
  if (/claude|anthropic/i.test(slug)) return slug;
  return `claude-${slug.replace(/[^A-Za-z0-9._-]/g, "-")}`;
}

export function publicIdFor(model: CatalogModel, mode: ClaudeExposure): string {
  return mode === "off" ? model.slug : aliasFor(model.slug);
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
): CatalogModel | undefined {
  const direct = models.find((m) => m.slug === id);
  if (direct) return direct;
  const upstream = models.find((m) => m.upstreamId === id);
  if (upstream) return upstream;
  if (mode === "off") return undefined;
  return models.find((m) => aliasFor(m.slug) === id);
}
