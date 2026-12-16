import { beforeEach, describe, expect, test } from "bun:test";
import {
  getRequestClassModels,
  routedModelForClass,
  setRequestClassModels,
} from "../src/routing";
import { setSetting } from "../src/store";

describe("request-class routing", () => {
  beforeEach(() => {
    // Reset through the public setter so the module cache is refreshed too.
    setRequestClassModels({});
  });

  test("no class returns the requested model unchanged", () => {
    setRequestClassModels({ compaction: "cheap-model" });
    expect(routedModelForClass("big-model", undefined)).toBe("big-model");
    expect(routedModelForClass("big-model", null)).toBe("big-model");
  });

  test("a configured class routes to its target (case-insensitive)", () => {
    setRequestClassModels({ compaction: "cheap-model" });
    expect(routedModelForClass("big-model", "compaction")).toBe("cheap-model");
    expect(routedModelForClass("big-model", "COMPACTION")).toBe("cheap-model");
  });

  test("an unconfigured or self-targeting class is a no-op", () => {
    setRequestClassModels({ auxiliary: "aux-model" });
    expect(routedModelForClass("big-model", "subagent")).toBe("big-model");
    expect(routedModelForClass("aux-model", "auxiliary")).toBe("aux-model");
  });

  test("unknown class names are dropped on write", () => {
    const saved = setRequestClassModels({
      compaction: "cheap-model",
      bogus: "should-not-save",
      main: "  spaced-model  ",
    });
    expect(saved).toEqual({ compaction: "cheap-model", main: "spaced-model" });
  });

  test("getRequestClassModels reflects what was persisted", () => {
    setRequestClassModels({ subagent: "small-model" });
    expect(getRequestClassModels()).toEqual({ subagent: "small-model" });
    // Reset the persisted setting so later suites start clean.
    setSetting("request_class_models", {});
  });
});
