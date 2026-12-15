import { describe, expect, test } from "bun:test";
import {
  aliasFor,
  buildFamilyMetadata,
  buildPublicIdMap,
  findModelByPublicId,
  isClaudeDesktopSafeModelId,
  isModelExposed,
  publicIdFor,
} from "../src/model-exposure";
import type { CatalogModel } from "../src/types";

function model(slug: string, upstreamId = slug): CatalogModel {
  return {
    slug,
    upstreamId,
    providerId: "p1",
    providerName: "P",
    displayName: slug,
    createdAt: "2024-01-01T00:00:00.000Z",
  };
}

describe("model exposure", () => {
  test("aliases non-Claude models safely and leaves real Claude ids alone", () => {
    const glm = aliasFor("glm-4.6");
    expect(glm).toMatch(/^claude-sonnet--[a-z0-9]+$/);
    expect(glm).not.toContain("glm");
    expect(isClaudeDesktopSafeModelId(glm)).toBe(true);

    // Deterministic per slug.
    expect(aliasFor("glm-4.6")).toBe(glm);

    // Tier inference from slug tokens.
    expect(aliasFor("deepseek-v4-flash")).toMatch(/^claude-haiku--[a-z0-9]+$/);
    expect(aliasFor("Kimi-K3.1-Pro")).toMatch(/^claude-opus--[a-z0-9]+$/);
    expect(aliasFor("gpt-4o")).toMatch(/^claude-sonnet--[a-z0-9]+$/);
    expect(aliasFor("GLM-5.2")).toMatch(/^claude-sonnet--[a-z0-9]+$/);

    for (const slug of [
      "glm-4.6",
      "GLM-5.2",
      "Kimi-K3.1-Pro",
      "gpt-4o",
      "beam-contributor:free",
    ]) {
      const alias = aliasFor(slug);
      expect(alias).toMatch(/^claude-/);
      expect(alias).toMatch(/^[a-z0-9-]+$/);
      expect(alias).not.toBe(slug.toLowerCase().replace(/[^a-z0-9-]+/g, "-"));
      expect(isClaudeDesktopSafeModelId(alias)).toBe(true);
      for (const brand of ["glm", "kimi", "gpt", "deepseek", "qwen", "gemini"]) {
        expect(alias).not.toContain(brand);
      }
    }

    // Slugs without a claude/anthropic token are aliased, not left as-is.
    expect(aliasFor("beam-contributor:free")).toMatch(
      /^claude-sonnet--[a-z0-9]{8}$/,
    );

    // Real Claude/anthropic IDs without brand tokens stay unchanged.
    expect(aliasFor("claude-3-5-sonnet")).toBe("claude-3-5-sonnet");
    expect(aliasFor("claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
    expect(aliasFor("anthropic-claude")).toBe("anthropic-claude");

    // Slugs that contain a brand token are hashed even with a claude prefix.
    expect(isClaudeDesktopSafeModelId("claude-glm-4-6")).toBe(false);
    expect(aliasFor("claude-glm-4-6")).not.toContain("glm");
    expect(isClaudeDesktopSafeModelId(aliasFor("claude-glm-4-6"))).toBe(true);

    expect(publicIdFor(model("glm-4.6"), "off")).toBe("glm-4.6");
    expect(publicIdFor(model("glm-4.6"), "all")).toBe(aliasFor("glm-4.6"));
    expect(aliasFor("glm-4.6")).toMatch(/^[a-z0-9-]+$/);
  });

  test("selection respects visibility while all ignores it", () => {
    const hidden = new Set(["glm-4.6"]);
    expect(isModelExposed(model("glm-4.6"), "selected", hidden)).toBe(false);
    expect(isModelExposed(model("glm-4.6"), "off", hidden)).toBe(false);
    expect(isModelExposed(model("glm-4.6"), "all", hidden)).toBe(true);
  });

  test("resolves slugs, upstream ids, and aliases", () => {
    const models = [model("glm-4.6", "z-ai/glm-4.6"), model("gpt-4o")];
    const alias = aliasFor("glm-4.6");
    expect(findModelByPublicId(models, "glm-4.6", "off")?.slug).toBe("glm-4.6");
    expect(findModelByPublicId(models, "z-ai/glm-4.6", "off")?.slug).toBe(
      "glm-4.6",
    );
    expect(findModelByPublicId(models, alias, "off")).toBeUndefined();
    expect(findModelByPublicId(models, alias, "all")?.slug).toBe("glm-4.6");
  });

  test("assigns alias tiers while preferring real Claude defaults", () => {
    const real: CatalogModel = {
      ...model("claude-sonnet-mock"),
      familyTier: "sonnet",
    };
    const alias = model("glm-4.6");

    const sameTier = buildFamilyMetadata([real, alias], "all", "sonnet");
    expect(sameTier.get("glm-4.6")?.tier).toBe("sonnet");
    expect(sameTier.get("claude-sonnet-mock")?.isDefault).toBe(true);
    expect(sameTier.get("glm-4.6")?.isDefault).toBe(false);

    const opus = buildFamilyMetadata([real, alias], "all", "opus");
    expect(opus.get("glm-4.6")?.tier).toBe("opus");
    expect(opus.get("glm-4.6")?.isDefault).toBe(true);

    const off = buildFamilyMetadata([alias], "off", "sonnet");
    expect(off.get("glm-4.6")?.tier).toBeUndefined();
    expect(off.get("glm-4.6")?.isDefault).toBe(false);
  });

  test("builds unique, Anthropic-safe ids", () => {
    const models = [
      model("glm-4.6"),
      model("glm-4-6"),
      model("claude-3-5-sonnet"),
      model("3-5-sonnet"),
      model("Kimi-K3"),
      model("claude-sonnet-4-6"),
      model("CLAUDE-sonnet-4-6"),
    ];
    const ids = buildPublicIdMap(models, "all");
    const values = [...ids.values()];
    expect(new Set(values).size).toBe(values.length);
    for (const id of values) {
      expect(id).toMatch(/^[a-z0-9-]+$/);
      expect(isClaudeDesktopSafeModelId(id)).toBe(true);
    }
    expect(ids.get("claude-3-5-sonnet")).toBe("claude-3-5-sonnet");
    expect(ids.get("3-5-sonnet")).toBe(aliasFor("3-5-sonnet"));
    expect(ids.get("3-5-sonnet")).not.toBe("claude-3-5-sonnet");
    expect(ids.get("Kimi-K3")).toBe(aliasFor("Kimi-K3"));
    expect(ids.get("glm-4.6")).toBe(aliasFor("glm-4.6"));
    expect(ids.get("glm-4-6")).toBe(aliasFor("glm-4-6"));
    expect(ids.get("glm-4.6")).not.toBe(ids.get("glm-4-6"));

    // Slugs that normalize to the same real-Claude ID still collide safely.
    const collided = [
      ids.get("claude-sonnet-4-6"),
      ids.get("CLAUDE-sonnet-4-6"),
    ].sort();
    expect(collided).toEqual(["claude-sonnet-4-6", "claude-sonnet-4-6-2"]);
  });
});
