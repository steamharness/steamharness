import { clampThinkingLevel } from "@earendil-works/pi-ai";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";

export function geminiApi(): ReturnType<typeof googleGenerativeAIApi> {
  const api = googleGenerativeAIApi();
  return {
    ...api,
    streamSimple(model, context, options) {
      if (!model.reasoning || !/^gemini-4-(neon|carbon)$/u.test(model.id)) {
        return api.streamSimple(model, context, options);
      }

      // Pi 1.2 detects Gemini 3 IDs for discrete thinking levels. These models
      // also take thinkingLevel. Supply it before the Google SDK serializes.
      const effort = clampThinkingLevel(model, options?.reasoning ?? "off");
      const configured = model.thinkingLevelMap?.[effort]?.toUpperCase();
      const level = configured === "LOW" || configured === "MEDIUM" || configured === "HIGH" ? configured
        : effort === "medium" ? "MEDIUM" : effort === "high" || effort === "xhigh" || effort === "max" ? "HIGH" : "LOW";
      return api.streamSimple(model, context, {
        ...options,
        reasoning: undefined,
        async onPayload(payload, resolved) {
          const request = payload as { config: Record<string, unknown> };
          request.config.thinkingConfig = { thinkingLevel: level, includeThoughts: effort !== "off" };
          return (await options?.onPayload?.(request, resolved)) ?? request;
        },
      });
    },
  };
}
