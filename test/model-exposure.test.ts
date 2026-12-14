import { describe, expect, test } from "bun:test";
import {
  aliasFor,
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
    expect(aliasFor("glm-4.6")).toBe("claude-glm-4.6");
    expect(aliasFor("gpt-4o")).toBe("claude-gpt-4o");
    expect(aliasFor("claude-3-5-sonnet")).toBe("claude-3-5-sonnet");
    expect(aliasFor("anthropic-claude")).toBe("anthropic-claude");
    expect(aliasFor("beam-contributor:free")).toBe(
      "claude-beam-contributor-free",
    );
    expect(publicIdFor(model("glm-4.6"), "off")).toBe("glm-4.6");
    expect(publicIdFor(model("glm-4.6"), "all")).toBe("claude-glm-4.6");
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
    expect(findModelByPublicId(models, "claude-glm-4.6", "off")).toBeUndefined();
    expect(findModelByPublicId(models, "claude-glm-4.6", "all")?.slug).toBe(
      "glm-4.6",
    );
  });
});
