import { describe, expect, test } from "bun:test";
import { timingSafeEqualString } from "../src/constant-time";

describe("timingSafeEqualString", () => {
  test("equal strings match", () => {
    expect(timingSafeEqualString("abc", "abc")).toBe(true);
    expect(timingSafeEqualString("", "")).toBe(true);
    expect(timingSafeEqualString("sk-router-123", "sk-router-123")).toBe(true);
  });

  test("different content does not match", () => {
    expect(timingSafeEqualString("abc", "abd")).toBe(false);
    expect(timingSafeEqualString("abc", "xbc")).toBe(false);
  });

  test("different lengths do not match", () => {
    expect(timingSafeEqualString("abc", "ab")).toBe(false);
    expect(timingSafeEqualString("", "a")).toBe(false);
    expect(timingSafeEqualString("short", "much-longer-value")).toBe(false);
  });
});
