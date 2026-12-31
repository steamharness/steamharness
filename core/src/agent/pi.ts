import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Context,
  Model,
  MutableModels,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { getConfig, currentConfigurationValues } from "../configuration";
import { ASTRA_63_THINKING_LEVELS, isAstra63, resolveModelContextWindowOptions, supportsPersistentReasoning, validThinkingLevelTarget } from "@steamharness/project-configuration";
import { supportsPersistentModel, unsupportedPersistent } from "./persistent-reasoning";
import type { AgentThinkingLevel } from "./effort";
import type { AgentModelAttributes } from "./types";
import type { TypeboxLike } from "./tools";
import { HarnessError } from "../workflow/errors";
import { claude56Messages } from "../provider/llm/model-attributes";
import { withAgentProviderTools, resolveAgentWebSearch } from "./web-search";
import { createAssistantErrorMessage, normalizeAssistantError, observeProviderThrottle } from "./stream-error";
import { AGENT_PROVIDER_MAX_RETRIES, providerRetryDelay, waitBeforeRetry } from "./provider-retry";
export { AGENT_PROVIDER_MAX_RETRIES, waitBeforeRetry } from "./provider-retry";

/**
 * How many times a turn that ran out of output tokens is continued.
 *
 * Deliberately its own, much smaller budget, and deliberately not ten.
 *
 * A drop is transient — the same request may simply work — so the connection
 * budget is sized to ride out a proxy restart. An output limit is not: the
 * request is fine and the model will stop at the same place again. Continuing
 * still makes progress, because the answer keeps what it already wrote and
 * needs less room to finish, which is exactly why the manual "继续" worked —
 * one continuation is too few for that.
 *
 * Two is enough to tell "it nearly finished" from "the limit itself is wrong".
 * Spending ten continuations and ten backoffs against a cap that will never fit
 * would re-send the whole context ten times to reach the same cut, and the
 * message after the second one says which of the two happened.
 */
export const AGENT_OUTPUT_LIMIT_MAX_RETRIES = 2;

type PiAiModule = typeof import("@earendil-works/pi-ai");
type PiAllProvidersModule = typeof import("@earendil-works/pi-ai/providers/all");

/** Stream function pi's `Agent` expects; aliased so callers stay SDK-typed. */
export type PiStreamFn = (model: Model<Api>, context: Context, options?: SimpleStreamOptions) =>
  AssistantMessageEventStream | Promise<AssistantMessageEventStream>;

/**
 * The SDK is a hard dependency but is imported on demand: `steamharness` is
 * loaded by the CLI, Desktop and Server at startup, and none of them should
 * pay for the provider catalog until a run actually creates an agent.
 */
let aiModule: Promise<PiAiModule> | undefined;
let allProvidersModule: Promise<PiAllProvidersModule> | undefined;

export function loadPiAi(): Promise<PiAiModule> {
  aiModule ??= import("@earendil-works/pi-ai");
  return aiModule;
}

/**
 * The TypeBox runtime pi carries, for callers that build tools of their own.
 *
 * A project cannot import the SDK — it travels inside this package's `dist` —
 * so anything a project calls has to resolve the runtime rather than ask for
 * it. The load is memoized, so resolving it repeatedly is free.
 */
export async function loadTypebox(): Promise<TypeboxLike> {
  return (await loadPiAi()).Type as unknown as TypeboxLike;
}

function loadPiAllProviders(): Promise<PiAllProvidersModule> {
  allProvidersModule ??= import("@earendil-works/pi-ai/providers/all");
  return allProvidersModule;
}

/** Provider authentication reads only the configuration captured for this run. */
async function loadBuiltinModels(): Promise<MutableModels> {
  const providers = await loadPiAllProviders();
  const config = structuredClone(currentConfigurationValues());
  return providers.builtinModels({ authContext: {
    env: async key => typeof config[key] === "string" ? config[key] as string : undefined,
    fileExists: async () => false,
  } });
}

/** `api` id for models this package registers against a caller-supplied endpoint. */
const CUSTOM_API_ID = "steamharness-custom";

export const DEFAULT_AGENT_PROVIDER = "anthropic";
export const DEFAULT_AGENT_MAX_TOKENS = 8_192;

