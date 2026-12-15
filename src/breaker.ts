import { config } from "./config";

export type BreakerState = "closed" | "open" | "half-open";

export interface BreakerSnapshot {
  id: string;
  state: BreakerState;
  failures: number;
  openUntil: number;
}

interface BreakerEntry {
  state: BreakerState;
  failures: number;
  openUntil: number;
  /** Start of the in-flight half-open probe (0 when none). */
  probeAt: number;
  /** Timestamp of the most recent recorded failure (0 when none). */
  lastFailureAt: number;
}

/** Failures older than this no longer count toward the open threshold. */
export const FAILURE_DECAY_MS = 60_000;

const breakers = new Map<string, BreakerEntry>();

function entryFor(id: string): BreakerEntry {
  const existing = breakers.get(id);
  if (existing) return existing;
  const fresh: BreakerEntry = {
    state: "closed",
    failures: 0,
    openUntil: 0,
    probeAt: 0,
    lastFailureAt: 0,
  };
  breakers.set(id, fresh);
  return fresh;
}

/** True when the provider may be dispatched to right now. */
export function canAttempt(id: string): boolean {
  const entry = entryFor(id);
  const now = Date.now();
  if (entry.state === "closed") return true;
  if (entry.state === "open") {
    if (now < entry.openUntil) return false;
    entry.state = "half-open";
    entry.probeAt = now;
    return true;
  }
  // Half-open: one probe at a time, but never wedge if a probe never reports.
  if (entry.probeAt && now - entry.probeAt < config.breakerCooldownMs) {
    return false;
  }
  entry.probeAt = now;
  return true;
}

export function onSuccess(id: string): void {
  const entry = entryFor(id);
  entry.state = "closed";
  entry.failures = 0;
  entry.openUntil = 0;
  entry.probeAt = 0;
  entry.lastFailureAt = 0;
}

export function onFailure(id: string): void {
  const entry = entryFor(id);
  const now = Date.now();
  const threshold = Math.max(1, Math.floor(config.breakerFailureThreshold));
  // Old failures decay so sporadic errors spread over hours do not
  // accumulate into an eventual open breaker.
  if (entry.lastFailureAt && now - entry.lastFailureAt > FAILURE_DECAY_MS) {
    entry.failures = 0;
  }
  entry.failures += 1;
  entry.lastFailureAt = now;
  entry.probeAt = 0;
  if (
    entry.state === "half-open" ||
    entry.state === "open" ||
    entry.failures >= threshold
  ) {
    entry.state = "open";
    entry.openUntil = now + config.breakerCooldownMs;
  }
}

export function breakerSnapshot(): BreakerSnapshot[] {
  const now = Date.now();
  return [...breakers.entries()].map(([id, entry]) => ({
    id,
    state:
      entry.state === "open" && now >= entry.openUntil
        ? "half-open"
        : entry.state,
    failures: entry.failures,
    openUntil: entry.openUntil,
  }));
}

export function resetBreakers(): void {
  breakers.clear();
}
