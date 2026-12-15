import { getSetting, setSetting } from "./store";

/**
 * Admin-defined request map: canonical Claude/client model name -> catalog
 * slug or upstream model id. Stored as a JSON object under one settings key.
 */
export const MODEL_REQUEST_MAP_SETTING_KEY = "model_request_map";

export const MAX_MODEL_REQUEST_MAP_ENTRIES = 2000;
const MAX_MODEL_ID_LENGTH = 256;

/** Model ids may contain dots/slashes/colons/at-signs, but no whitespace. */
const SAFE_MODEL_ID = /^[A-Za-z0-9._:/@-]+$/;

/** Keys that are unsafe as plain-object properties. */
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type ModelRequestMap = Record<string, string>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeAlias(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("model map alias must be a string");
  const alias = raw.trim();
  if (!alias) throw new Error("model map alias must not be empty");
  if (alias.length > MAX_MODEL_ID_LENGTH) {
    throw new Error(`model map alias must be at most ${MAX_MODEL_ID_LENGTH} characters`);
  }
  if (RESERVED_KEYS.has(alias) || RESERVED_KEYS.has(alias.toLowerCase())) {
    throw new Error(`model map alias '${alias}' is reserved`);
  }
  if (!SAFE_MODEL_ID.test(alias)) {
    throw new Error(`model map alias '${alias}' contains unsupported characters`);
  }
  // Case-insensitive lookup: aliases are stored lowercased.
  return alias.toLowerCase();
}

function normalizeTarget(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("model map target must be a string");
  const target = raw.trim();
  if (!target) throw new Error("model map target must not be empty");
  if (target.length > MAX_MODEL_ID_LENGTH) {
    throw new Error(`model map target must be at most ${MAX_MODEL_ID_LENGTH} characters`);
  }
  if (RESERVED_KEYS.has(target) || RESERVED_KEYS.has(target.toLowerCase())) {
    throw new Error(`model map target '${target}' is reserved`);
  }
  if (!SAFE_MODEL_ID.test(target)) {
    throw new Error(`model map target '${target}' contains unsupported characters`);
  }
  return target;
}

function normalizeEntry(key: unknown, value: unknown): { alias: string; target: string } {
  const alias = normalizeAlias(key);
  const target = normalizeTarget(value);
  return { alias, target };
}

function normalizeStored(raw: unknown): ModelRequestMap {
  if (!isPlainObject(raw)) return {};
  const out: ModelRequestMap = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= MAX_MODEL_REQUEST_MAP_ENTRIES) break;
    try {
      const { alias, target } = normalizeEntry(key, value);
      out[alias] = target;
      count += 1;
    } catch {
      /* ignore invalid stored entries */
    }
  }
  return out;
}

let cachedSource: unknown = undefined;
let cachedNormalized: ModelRequestMap = {};

function storedMap(): ModelRequestMap {
  const raw = getSetting<unknown>(MODEL_REQUEST_MAP_SETTING_KEY, {});
  if (raw === cachedSource) return cachedNormalized;
  cachedSource = raw;
  cachedNormalized = normalizeStored(raw);
  return cachedNormalized;
}

/** Return the current alias -> target map (normalized, lowercased aliases). */
export function getModelRequestMap(): ModelRequestMap {
  return { ...storedMap() };
}

/** Validate and persist the map. Throws on any invalid entry. */
export function setModelRequestMap(input: unknown): ModelRequestMap {
  if (!isPlainObject(input)) {
    throw new Error("model request map must be an object");
  }
  const entries = Object.entries(input);
  if (entries.length > MAX_MODEL_REQUEST_MAP_ENTRIES) {
    throw new Error(
      `model request map may contain at most ${MAX_MODEL_REQUEST_MAP_ENTRIES} entries`,
    );
  }
  const clean: ModelRequestMap = {};
  for (const [key, value] of entries) {
    const { alias, target } = normalizeEntry(key, value);
    clean[alias] = target;
  }
  setSetting(MODEL_REQUEST_MAP_SETTING_KEY, clean);
  cachedSource = clean;
  cachedNormalized = clean;
  return { ...clean };
}

/**
 * Resolve an alias (case-insensitively) to its mapped target, or undefined when
 * the requested name is not mapped.
 */
export function resolveModelRequestMap(alias: string): string | undefined {
  if (typeof alias !== "string") return undefined;
  const key = alias.trim().toLowerCase();
  if (!key) return undefined;
  const map = storedMap();
  if (!Object.prototype.hasOwnProperty.call(map, key)) return undefined;
  return map[key];
}
