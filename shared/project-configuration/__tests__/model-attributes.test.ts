import { describe, it, expect } from "vitest";
import { MODEL_THINKING_LEVELS, offersPersistentReasoning, parseModelAttributes, persistentRejection, supportsPersistentReasoning } from "../index";

describe("persistent reasoning", () => {
  const responses = "openai-responses";
  const astra = "gpt-6.3-astra";
  it("recognizes only a confirmed clock or experimental parameter rejection", () => {
    expect(persistentRejection(400, { message: "Unsupported tool type: clock" })).toBe("PERSISTENT_CLOCK_UNSUPPORTED");
    expect(persistentRejection(400, { message: "Unknown tool type: 'clock'." })).toBe("PERSISTENT_CLOCK_UNSUPPORTED");
    expect(persistentRejection(400, { code: "unknown_parameter", param: "reasoning.experimental.persistent" })).toBe("PERSISTENT_REASONING_UNSUPPORTED");
    expect(persistentRejection(400, { param: "reasoning.effort", message: "Invalid value: 'disabled'." })).toBe("PERSISTENT_REASONING_UNSUPPORTED");
    expect(persistentRejection(400, { param: "reasoning.effort", message: "Invalid value: 'low'." })).toBeUndefined();
    expect(persistentRejection(400, { message: "Unsupported tool type: clockwork" })).toBeUndefined();
    expect(persistentRejection(400, { message: "Model rejected clock." })).toBeUndefined();
    expect(persistentRejection(403, { message: "Unsupported tool type: clock" })).toBeUndefined();
    expect(persistentRejection(429, { code: "PERSISTENT_CLOCK_UNSUPPORTED" })).toBeUndefined();
  });
  it("keeps an unverified system route separate from an explicitly selected custom endpoint", () => {
    const model = { source: "system" as const, model: astra };
    expect(offersPersistentReasoning(model)).toBe(false);
    expect(offersPersistentReasoning(model, { thinkingLevelMap: { max: "max" } })).toBe(false);
    expect(offersPersistentReasoning(model, { thinkingLevelMap: { persistent: "persistent" } })).toBe(true);
    expect(offersPersistentReasoning(model, { thinkingLevelMap: { persistent: "codex" } })).toBe(true);
    expect(offersPersistentReasoning(model, { reasoning: false, thinkingLevelMap: { persistent: "codex" } })).toBe(false);
    expect(offersPersistentReasoning(model, { reasoning: false, thinkingLevelMap: { persistent: "persistent" } })).toBe(false);
    expect(offersPersistentReasoning({ ...model, source: "third-party", apiKind: responses })).toBe(true);
  });
  it("reserves the mode and accepts explicit opt-in and opt-out", () => {
    expect(MODEL_THINKING_LEVELS).toContain("persistent");
    for (const target of [null, "persistent", "codex"]) {
      const attributes = { thinkingLevelMap: { persistent: target, high: "high" } };
      expect(parseModelAttributes(JSON.stringify(attributes))).toEqual(attributes);
    }
    for (const thinkingLevelMap of [{ persistent: "max" }, { max: "persistent" }, { low: " PERSISTENT " }, { persistent: "" },
      { persistent: "disabled" }, { high: " CoDeX " }, { max: "disabled" }]) {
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
    const compatibility = { thinkingLevelMap: { persistent: "codex" } };
    expect(supportsPersistentReasoning(responses, "gateway", compatibility)).toBe(true);
    for (const api of ["openai-codex-responses", "openai-completions", "anthropic-messages"]) {
      expect(supportsPersistentReasoning(api, astra, alias)).toBe(false);
      expect(supportsPersistentReasoning(api, astra, compatibility)).toBe(false);
    }
  });
});