/**
 * Context windows for models reached through a caller-supplied endpoint.
 *
 * A custom provider is absent from pi's catalog, so the model advertises no
 * window and the composer's "used / total" row would divide by a made-up
 * number. These prefixes mirror the values the gateway publishes in its own
 * model manifest, the same table the built-in OpenCode project keeps.
 */
const AGENT_MODEL_CONTEXT_WINDOWS: ReadonlyArray<readonly [string, number]> = [
  ["gpt-6-astra", 1_050_000],
  ["gpt-5.6-", 872_000],
  ["deepseek-", 1_000_000],
  ["grok-build-", 256_000],
  ["grok-", 500_000],
  ["claude-", 200_000],
];

export const DEFAULT_AGENT_CONTEXT_WINDOW = 272_000;

export function resolveAgentModelContextWindow(modelId: unknown): number {
  const id = typeof modelId === "string" ? modelId.trim().toLowerCase() : "";
  if (id === "") {
    return DEFAULT_AGENT_CONTEXT_WINDOW;
  }

  // Credential model ids may be namespaced ("vendor/family/model"), so a
  // family prefix is matched against both the whole id and its last segment.
  const candidates = [id, id.slice(id.lastIndexOf("/") + 1)];
  for (const [prefix, limit] of AGENT_MODEL_CONTEXT_WINDOWS) {
    if (candidates.some((candidate) => candidate.startsWith(prefix))) {
      return limit;
    }
  }

  return DEFAULT_AGENT_CONTEXT_WINDOW;
}

/**
 * Wire protocol for a caller-supplied endpoint. The host's AI bridge speaks
 * exactly one of these, so the agent is told which rather than inferring it
 * from the provider id.
 */
export type AgentApiKind = "anthropic-messages" | "openai-responses" | "openai-completions" | "google-generative-ai";

export interface PiRuntimeOptions {
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKind?: AgentApiKind;
  webSearch?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  /** Collection to resolve against. Tests pass one holding a faux provider. */
  models?: MutableModels;
  /** Already-resolved model; skips the catalog lookup entirely. */
  resolvedModel?: Model<Api>;
  /**
   * What the caller knows about the model behind `baseUrl`.
   *
   * Model records from the catalogue keep their own attributes. The search
   * capability also controls native tools for catalogue models.
   */
  modelAttributes?: AgentModelAttributes;
}

export interface PiRuntime {
  /** TypeBox runtime, handed to the tool factories. */
  Type: unknown;
  /** The collection the stream function belongs to; compaction reuses it. */
  models: MutableModels;
  streamFn: PiStreamFn;
  model: Model<Api>;
  providerId: string;
  modelId: string;
  /** Levels the resolved model accepts, `off` first. */
  supportedThinkingLevels: AgentThinkingLevel[];
  clampThinkingLevel(level: AgentThinkingLevel): AgentThinkingLevel;
}

/**
 * Resolves a provider/model pair into a ready-to-stream pi runtime.
 *
 * Built-in providers come from pi's generated catalog. Anything the catalog
 * cannot answer — a self-hosted gateway, a model id it has never heard of — is
 * registered as a custom provider pointed at `baseUrl`, so one code path
 * serves both.
 */
