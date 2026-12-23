import { describe, it, expect } from "vitest";
import { MODEL_THINKING_LEVELS, parseModelAttributes, supportsPersistentReasoning } from "../index";

describe("persistent reasoning", () => {
  const responses = "openai-responses";
  const astra = "gpt-6.3-astra";
  it("reserves the mode and accepts explicit opt-in and opt-out", () => {
    expect(MODEL_THINKING_LEVELS).toContain("persistent");
    for (const target of [null, "persistent"]) {
      const attributes = { thinkingLevelMap: { persistent: target, high: "high" } };
      expect(parseModelAttributes(JSON.stringify(attributes))).toEqual(attributes);
    }
    for (const thinkingLevelMap of [{ persistent: "max" }, { max: "persistent" }, { low: " PERSISTENT " }, { persistent: "" }]) {
      expect(() => parseModelAttributes({ thinkingLevelMap })).toThrow(/thinkingLevelMap/);
    }
  });
  it("checks model identity, effective capability and protocol independently", () => {
    for (const id of [astra, "openai/" + astra, astra + "-2026-12-10"]) {
      expect(supportsPersistentReasoning(responses, id)).toBe(true);
      expect(supportsPersistentReasoning(responses, id, { reasoning: false })).toBe(false);
      expect(supportsPersistentReasoning(responses, id, { thinkingLevelMap: { persistent: null } })).toBe(false);
    }
    for (const id of ["gpt-6.2-astra", "my-" + astra, astra + "-pro", "gateway"]) {
      expect(supportsPersistentReasoning(responses, id)).toBe(false);
    }
    const alias = { thinkingLevelMap: { persistent: "persistent" } };
    expect(supportsPersistentReasoning(responses, "gateway", alias)).toBe(true);
    for (const api of ["openai-codex-responses", "openai-completions", "anthropic-messages"]) {
      expect(supportsPersistentReasoning(api, astra, alias)).toBe(false);
    }
  });
});
