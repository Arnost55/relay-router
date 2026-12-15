import { config } from "./config";

interface Entry {
  expires: number;
  /** Pre-serialized JSON body so hits never re-serialize. */
  body: string;
  bytes: number;
}

const store = new Map<string, Entry>();
let totalBytes = 0;
let sets = 0;

/** Skip caching unusually large single responses. */
const MAX_ENTRY_BYTES = 1_000_000;

/** Stable hash of the request shape; callers include the client key id so tenants never share entries. */
export function cacheKey(parts: unknown): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(JSON.stringify(parts));
  return hasher.digest("hex");
}

export function cacheEnabled(): boolean {
  return config.responseCacheTtlMs > 0;
}

function remove(key: string): void {
  const entry = store.get(key);
  if (!entry) return;
  totalBytes -= entry.bytes;
  store.delete(key);
}

/** Returns the cached JSON body string, or null on miss/expiry. */
export function cacheGet(key: string): string | null {
  const entry = store.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expires) {
    remove(key);
    return null;
  }
  // Refresh insertion order for simple LRU-ish eviction.
  store.delete(key);
  store.set(key, entry);
  return entry.body;
}

export function cacheSet(key: string, payload: unknown): void {
  if (!cacheEnabled()) return;

  let body: string;
  try {
    const serialized = JSON.stringify(payload);
    if (typeof serialized !== "string") return;
    body = serialized;
  } catch {
    return;
  }
  const bytes = body.length;
  if (bytes > MAX_ENTRY_BYTES || bytes > config.responseCacheMaxBytes) return;

  // Sweep expired entries periodically (avoids scanning on every insert).
  if (++sets % 256 === 0) {
    const now = Date.now();
    for (const [k, entry] of store) {
      if (now > entry.expires) remove(k);
    }
  }

  if (store.has(key)) remove(key);
  store.set(key, {
    expires: Date.now() + config.responseCacheTtlMs,
    body,
    bytes,
  });
  totalBytes += bytes;

  const maxEntries = Math.max(1, config.responseCacheMaxEntries);
  while (
    store.size > maxEntries ||
    totalBytes > config.responseCacheMaxBytes
  ) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    remove(oldest);
  }
}

export function cacheClear(): void {
  store.clear();
  totalBytes = 0;
}

export function cacheStats(): {
  size: number;
  bytes: number;
  ttlMs: number;
  enabled: boolean;
} {
  return {
    size: store.size,
    bytes: totalBytes,
    ttlMs: config.responseCacheTtlMs,
    enabled: cacheEnabled(),
  };
}