export async function createPiRuntime(options: PiRuntimeOptions): Promise<PiRuntime> {
  const ai = await loadPiAi();

  const providerId = normalizeId(options.provider) ?? options.resolvedModel?.provider ?? DEFAULT_AGENT_PROVIDER;
  const modelId = normalizeId(options.model);
  const catalog = options.models ?? await loadBuiltinModels();
  let models = catalog;

  let model = options.resolvedModel ??
    (modelId === undefined || options.baseUrl !== undefined
      ? undefined
      : catalog.getModel(providerId, modelId));

  if (model === undefined) {
    if (modelId === undefined) {
      throw new HarnessError({
        type: "input_validation",
        message: `Agent model is required for provider "${providerId}".`,
        metadata: { provider: providerId },
      });
    }
    // Only use a built-in endpoint for known IDs missing from the bundled catalogue.
    if (!options.models && options.baseUrl === undefined && providerId === "openai" && !modelId.includes("/") && isAstra63(modelId)
      && (!options.apiKind || options.apiKind === "openai-responses")) {
      options = { ...options, baseUrl: catalog.getProvider(providerId)?.baseUrl, apiKind: "openai-responses" };
    }
    if (!options.models && options.baseUrl === undefined && providerId === "anthropic" &&
      claude56Messages(options.apiKind ?? "anthropic-messages", modelId)) {
      options = { ...options, baseUrl: catalog.getProvider(providerId)?.baseUrl, apiKind: "anthropic-messages" };
    }
    if (options.baseUrl === undefined) {
      // A model the catalog does not know and no endpoint to reach it on is a
      // typo, not a provider we can synthesize. Failing here beats registering
      // an empty-baseUrl provider whose first request fails confusingly.
      throw new HarnessError({
        type: "input_validation",
        message: `Agent model "${modelId}" is unknown for provider "${providerId}". Pass a baseUrl to use a custom endpoint.`,
        metadata: { provider: providerId, model: modelId },
      });
    }
    model = createCustomModel(providerId, modelId, options);
    // A caller that handed us a collection keeps it: that collection is how a
    // test or an embedding host registers the provider it wants used. Anything
    // else gets a collection of its own rather than registering into the
    // process-wide catalog, where the provider id is the key: two runs on the
    // same id would overwrite each other's endpoint and credentials, and a
    // custom endpoint registered under a built-in provider id (say
    // "anthropic") would displace the real catalog for every other run.
    if (options.models === undefined) {
      models = ai.createModels();
    }
    models.setProvider(await createCustomProvider(ai, providerId, model, options));
  }

  const apiKind = model.api === CUSTOM_API_ID
    ? options.apiKind ?? (providerId === "anthropic" ? "anthropic-messages" : "openai-completions")
    : model.api;
  const webSearch = resolveAgentWebSearch(apiKind, options.webSearch, options.modelAttributes?.webSearch);
  models = withAgentProviderTools(ai, models, { model, apiKind, enabled: webSearch });

  return {
    Type: ai.Type,
    models,
    streamFn: createRetryingStreamFn(ai, models, options.apiKey, options.modelAttributes?.toolCalling !== false),
    model,
    providerId,
    modelId: model.id,
    supportedThinkingLevels: readSupportedThinkingLevels(ai, model),
    clampThinkingLevel(level) {
      if (level === "persistent") {
        if (!supportsPersistentModel(model)) throw unsupportedPersistent();
        return level;
      }
      return ai.clampThinkingLevel(model, level);
    },
  };
}

/**
 * `models.streamSimple` with a retry budget this wrapper spends itself.
 *
 * Keep pi's own retries disabled: setup, iteration and result retrieval share
 * a single budget, including throttled requests with a provider deadline.
 *
 * A retry is only safe while no content has been produced: once a token reached
 * the consumer, pi's agent loop holds half an answer for this call, and
 * replaying the request would leave both versions in the transcript. A failure
 * after that point is returned to the durable runtime for continuation.
 */
function createRetryingStreamFn(ai: PiAiModule, models: MutableModels, apiKey: string | undefined, toolCalling: boolean): PiStreamFn {
  const streamFn = async (
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions,
  ) => {
    const requestOptions: SimpleStreamOptions = { ...options, ...(apiKey === undefined ? {} : { apiKey }), maxRetries: 0 };
    const budget = options?.maxRetries ?? AGENT_PROVIDER_MAX_RETRIES;
    const requestContext = ai.normalizeContext(toolCalling ? context : { ...context, tools: undefined });
    const stream = ai.createAssistantMessageEventStream();
    void pumpAssistantStream({
      models,
      model,
      context: requestContext,
      requestOptions,
      stream,
      budget,
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    });
    return stream;
  };

  return streamFn as PiStreamFn;
}

interface AssistantStreamPumpOptions {
  models: MutableModels;
  model: Model<Api>;
  context: Context;
  requestOptions: SimpleStreamOptions;
  /** The stream the consumer is reading; this wrapper owns its lifecycle. */
  stream: AssistantMessageEventStream;
  /** Retries this call may still spend; every attempt after the first costs one. */
  budget: number;
  signal?: AbortSignal;
}

