import { config } from "./config";
import { getState } from "./state";

interface Bucket {
  start: number;
  count: number;
}

const WINDOW_MS = 60_000;
const buckets = new Map<string, Bucket>();

export interface RateLimitResult {
  ok: boolean;
  retryAfter?: number;
  limit?: number;
}

/**
 * Fixed-window per-key requests-per-minute limiter. `RATE_LIMIT_RPM=0` disables
 * limiting. Master key and all client keys share the same mechanism.
 */
export function checkRateLimit(keyId: string): RateLimitResult {
  return takeToken(keyId, config.rateLimitRpm);
}

/**
 * Shared (cross-instance) variant. Falls back to the in-process limiter if the
 * shared backend is unavailable, so a state outage never blocks traffic.
 */
export async function checkRateLimitShared(keyId: string): Promise<RateLimitResult> {
  const limit = config.rateLimitRpm;
  if (!limit || limit <= 0) return { ok: true };

  try {
    const { count, ttlMs } = await getState().incrWindow(
      `ratelimit:${keyId}`,
      WINDOW_MS,
    );
    if (count <= limit) return { ok: true, limit };
    return {
      ok: false,
      retryAfter: Math.max(1, Math.ceil((ttlMs > 0 ? ttlMs : WINDOW_MS) / 1000)),
      limit,
    };
  } catch {
    return checkRateLimit(keyId);
  }
}

/** Explicit-limit variant (also used by tests). */
export function takeToken(
  keyId: string,
  limit: number,
  now = Date.now(),
): RateLimitResult {
  if (!limit || limit <= 0) return { ok: true };

  let bucket = buckets.get(keyId);
  if (!bucket || now - bucket.start >= WINDOW_MS) {
    bucket = { start: now, count: 0 };
    buckets.set(keyId, bucket);
  }

  if (bucket.count >= limit) {
    return {
      ok: false,
      retryAfter: Math.max(1, Math.ceil((bucket.start + WINDOW_MS - now) / 1000)),
      limit,
    };
  }

  bucket.count += 1;
  return { ok: true, limit };
}

/** Primarily for tests. */
export function resetRateLimits(): void {
  buckets.clear();
}

/** Periodically drop stale buckets so the map does not grow unbounded. */
export function pruneRateLimits(now = Date.now()): void {
  for (const [id, bucket] of buckets) {
    if (now - bucket.start >= WINDOW_MS) buckets.delete(id);
  }
}
