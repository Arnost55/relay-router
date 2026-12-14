import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  decryptSecret,
  encryptSecret,
  encryptionEnabled,
  isEncrypted,
  secretHint,
} from "../src/secrets";

const originalKey = process.env.ROUTER_ENCRYPTION_KEY;

beforeEach(() => {
  process.env.ROUTER_ENCRYPTION_KEY = "test-encryption-key";
});

afterEach(() => {
  if (originalKey === undefined) delete process.env.ROUTER_ENCRYPTION_KEY;
  else process.env.ROUTER_ENCRYPTION_KEY = originalKey;
});

describe("secrets", () => {
  test("encrypts and decrypts provider keys with AES-256-GCM", () => {
    const plain = "sk-secret-1234";
    const encrypted = encryptSecret(plain);

    expect(encryptionEnabled()).toBe(true);
    expect(encrypted).not.toBe(plain);
    expect(isEncrypted(encrypted)).toBe(true);
    expect(decryptSecret(encrypted)).toBe(plain);
    expect(secretHint(encrypted)).toBe("••••1234");
    expect(decryptSecret(plain)).toBe(plain);
  });

  test("passes plaintext through when no key is configured", () => {
    delete process.env.ROUTER_ENCRYPTION_KEY;
    expect(encryptionEnabled()).toBe(false);
    expect(encryptSecret("sk-plain")).toBe("sk-plain");
    expect(decryptSecret("sk-plain")).toBe("sk-plain");
  });

  test("random IVs produce different ciphertext for the same plaintext", () => {
    const a = encryptSecret("same-plaintext");
    const b = encryptSecret("same-plaintext");
    expect(a).not.toBe(b);
    expect(decryptSecret(a)).toBe("same-plaintext");
    expect(decryptSecret(b)).toBe("same-plaintext");
  });
});