/**
 * Forwards one assistant stream, re-issuing the request while that is safe.
 *
 * Every path ends with a terminal event: the consumer resolves its final
 * assistant message from one, and a stream that just stops would leave it
 * waiting forever.
 */
async function pumpAssistantStream(options: AssistantStreamPumpOptions): Promise<void> {
  const { models, model, context, requestOptions, stream, budget, signal } = options;
  // What the consumer has already been told about this call. `start` alone does
  // not count as content — the adapters push it as soon as the response headers
  // land, so a stream that dies before its first token leaves the consumer with
  // an empty partial message and nothing else, which is replayable. That
  // message has to stay the one the consumer sees, so a replayed attempt does
  // not announce a second start: pi's loop would push a second partial message
  // into the transcript beside the first.
  let startSent = false;
  let contentSent = false;
  // The last partial the consumer was shown. A stream that stops without a
  // verdict is reported as an error, and this is what keeps the text already on
  // the user's screen (and the tokens already billed) attached to it.
  let lastPartial: AssistantMessage | undefined;

  for (let attempt = 0; ; attempt += 1) {
    let message: AssistantMessage | undefined;
    const observed = observeProviderThrottle(model.api, requestOptions);
    try {
      signal?.throwIfAborted();
      const attemptStream = models.streamSimple(model, context, observed.options);
      for await (const event of attemptStream) {
        if (event.type === "done" || event.type === "error") {
          message = event.type === "done" ? event.message : event.error;
          break;
        }
        lastPartial = event.partial;
        if (event.type === "start") {
          if (startSent) continue;
          startSent = true;
        } else contentSent = true;
        stream.push(event);
      }
      // An adapter may supply only end(result). Never await an unset result:
      // end() alone otherwise strands the consumer indefinitely.
      message ??= await Promise.race([attemptStream.result(), Promise.resolve(undefined)])
        ?? createAssistantErrorMessage(model, `The model stream ended without a terminal event (${model.provider}).`, signal, lastPartial);
      message = normalizeAssistantError(message, signal);
    } catch (cause) {
      // This includes both iterator/result failures and construction failures on
      // subsequent attempts. Always settle a terminal event or spend one retry.
      message = normalizeAssistantError(message ?? createAssistantErrorMessage(model, cause, signal, lastPartial), signal);
    }
    if (message.stopReason !== "error" && message.stopReason !== "aborted") {
      stream.push({ type: "done", reason: message.stopReason as "stop" | "length" | "toolUse" | "deferred", message });
      stream.end(message); return;
    }
    const failure = { ...message, ...observed.hint };
    const delay = contentSent || attempt >= budget || message.stopReason === "aborted" || signal?.aborted
      ? false : providerRetryDelay(failure, attempt + 1);
    if (delay === false) {
      stream.push({ type: "error", reason: message.stopReason, error: failure });
      stream.end(failure); return;
    }

    if (!(await waitBeforeRetry(attempt + 1, signal, undefined, delay))) {
      stream.push({
        type: "error",
        reason: "aborted",
        error: { ...message, stopReason: "aborted", errorMessage: "Request aborted" },
      });
      stream.end();
      return;
    }

  }
}

/**
 * The model record for a caller-supplied endpoint.
 *
 * Anything the caller told us about the model wins over the defaults below.
 * Without that the runtime would be describing a model it has never seen:
 * `reasoning: true`, images accepted, zero cost, and a window off a name-prefix
 * table — which is how a model with a 1M window ended up divided by 272k.
 * An explicit `contextWindow`/`maxTokens` option outranks the attributes,
 * because that is the per-run override the caller passed on purpose.
 */
