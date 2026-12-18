import { config } from "./config";

export interface SharedState {
  kind: "memory" | "redis";
  getJson<T>(key: string): Promise<T | null>;
  setJson(key: string, value: unknown, ttlMs: number): Promise<void>;
  del(key: string): Promise<void>;
  incrWindow(key: string, windowMs: number): Promise<{ count: number; ttlMs: number }>;
  ping(): Promise<boolean>;
}

const DEFAULT_WINDOW_MS = 60_000;
const CALL_TIMEOUT_MS = 1_500;
const CONNECT_TIMEOUT_MS = 2_000;
const FAILURE_COOLDOWN_MS = 30_000;
const INCR_WINDOW_SCRIPT = `
local count = redis.call("INCR", KEYS[1])
local ttl = redis.call("PTTL", KEYS[1])
if ttl <= 0 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;

interface MemoryEntry {
  raw: string;
  expiresAt: number;
}

interface MemoryWindow {
  count: number;
  endsAt: number;
}

function safeStringify(value: unknown): string | null {
  try {
    const raw = JSON.stringify(value);
    return typeof raw === "string" ? raw : null;
  } catch {
    return null;
  }
}

function withTimeout<T>(task: () => Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("shared state timeout")),
      timeoutMs,
    );
    task().then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

let warnedAt = 0;

function warnOnce(err: unknown): void {
  const now = Date.now();
  if (now - warnedAt < 60_000) return;
  warnedAt = now;
  const message = err instanceof Error ? err.message : String(err);
  console.warn(
    `[state] shared backend unavailable, using per-instance memory: ${message}`,
  );
}

export class MemoryState implements SharedState {
  readonly kind = "memory" as const;

  private readonly entries = new Map<string, MemoryEntry>();
  private readonly windows = new Map<string, MemoryWindow>();

  async getJson<T>(key: string): Promise<T | null> {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return null;
    }
    try {
      return JSON.parse(entry.raw) as T;
    } catch {
      return null;
    }
  }

  async setJson(key: string, value: unknown, ttlMs: number): Promise<void> {
    const raw = safeStringify(value);
    if (raw === null) return;
    const expiresAt =
      ttlMs > 0 ? Date.now() + ttlMs : Number.POSITIVE_INFINITY;
    this.entries.set(key, { raw, expiresAt });
  }

  async del(key: string): Promise<void> {
    this.entries.delete(key);
    this.windows.delete(key);
  }

  async incrWindow(
    key: string,
    windowMs = DEFAULT_WINDOW_MS,
  ): Promise<{ count: number; ttlMs: number }> {
    const span = windowMs > 0 ? windowMs : DEFAULT_WINDOW_MS;
    const now = Date.now();
    let window = this.windows.get(key);
    if (!window || window.endsAt <= now) {
      window = { count: 0, endsAt: now + span };
      this.windows.set(key, window);
      this.prune(now);
    }
    window.count += 1;
    return {
      count: window.count,
      ttlMs: Math.max(0, window.endsAt - now),
    };
  }

  async ping(): Promise<boolean> {
    return true;
  }

  private prune(now: number): void {
    if (this.windows.size > 1_000) {
      for (const [key, window] of this.windows) {
        if (window.endsAt <= now) this.windows.delete(key);
      }
    }
    if (this.entries.size > 1_000) {
      for (const [key, entry] of this.entries) {
        if (entry.expiresAt <= now) this.entries.delete(key);
      }
    }
  }
}

function createRedisClient(url: string): Bun.RedisClient | null {
  try {
    if (typeof Bun === "undefined") return null;
    const ctor = Bun.RedisClient;
    if (typeof ctor !== "function") return null;
    return new ctor(url, {
      connectionTimeout: CONNECT_TIMEOUT_MS,
      maxRetries: 1,
      enableOfflineQueue: false,
    });
  } catch (err) {
    warnOnce(err);
    return null;
  }
}

export class RedisState implements SharedState {
  readonly kind = "redis" as const;

  private readonly fallback = new MemoryState();
  private readonly client: Bun.RedisClient | null;
  private readonly failureCooldownMs: number;
  /** While now < downUntil, fail fast to the in-memory fallback. */
  private downUntil = 0;

  constructor(
    url: string,
    options: {
      client?: Bun.RedisClient | null;
      failureCooldownMs?: number;
    } = {},
  ) {
    this.client =
      options.client !== undefined ? options.client : createRedisClient(url);
    this.failureCooldownMs = options.failureCooldownMs ?? FAILURE_COOLDOWN_MS;
  }

  async getJson<T>(key: string): Promise<T | null> {
    try {
      const raw = await this.run((client) => client.get(key));
      if (typeof raw !== "string") return null;
      return JSON.parse(raw) as T;
    } catch (err) {
      warnOnce(err);
      return this.fallback.getJson<T>(key);
    }
  }

  async setJson(key: string, value: unknown, ttlMs: number): Promise<void> {
    const raw = safeStringify(value);
    if (raw === null) return;
    try {
      await this.run(async (client) => {
        await client.set(key, raw);
        if (ttlMs > 0) await client.pexpire(key, Math.max(1, Math.round(ttlMs)));
      });
    } catch (err) {
      warnOnce(err);
      await this.fallback.setJson(key, value, ttlMs);
    }
  }

  async del(key: string): Promise<void> {
    try {
      await this.run((client) => client.del(key));
    } catch (err) {
      warnOnce(err);
    }
    await this.fallback.del(key);
  }

  async incrWindow(
    key: string,
    windowMs = DEFAULT_WINDOW_MS,
  ): Promise<{ count: number; ttlMs: number }> {
    const span = windowMs > 0 ? windowMs : DEFAULT_WINDOW_MS;
    const client = this.client;
    if (client && typeof client.eval === "function") {
      try {
        // Atomic INCR + PTTL + PEXPIRE: a key can never be left without a TTL
        // even if this process dies between commands.
        const result = await this.run((c) =>
          c.eval(INCR_WINDOW_SCRIPT, 1, key, span),
        );
        if (!Array.isArray(result) || result.length < 2) {
          throw new Error("unexpected redis reply");
        }
        const count = Number(result[0]);
        const ttlMs = Number(result[1]);
        if (!Number.isFinite(count) || !Number.isFinite(ttlMs)) {
          throw new Error("unexpected redis reply");
        }
        return { count, ttlMs: Math.max(0, ttlMs) };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // Some managed Redis/Valkey proxies block EVAL; fall back to the plain
        // command sequence instead of silently degrading to per-instance state.
        if (!/unknown command|noscript|not allowed|disabled/i.test(message)) {
          warnOnce(err);
          return this.fallback.incrWindow(key, span);
        }
      }
    }
    try {
      const raw = await this.run((c) => c.incr(key));
      const count = typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
      let ttlMs = await this.run((c) => c.pttl(key));
      if (!(ttlMs > 0)) {
        await this.run((c) => c.pexpire(key, span));
        ttlMs = span;
      } else {
        // Re-apply an expiry in case an old key was created without one.
        await this.run((c) => c.pexpire(key, Math.max(1, Math.round(ttlMs))));
      }
      return { count, ttlMs: Math.max(0, ttlMs) };
    } catch (err) {
      warnOnce(err);
      return this.fallback.incrWindow(key, span);
    }
  }

  async ping(): Promise<boolean> {
    try {
      const reply = await this.run((client) => client.ping());
      return reply === "PONG";
    } catch (err) {
      warnOnce(err);
      return false;
    }
  }

  private async run<T>(op: (client: Bun.RedisClient) => Promise<T>): Promise<T> {
    const client = this.client;
    if (!client) throw new Error("redis client unavailable");
    if (Date.now() < this.downUntil) {
      throw new Error("redis unavailable (cooldown)");
    }
    try {
      const value = await withTimeout(async () => {
        if (!client.connected) await client.connect();
        return await op(client);
      }, CALL_TIMEOUT_MS);
      this.downUntil = 0;
      return value;
    } catch (err) {
      // Short-circuit subsequent calls so one outage does not add a connect /
      // timeout stall to every inference request.
      this.downUntil = Date.now() + this.failureCooldownMs;
      throw err;
    }
  }
}

function configuredUrl(): string {
  const raw =
    process.env.REDIS_URL || process.env.VALKEY_URL || config.sharedStateUrl || "";
  return raw.trim();
}

let current: SharedState | null = null;
let currentUrl: string | null = null;

export function createMemoryState(): SharedState {
  return new MemoryState();
}

export function createState(url = configuredUrl()): SharedState {
  const trimmed = url.trim();
  if (!trimmed) return new MemoryState();
  return new RedisState(trimmed);
}

export function getState(): SharedState {
  const url = configuredUrl();
  if (current && currentUrl === url) return current;
  current = createState(url);
  currentUrl = url;
  return current;
}

export function sharedStateStatus(): {
  backend: "memory" | "redis";
  degraded: boolean;
} {
  if (!current || currentUrl === "") {
    return { backend: "memory", degraded: false };
  }
  const degraded =
    current instanceof RedisState && Date.now() < (current as any).downUntil;
  return { backend: "redis", degraded };
}

export function resetState(): void {
  current = null;
  currentUrl = null;
  warnedAt = 0;
}
