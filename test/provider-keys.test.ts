import { describe, expect, test } from "bun:test";
import { db } from "../src/db";
import {
  addProviderKey,
  deleteProviderKey,
  listProviderKeys,
  markProviderKeyCooldown,
  pickProviderKey,
  resetProviderKeyCursors,
} from "../src/provider-keys";

function freshProviderId(tag: string): string {
  return `test-${tag}-${crypto.randomUUID()}`;
}

describe("provider key pool", () => {
  test("add and list hide plaintext and expose only a hint", () => {
    resetProviderKeyCursors();
    const providerId = freshProviderId("list");
    const created = addProviderKey(providerId, "primary", "sk-secret-abcd");

    expect(created.label).toBe("primary");
    expect(created.has_key).toBe(true);
    expect(created.key_hint).toBe("••••abcd");
    expect(created.key_hint).not.toContain("secret");
    expect(created).not.toHaveProperty("api_key");

    const rows = listProviderKeys(providerId);
    expect(rows.length).toBe(1);
    expect(rows[0]!.id).toBe(created.id);
    expect(JSON.stringify(rows)).not.toContain("sk-secret-abcd");
  });

  test("stores the key encrypted at rest", () => {
    const providerId = freshProviderId("enc");
    const created = addProviderKey(providerId, "enc", "sk-plain-text");
    const row = db
      .query<{ api_key: string }, [string]>(
        "SELECT api_key FROM provider_keys WHERE id = ?",
      )
      .get(created.id);
    expect(row?.api_key.startsWith("enc:v1:")).toBe(true);
  });

  test("pick round-robins across enabled keys", () => {
    resetProviderKeyCursors();
    const providerId = freshProviderId("rr");
    const a = addProviderKey(providerId, "a", "sk-aaaa");
    const b = addProviderKey(providerId, "b", "sk-bbbb");
    const order = listProviderKeys(providerId).map((k) => k.id);
    expect(order.length).toBe(2);
    expect([a.id, b.id].sort()).toEqual([...order].sort());

    const picks = [0, 1, 2, 3].map(() => pickProviderKey(providerId));
    const ids = picks.map((p) => p?.id);
    expect(ids[0]).toBe(order[0]);
    expect(ids[1]).toBe(order[1]);
    expect(ids[2]).toBe(order[0]);
    expect(ids[3]).toBe(order[1]);

    const used = listProviderKeys(providerId).filter((k) => k.last_used_at);
    expect(used.length).toBeGreaterThan(0);
  });

  test("cooldown skips a key and an expired cooldown restores it", () => {
    resetProviderKeyCursors();
    const providerId = freshProviderId("cooldown");
    addProviderKey(providerId, "a", "sk-aaaa");
    addProviderKey(providerId, "b", "sk-bbbb");
    const order = listProviderKeys(providerId).map((k) => k.id);

    const first = pickProviderKey(providerId);
    const second = pickProviderKey(providerId);
    expect(new Set([first?.id, second?.id])).toEqual(new Set(order));

    markProviderKeyCooldown(order[0]!, 60_000);
    const cooled = pickProviderKey(providerId);
    expect(cooled?.id).toBe(order[1]);

    markProviderKeyCooldown(order[0]!, -1_000);
    const restored = [pickProviderKey(providerId), pickProviderKey(providerId)].map(
      (p) => p?.id,
    );
    expect(restored).toContain(order[0]);
  });

  test("decrypts the picked key", () => {
    const providerId = freshProviderId("pick-key");
    addProviderKey(providerId, "only", "sk-round-trip-1234");
    resetProviderKeyCursors();
    const picked = pickProviderKey(providerId);
    expect(picked?.apiKey).toBe("sk-round-trip-1234");
  });

  test("delete removes a key and empties the pool", () => {
    const providerId = freshProviderId("delete");
    const created = addProviderKey(providerId, "tmp", "sk-tmp");
    expect(deleteProviderKey(created.id)).toBe(true);
    expect(deleteProviderKey(created.id)).toBe(false);
    expect(listProviderKeys(providerId)).toEqual([]);
    expect(pickProviderKey(providerId)).toBeNull();
  });

  test("cooldown_until is reflected in the public row", () => {
    const providerId = freshProviderId("cooldown-row");
    const created = addProviderKey(providerId, "c", "sk-cccc");
    markProviderKeyCooldown(created.id, 60_000);
    const row = listProviderKeys(providerId)[0]!;
    expect(row.cooldown_until).not.toBeNull();
    expect(Date.parse(row.cooldown_until!)).toBeGreaterThan(Date.now());
  });
});
