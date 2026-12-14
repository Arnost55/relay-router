import { config } from "./config";

let active = 0;

/** Reserve an in-flight slot. Unlimited (limit <= 0) always succeeds. */
export function tryAcquire(): boolean {
  const limit = config.maxConcurrentRequests;
  if (limit <= 0) return true;
  if (active >= limit) return false;
  active += 1;
  return true;
}

export function release(): void {
  if (config.maxConcurrentRequests <= 0) return;
  if (active > 0) active -= 1;
}

export function inFlight(): number {
  return active;
}

export function resetConcurrency(): void {
  active = 0;
}
