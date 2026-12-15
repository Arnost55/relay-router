import { db } from "./db";
import { decryptSecret, encryptSecret, secretHint } from "./secrets";
import type { ProviderKey } from "./types";

const LAST_USED_THROTTLE_MS = 30_000;

interface ProviderKeyRow {
  id: string;
  provider_id: string;
  label: string;
  api_key: string;
  enabled: number;
  created_at: string;
  last_used_at: string | null;
  cooldown_until: string | null;
}

const cursor = new Map<string, number>();
const lastUsedWrite = new Map<string, number>();

const KEY_CACHE_TTL_MS = 5000;
const keyRowsCache = new Map<
  string,
  { at: number; rows: ProviderKeyRow[] }
>();

/** Drop cached provider-key rows (all providers, or one provider). */
export function invalidateProviderKeyCache(providerId?: string): void {
  if (providerId === undefined) keyRowsCache.clear();
  else keyRowsCache.delete(providerId);
}

function providerKeyRows(providerId: string): ProviderKeyRow[] {
  const cached = keyRowsCache.get(providerId);
  if (cached && Date.now() - cached.at < KEY_CACHE_TTL_MS) {
    return cached.rows;
  }
  const rows = db
    .query<ProviderKeyRow, [string]>(
      "SELECT * FROM provider_keys WHERE provider_id = ? AND enabled = 1 ORDER BY created_at ASC, id ASC",
    )
    .all(providerId);
  if (keyRowsCache.size >= 500) keyRowsCache.clear();
  keyRowsCache.set(providerId, { at: Date.now(), rows });
  return rows;
}

function toPublic(row: ProviderKeyRow): ProviderKey {
  return {
    id: row.id,
    provider_id: row.provider_id,
    label: row.label,
    enabled: !!row.enabled,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    cooldown_until: row.cooldown_until,
    has_key: !!row.api_key,
    key_hint: secretHint(row.api_key),
  };
}

export function listProviderKeys(providerId: string): ProviderKey[] {
  const rows = db
    .query<ProviderKeyRow, [string]>(
      "SELECT * FROM provider_keys WHERE provider_id = ? ORDER BY created_at ASC, id ASC",
    )
    .all(providerId);
  return rows.map(toPublic);
}

export function addProviderKey(
  providerId: string,
  label: string,
  apiKey: string,
): ProviderKey {
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const cleanLabel = (label ?? "").trim() || "default";
  db.run(
    "INSERT INTO provider_keys (id, provider_id, label, api_key, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)",
    [id, providerId, cleanLabel, encryptSecret(apiKey.trim()), createdAt],
  );
  cursor.delete(providerId);
  invalidateProviderKeyCache(providerId);
  const row = db
    .query<ProviderKeyRow, [string]>("SELECT * FROM provider_keys WHERE id = ?")
    .get(id);
  return toPublic(row!);
}

export function deleteProviderKey(id: string): boolean {
  const result = db.run("DELETE FROM provider_keys WHERE id = ?", [id]);
  lastUsedWrite.delete(id);
  if (result.changes > 0) invalidateProviderKeyCache();
  return result.changes > 0;
}

function cooldownActive(row: ProviderKeyRow, now: number): boolean {
  if (!row.cooldown_until) return false;
  const until = Date.parse(row.cooldown_until);
  return Number.isFinite(until) && until > now;
}

export function pickProviderKey(
  providerId: string,
): { id: string; apiKey: string } | null {
  const rows = providerKeyRows(providerId);
  const now = Date.now();
  const usable = rows.filter((row) => !cooldownActive(row, now));
  if (!usable.length) return null;

  const index = (cursor.get(providerId) ?? 0) % usable.length;
  const chosen = usable[index]!;
  cursor.set(providerId, index + 1);

  const storedWrite = chosen.last_used_at ? Date.parse(chosen.last_used_at) : NaN;
  const lastWrite = lastUsedWrite.get(chosen.id) ?? storedWrite;
  if (!Number.isFinite(lastWrite) || now - lastWrite >= LAST_USED_THROTTLE_MS) {
    db.run("UPDATE provider_keys SET last_used_at = ? WHERE id = ?", [
      new Date(now).toISOString(),
      chosen.id,
    ]);
    lastUsedWrite.set(chosen.id, now);
  }

  return { id: chosen.id, apiKey: decryptSecret(chosen.api_key) };
}

export function markProviderKeyCooldown(id: string, ms: number): void {
  const until = new Date(Date.now() + Math.max(0, ms)).toISOString();
  db.run("UPDATE provider_keys SET cooldown_until = ? WHERE id = ?", [until, id]);
  invalidateProviderKeyCache();
}

export function resetProviderKeyCursors(): void {
  cursor.clear();
  lastUsedWrite.clear();
  invalidateProviderKeyCache();
}
