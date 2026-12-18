import { getSetting, setSetting } from "./store";

export const REQUEST_CLASSES = [
  "auxiliary",
  "compaction",
  "subagent",
  "main",
] as const;

export type RequestClass = (typeof REQUEST_CLASSES)[number];

/** Map of request class → model slug to route that class to. */
let cachedClasses: Record<string, string> | null = null;

export function getRequestClassModels(): Record<string, string> {
  if (cachedClasses) return cachedClasses;
  const raw = getSetting<Record<string, unknown>>("request_class_models", {});
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const name = key.trim().toLowerCase();
    if (!REQUEST_CLASSES.includes(name as RequestClass)) continue;
    if (typeof value === "string" && value.trim()) {
      out[name] = value.trim();
    }
  }
  cachedClasses = out;
  return out;
}

export function setRequestClassModels(
  input: Record<string, unknown>,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(input ?? {})) {
    const name = key.trim().toLowerCase();
    if (!REQUEST_CLASSES.includes(name as RequestClass)) continue;
    if (typeof value === "string" && value.trim()) {
      clean[name] = value.trim();
    }
  }
  setSetting("request_class_models", clean);
  cachedClasses = clean;
  return clean;
}

/**
 * Resolve the model to actually route for a given request class. The caller is
 * responsible for checking the routed model against visibility/allow-list rules.
 */
export function routedModelForClass(
  requested: string,
  requestClass?: string | null,
): string {
  if (!requestClass) return requested;
  const cls = String(requestClass).trim().toLowerCase();
  if (!REQUEST_CLASSES.includes(cls as RequestClass)) return requested;
  const classes = getRequestClassModels();
  if (!Object.prototype.hasOwnProperty.call(classes, cls)) return requested;
  const target = classes[cls];
  if (!target || target === requested) return requested;
  return target;
}
