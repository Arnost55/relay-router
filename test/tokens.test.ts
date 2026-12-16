import { describe, expect, test } from "bun:test";
import { estimateTokens } from "../src/tokens";

describe("estimateTokens", () => {
  test("empty input has only the fixed overhead", () => {
    expect(estimateTokens({})).toBe(8);
  });

  test("string system prompt and message content are counted", () => {
    const body = {
      system: "12345678", // 8 chars -> 2 tokens
      messages: [{ role: "user", content: "12345678" }], // 2 tokens + 4 overhead
    };
    // ceil(16/4)=4 chars tokens + 4 message overhead + 8 fixed = 16
    expect(estimateTokens(body)).toBe(16);
  });

  test("image blocks add a fixed token cost", () => {
    const withImage = {
      messages: [
        {
          role: "user",
          content: [{ type: "image", source: { type: "base64", data: "" } }],
        },
      ],
    };
    // 300 image tokens + 4 overhead + 8 fixed
    expect(estimateTokens(withImage)).toBe(312);
  });

  test("tools contribute their serialized length", () => {
    const tools = [{ name: "t", description: "1234" }];
    const serialized = JSON.stringify(tools).length;
    const body = { tools };
    expect(estimateTokens(body)).toBe(Math.ceil(serialized / 4) + 8);
  });

  test("is never negative", () => {
    expect(estimateTokens({ messages: [] })).toBeGreaterThanOrEqual(0);
  });
});
