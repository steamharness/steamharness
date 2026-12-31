import { describe, it, expect } from "vitest";
import {
  claude56Defaults,
  formatContextWindowOptionInput,
  formatContextWindowTokens,
  MODEL_THINKING_LEVELS,
  offersPersistentReasoning,
  parseContextWindowOptions,
  parseContextWindowOptionsInput,
  parseContextWindowSizeInput,
  parseModelAttributes,
  persistentRejection,
  resolveModelContextWindowOptions,
  supportsPersistentReasoning,
} from "../index";

it("recognizes only the two Claude 5.6 Messages IDs", () => {
  for (const family of ["Sonnet", "Opus"]) {
    const defaults = claude56Defaults(`claude-${family.toLowerCase()}-5-6`);
    expect(defaults?.name).toBe(`Claude ${family} 5.6`);
    expect(parseModelAttributes(defaults)).toEqual(defaults);
  }
  for (const id of ["claude-sonnet-5-5", "claude-opus-5-60", "other/claude-opus-5-6", "claude-haiku-5-6"]) {
    expect(claude56Defaults(id)).toBeUndefined();
  }
});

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

describe("context window options", () => {
  it("parses, deduplicates and sorts contextWindowOptions", () => {
    expect(parseContextWindowOptions([1_000_000, 272_000, 272_000])).toEqual([272_000, 1_000_000]);
    expect(parseModelAttributes({ contextWindow: 272_000, contextWindowOptions: [1_000_000, 272_000] })).toEqual({
      contextWindow: 272_000,
      contextWindowOptions: [272_000, 1_000_000],
    });
    for (const invalid of [[], "272000", [0], [-1], [1.5], [100_000_001], Array.from({ length: 17 }, (_, i) => (i + 1) * 1000)]) {
      expect(() => parseModelAttributes({ contextWindowOptions: invalid })).toThrow(/contextWindowOptions/);
    }
  });

  it("resolves default window and selectable options consistently", () => {
    expect(resolveModelContextWindowOptions({ contextWindow: 272_000, contextWindowOptions: [1_000_000, 272_000] })).toEqual({
      defaultWindow: 272_000,
      options: [272_000, 1_000_000],
    });
    expect(resolveModelContextWindowOptions({ contextWindow: 1_000_000, contextWindowOptions: [272_000, 1_000_000] })).toEqual({
      defaultWindow: 1_000_000,
      options: [272_000, 1_000_000],
    });
    expect(resolveModelContextWindowOptions({ contextWindowOptions: [272_000, 1_000_000] })).toEqual({
      defaultWindow: 272_000,
      options: [272_000, 1_000_000],
    });
    expect(resolveModelContextWindowOptions({ contextWindow: 128_000, contextWindowOptions: [272_000, 1_000_000] })).toEqual({
      defaultWindow: 272_000,
      options: [272_000, 1_000_000],
    });
    expect(resolveModelContextWindowOptions({ contextWindow: 200_000 })).toEqual({
      defaultWindow: 200_000,
      options: [],
    });
    expect(resolveModelContextWindowOptions()).toEqual({ options: [] });
  });

  it("formats and parses human-readable context window labels", () => {
    expect(formatContextWindowTokens(272_000)).toBe("272K");
    expect(formatContextWindowTokens(1_000_000)).toBe("1M");
    expect(formatContextWindowTokens(1_048_576)).toBe("1M");
    expect(formatContextWindowTokens(131_072)).toBe("128K");
    expect(formatContextWindowTokens(1_500_000)).toBe("1.5M");
    expect(formatContextWindowTokens(512)).toBe("512");

    expect(parseContextWindowSizeInput("272K")).toBe(272_000);
    expect(parseContextWindowSizeInput("272k")).toBe(272_000);
    expect(parseContextWindowSizeInput("1M")).toBe(1_000_000);
    expect(parseContextWindowSizeInput("1.5m")).toBe(1_500_000);
    expect(parseContextWindowSizeInput("272,000")).toBe(272_000);
    expect(parseContextWindowSizeInput("0")).toBeUndefined();
    expect(parseContextWindowSizeInput("-272K")).toBeUndefined();
    expect(parseContextWindowSizeInput("abc")).toBeUndefined();

    expect(parseContextWindowOptionsInput("")).toBeUndefined();
    expect(parseContextWindowOptionsInput("272K, 1M")).toEqual([272_000, 1_000_000]);
    expect(parseContextWindowOptionsInput("1000000 / 272k")).toEqual([272_000, 1_000_000]);
    expect(parseContextWindowOptionsInput("272K, invalid")).toBeNull();
  });

  it("formats editable context window option inputs losslessly for round-trip parsing", () => {
    expect(formatContextWindowOptionInput(272_000)).toBe("272K");
    expect(formatContextWindowOptionInput(1_000_000)).toBe("1M");
    expect(formatContextWindowOptionInput(1_050_000)).toBe("1050K");
    expect(formatContextWindowOptionInput(131_072)).toBe("131072");
    expect(formatContextWindowOptionInput(1_048_576)).toBe("1048576");
    expect(formatContextWindowOptionInput(272_555)).toBe("272555");
    for (const tokens of [512, 131_072, 272_000, 272_555, 1_000_000, 1_048_576, 1_050_000]) {
      expect(parseContextWindowSizeInput(formatContextWindowOptionInput(tokens))).toBe(tokens);
    }
  });
});
