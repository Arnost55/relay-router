import { describe, expect, test } from "bun:test";
import {
  aliasFor,
  buildFamilyMetadata,
  buildPublicIdMap,
  findModelByPublicId,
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
  test("aliases non-Claude models and leaves Claude ids alone", () => {
    expect(aliasFor("glm-4.6")).toBe("claude-glm-4-6");
    expect(aliasFor("GLM-5.2")).toBe("claude-glm-5-2");
    expect(aliasFor("Kimi-K3.1-Pro")).toBe("claude-kimi-k3-1-pro");
    expect(aliasFor("gpt-4o")).toBe("claude-gpt-4o");
    expect(aliasFor("claude-3-5-sonnet")).toBe("claude-3-5-sonnet");
    expect(aliasFor("anthropic-claude")).toBe("anthropic-claude");
    expect(aliasFor("beam-contributor:free")).toBe(
      "claude-beam-contributor-free",
    );
    expect(publicIdFor(model("glm-4.6"), "off")).toBe("glm-4.6");
    expect(publicIdFor(model("glm-4.6"), "all")).toBe("claude-glm-4-6");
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
    expect(findModelByPublicId(models, "glm-4.6", "off")?.slug).toBe("glm-4.6");
    expect(findModelByPublicId(models, "z-ai/glm-4.6", "off")?.slug).toBe(
      "glm-4.6",
    );
    expect(findModelByPublicId(models, "claude-glm-4-6", "off")).toBeUndefined();
    expect(findModelByPublicId(models, "claude-glm-4-6", "all")?.slug).toBe(
      "glm-4.6",
    );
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
    ];
    const ids = buildPublicIdMap(models, "all");
    const values = [...ids.values()];
    expect(new Set(values).size).toBe(values.length);
    for (const id of values) expect(id).toMatch(/^[a-z0-9-]+$/);
    expect(ids.get("claude-3-5-sonnet")).toBe("claude-3-5-sonnet");
    expect(ids.get("3-5-sonnet")).toBe("claude-3-5-sonnet-2");
    expect(ids.get("Kimi-K3")).toBe("claude-kimi-k3");
    expect(ids.get("glm-4.6")).toMatch(/^claude-glm-4-6(-2)?$/);
    expect(ids.get("glm-4-6")).toMatch(/^claude-glm-4-6(-2)?$/);
  });
});
