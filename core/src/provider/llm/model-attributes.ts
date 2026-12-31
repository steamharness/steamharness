import { claude56Defaults, isAstra63 } from "@steamharness/project-configuration";
import type { AgentModelAttributes } from "../../agent/types";
import type { ServerLLMModelDetails } from "./server";

/** Pi needs explicit adaptive thinking for Messages models outside its catalogue. */
export function claude56Messages(api: string, model: string) {
  const defaults = api === "anthropic-messages" ? claude56Defaults(model) : undefined;
  return defaults && { ...defaults, compat: { forceAdaptiveThinking: true, supportsTemperature: false } };
}

export function toAgentModelAttributes(details: ServerLLMModelDetails | undefined, model = details?.id): AgentModelAttributes | undefined {
  // The default for a direct Astra connection must not enable a system
  // gateway that did not advertise a Persistent transport.
  const astra = model && isAstra63(model);
  if (!details) return astra ? { thinkingLevelMap: { persistent: null } } : undefined;
  const { reasoning, input, contextWindow, contextWindowOptions, maxTokens, cost, thinkingLevelMap } = details;
  const modalities = input?.filter(value => value === "text" || value === "image");
  return {
    webSearch: details.capabilities.webSearch,
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(modalities?.length ? { input: modalities } : {}),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(contextWindowOptions?.length ? { contextWindowOptions: [...contextWindowOptions] } : {}),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(cost === undefined ? {} : { cost: { ...cost, ...(cost.longContext && { longContext: { ...cost.longContext } }) } }),
    ...(thinkingLevelMap || astra ? { thinkingLevelMap: { ...(astra && { persistent: null }), ...thinkingLevelMap } } : {}),
  };
}

/** Per-run overrides cannot enable an endpoint feature or replace its protocol. */
export function mergeModelAttributes(endpoint?: AgentModelAttributes, overrides?: AgentModelAttributes): AgentModelAttributes | undefined {
  if (!endpoint || !overrides) return endpoint ?? overrides;
  const persistent = endpoint.thinkingLevelMap?.persistent;
  return {
    ...endpoint, ...overrides,
    ...(endpoint.webSearch === undefined ? {} : { webSearch: endpoint.webSearch }),
    ...(persistent === undefined ? {} : { thinkingLevelMap: {
      ...endpoint.thinkingLevelMap, ...overrides.thinkingLevelMap,
      persistent: endpoint.reasoning === false || overrides.thinkingLevelMap?.persistent === null ? null : persistent,
    } }),
  };
}