function createCustomModel(
  providerId: string,
  modelId: string,
  options: PiRuntimeOptions,
): Model<Api> {
  const attributes = options.modelAttributes;
  const astra = options.apiKind === "openai-responses" && isAstra63(modelId);
  const claude = claude56Messages(options.apiKind ?? (providerId === "anthropic" ? "anthropic-messages" : "openai-completions"), modelId);
  const thinkingLevelMap = { ...(astra && ASTRA_63_THINKING_LEVELS), ...claude?.thinkingLevelMap, ...attributes?.thinkingLevelMap };
  for (const [level, target] of Object.entries(thinkingLevelMap)) {
    if (level !== "persistent" && target !== undefined && !validThinkingLevelTarget(level, target)) {
      throw new HarnessError({ type: "input_validation", message: "Choose Persistent directly instead of mapping a fixed effort to it." });
    }
  }
  if (!supportsPersistentReasoning(options.apiKind ?? "", modelId, attributes)) delete thinkingLevelMap.persistent;
  const input = attributes?.input === undefined ? ["text", "image"] as const : attributes.input;
  const modalities = attributes?.vision === false
    ? input.filter(modality => modality !== "image")
    : attributes?.vision === true ? [...new Set([...input, "image" as const])] : [...input];

  return {
    id: modelId,
    name: attributes?.name ?? claude?.name ?? modelId,
    api: options.apiKind === "google-generative-ai" ? options.apiKind : CUSTOM_API_ID,
    provider: providerId,
    baseUrl: options.baseUrl ?? "",
    // Have pi send strict: false for ordinary functions. Omitting strict lets
    // Responses make optional fields (including mutually exclusive ones) required.
    ...(options.apiKind === "openai-responses" && { compat: { supportsStrictMode: true } }),
    ...(claude && { compat: claude.compat }),
    reasoning: attributes?.reasoning ?? true,
    input: modalities.length ? modalities : ["text"],
    cost: attributes?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: options.contextWindow ?? resolveModelContextWindowOptions(attributes).defaultWindow ?? claude?.contextWindow ?? resolveAgentModelContextWindow(modelId),
    maxTokens: options.maxTokens ?? attributes?.maxTokens ?? claude?.maxTokens ?? (astra ? 128_000 : DEFAULT_AGENT_MAX_TOKENS),
    ...(Object.keys(thinkingLevelMap).length > 0 && { thinkingLevelMap }),
  };
}

async function createCustomProvider(
  ai: PiAiModule,
  providerId: string,
  model: Model<Api>,
  options: PiRuntimeOptions,
) {
  const api = await createApiAdapter(options.apiKind ?? (providerId === "anthropic"
    ? "anthropic-messages"
    : "openai-completions"));

  const apiKey = options.apiKey ?? readProviderConfigApiKey(providerId, options.apiKind);

  return ai.createProvider({
    id: providerId,
    name: providerId,
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    auth: {
      apiKey: {
        name: `${providerId} API key`,
        resolve: async () =>
          apiKey === undefined ? undefined : { auth: { apiKey }, source: "configured api key" },
      },
    },
    models: [model],
    api,
  });
}

async function createApiAdapter(kind: AgentApiKind) {
  if (kind === "google-generative-ai") {
    return (await import("../provider/llm/gemini")).geminiApi();
  }
  if (kind === "anthropic-messages") {
    return (await import("@earendil-works/pi-ai/api/anthropic-messages.lazy")).anthropicMessagesApi();
  }
  if (kind === "openai-responses") {
    return (await import("@earendil-works/pi-ai/api/openai-responses.lazy")).openAIResponsesApi();
  }
  return (await import("@earendil-works/pi-ai/api/openai-completions.lazy")).openAICompletionsApi();
}

function readSupportedThinkingLevels(ai: PiAiModule, model: Model<Api>): AgentThinkingLevel[] {
  const levels = ai.getSupportedThinkingLevels(model) as AgentThinkingLevel[];
  if (supportsPersistentModel(model)) levels.push("persistent");
  return levels.length === 0 ? ["off"] : levels;
}

export function readProviderConfigApiKey(providerId: string, apiKind?: AgentApiKind): string | undefined {
  const candidates = apiKind === "google-generative-ai"
    ? ["GEMINI_API_KEY"]
    : providerId === "anthropic"
      ? ["ANTHROPIC_API_KEY", "PI_ANTHROPIC_API_KEY", "PI_API_KEY"]
      : ["OPENAI_API_KEY", "PI_OPENAI_API_KEY", "PI_API_KEY"];

  for (const name of candidates) {
    const value = getConfig(name);
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
  }

  return undefined;
}

function normalizeId(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim();
  return normalized === "" ? undefined : normalized;
}

