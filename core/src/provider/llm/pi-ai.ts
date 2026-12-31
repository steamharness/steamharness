import { createModels, createProvider, type Api, type AssistantMessage, type Context, type Model, type SimpleStreamOptions, type Tool, type ToolResultMessage, type Usage } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { HarnessError } from "../../workflow/errors";
import { systemModelFailure } from "../../agent/stream-error";
import { ASTRA_63_THINKING_LEVELS, isAstra63, resolveModelContextWindowOptions } from "@steamharness/project-configuration";
import { persistentFailure, PersistentResponse, supportsPersistentModel, unsupportedPersistent, type PersistentTurn } from "../../agent/persistent-reasoning";
import type { AgentThinkingLevel } from "../../agent/effort";
import type { CreateLLMProviderOptions } from "./factory";
import { geminiApi } from "./gemini";
import { claude56Messages } from "./model-attributes";
import { modelEndpoint, startLLMProxyBridge, type ServerLLMProxyBridge } from "./openai-proxy-bridge";
import { modelRequestGeneration, readModelRequestObserver, snapshotLLMBotModelRequest, type LLMBotModelRequestSnapshot } from "./request-trace";
import type { LLMChatInput, LLMChatOutput, LLMProvider, LLMStreamChunk, LLMUsage } from "./types";

const APIS = {
  "openai-completion": { create: openAICompletionsApi, api: "openai-completions", baseUrl: "https://api.openai.com/v1" },
  "openai-responses": { create: openAIResponsesApi, api: "openai-responses", baseUrl: "https://api.openai.com/v1" },
  anthropic: { create: anthropicMessagesApi, api: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
  "google-generative-ai": { create: geminiApi, api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
} as const;
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const ZERO_USAGE: Usage = { ...ZERO_COST, totalTokens: 0, cost: { ...ZERO_COST, total: 0 } };

export interface LLMBotToolRound {
  effort?: AgentThinkingLevel;
  persistentTurn?: PersistentTurn;
  tools: Tool[];
  transcript: (AssistantMessage | ToolResultMessage)[];
}

export class PiAiLLMProvider implements LLMProvider {
  readonly name: string;
  private readonly models = createModels();
  private readonly model: Model<Api>;
  private readonly supportsTopP: boolean;

  constructor(private readonly options: CreateLLMProviderOptions & { model: string }) {
    this.name = options.type;
    const adapter = APIS[options.type];
    const attributes = options.modelAttributes;
    const claude = claude56Messages(adapter.api, options.model);
    this.supportsTopP = options.type !== "openai-responses" && !claude;
    let baseUrl = options.baseURL?.trim().replace(/\/+$/u, "") || adapter.baseUrl;
    // The Anthropic client itself adds /v1/messages.
    if (options.type === "anthropic") baseUrl = baseUrl.replace(/\/v1$/u, "");
    this.model = {
      id: options.model, name: attributes?.name ?? claude?.name ?? options.model,
      provider: "steamharness-llm", api: adapter.api, baseUrl,
      // Like Agent, send explicit strict: false for ordinary Responses tools.
      ...(adapter.api === "openai-responses" && { compat: { supportsStrictMode: true } }),
      ...(claude && { compat: claude.compat }),
      input: attributes?.input ? [...attributes.input] : ["text", "image"],
      reasoning: attributes?.reasoning ?? (!!claude || options.type === "google-generative-ai"),
      thinkingLevelMap: claude ? { ...claude.thinkingLevelMap, ...attributes?.thinkingLevelMap } : attributes?.thinkingLevelMap,
      contextWindow: options.contextWindow ?? resolveModelContextWindowOptions(attributes).defaultWindow ?? claude?.contextWindow ?? 128_000,
      maxTokens: attributes?.maxTokens ?? claude?.maxTokens ?? 4_096,
      cost: attributes?.cost ?? ZERO_COST,
    };
    this.models.setProvider(createProvider({
      id: this.model.provider, name: this.name, models: [this.model], api: adapter.create(),
      auth: { apiKey: { name: "Configured API key", resolve: async () => ({ auth: { apiKey: options.apiKey }, source: "configured" }) } },
    }));
  }

  async chat(input: LLMChatInput): Promise<LLMChatOutput> {
    const call = this.prepare(input);
    let bridge: ServerLLMProxyBridge | undefined;
    try {
      bridge = await this.startGeminiBridge(call);
      const message = await this.dispatch(call, bridge).result();
      return this.finish(message, call);
    } catch {
      throw this.failure(call);
    } finally {
      await bridge?.close();
    }
  }

  async *stream(input: LLMChatInput): AsyncIterable<LLMStreamChunk> {
    for await (const chunk of this.streamTurn(input)) {
      yield chunk.type === "finish" ? { type: "finish", finishReason: chunk.finishReason, usage: chunk.usage } : chunk;
    }
  }

  async *streamTurn(input: LLMChatInput, round?: LLMBotToolRound) {
    const call = this.prepare(input, round);
    let bridge: ServerLLMProxyBridge | undefined;
    try {
      bridge = await this.startGeminiBridge(call);
      const stream = this.dispatch(call, bridge);
      for await (const event of stream) {
        call.options.signal?.throwIfAborted();
        if (event.type === "text_delta") yield { type: "text-delta" as const, text: event.delta };
      }
      const message = await stream.result();
      call.persistent?.attach(message);
      if (call.persistent) call.state.persistentError = persistentFailure(message);
      const { finishReason, usage } = this.finish(message, call);
      yield { type: "finish" as const, finishReason, usage, message };
    } catch {
      throw this.failure(call);
    } finally {
      await bridge?.close();
    }
  }

  private startGeminiBridge(call: ReturnType<PiAiLLMProvider["prepare"]>) {
    if (this.options.type !== "google-generative-ai" || !this.options.fetch) return undefined;
    // The Google SDK owns fetch. Route callers' custom transports, including
    // the system AI credential relay, through the same scoped loopback bridge.
    return startLLMProxyBridge({
      protocol: this.options.type,
      model: call.model.id,
      targetUrl: `${call.model.baseUrl}/${modelEndpoint(this.options.type, call.model.id)}?alt=sse`,
      fetchImpl: (resource, init) => {
        const headers = new Headers(init?.headers);
        headers.set("x-goog-api-key", this.options.apiKey);
        return call.options.fetch!(resource, { ...init, headers });
      },
      signal: call.options.signal,
    });
  }

  private dispatch(call: ReturnType<PiAiLLMProvider["prepare"]>, bridge: ServerLLMProxyBridge | undefined) {
    const model = bridge ? { ...call.model, baseUrl: bridge.baseUrl } : call.model;
    const options = this.options.type === "google-generative-ai" ? {
      ...call.options, fetch: undefined, ...(bridge && { apiKey: bridge.apiKey }),
    } : call.options;
    return this.models.streamSimple(model, call.context, options);
  }

  private prepare(input: LLMChatInput, round?: LLMBotToolRound) {
    const settings = { ...this.options.defaults, ...input };
    const effort = round?.effort === "off" ? undefined : round?.effort;
    const astra = this.model.api === "openai-responses" && isAstra63(this.model.id);
    const model = !effort ? this.model : {
      ...this.model, reasoning: this.options.modelAttributes?.reasoning ?? true,
      ...(astra && {
        thinkingLevelMap: { ...ASTRA_63_THINKING_LEVELS, ...this.model.thinkingLevelMap },
        maxTokens: this.options.modelAttributes?.maxTokens ?? 128_000,
        contextWindow: this.options.contextWindow ?? resolveModelContextWindowOptions(this.options.modelAttributes).defaultWindow ?? 272_000,
      }),
    };
    if (effort === "persistent" && !supportsPersistentModel(model)) throw unsupportedPersistent();
    // The lightweight Bot keeps all tool rounds in memory for one submission.
    const persistent = effort === "persistent" ? new PersistentResponse(round?.persistentTurn) : undefined;
    const observer = readModelRequestObserver(input);
    let recorded = false;
    let generation: LLMBotModelRequestSnapshot["generation"] = {};
    const recordRequest = () => {
      if (!observer || recorded || settings.abortSignal?.aborted) return;
      recorded = true;
      try {
        const snapshot = snapshotLLMBotModelRequest(input, {
          provider: observer.provider, model: this.model.id, api: this.model.api, systemPrompt: context.systemPrompt, generation,
        }, this.options.apiKey, round);
        void Promise.resolve(observer.publish(snapshot)).catch(() => undefined);
      } catch { /* A diagnostic must not change the model call. */ }
    };
    // Tool rounds replay the same input before the existing assistant messages.
    const timestamp = round?.transcript[0]?.timestamp ?? Date.now();
    const context: Context = { systemPrompt: input.system ?? this.options.system, messages: [] };
    for (const message of input.messages ?? [{ role: "user" as const, content: input.prompt }]) {
      if (message.role === "assistant") {
        context.messages.push({ role: "assistant", content: typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content,
          api: this.model.api, model: this.model.id, provider: this.model.provider, timestamp, stopReason: "stop", usage: ZERO_USAGE });
      } else if (message.role === "system") {
        context.messages.push({ role: "system", content: message.content, timestamp });
      } else {
        const content = message.content;
        if (Array.isArray(content) && content.some(part => part.type === "image") && !this.model.input.includes("image")) {
          throw new HarnessError({ type: "input_validation", message: "The selected model does not accept images." });
        }
        context.messages.push({ role: "user", content, timestamp });
      }
    }
    if (round?.tools.length) context.tools = round.tools;
    if (round) context.messages.push(...round.transcript);
    const state: { status?: number; credentialError?: HarnessError; persistentError?: string; finished?: boolean } = {};
    const options: SimpleStreamOptions = {
      reasoning: effort === "persistent" ? undefined : effort,
      signal: settings.abortSignal, temperature: settings.temperature, maxTokens: settings.maxOutputTokens,
      maxRetries: settings.maxRetries ?? 0, timeoutMs: settings.timeout, headers: settings.headers,
      fetch: async (resource, init) => {
        state.credentialError = undefined;
        state.status = undefined;
        try {
          const pending = (this.options.fetch ?? fetch)(resource, init);
          recordRequest();
          const response = await pending;
          state.status = response.status;
          return response;
        } catch (error) {
          if (error instanceof HarnessError) state.credentialError = error;
          throw error;
        }
      },
      onProviderStreamEvent: async event => {
        if (persistent) await persistent.observe(event);
        // Some compatible Chat APIs let pi-ai synthesize a finish reason at EOF.
        // Only an explicit terminal chunk is safe to save as conversation history.
        if (this.options.type !== "openai-completion") return;
        const choices = (event as { choices?: { finish_reason?: string }[] })?.choices;
        if (choices?.some(choice => choice.finish_reason)) state.finished = true;
      },
      onPayload: async payload => {
        const body = { ...(payload as Record<string, unknown>) };
        if (this.options.type === "google-generative-ai") {
          body.config = { ...body.config as object,
            ...(settings.topP !== undefined && { topP: settings.topP }),
            ...(settings.stopSequences?.length && { stopSequences: settings.stopSequences }),
          };
        } else if (settings.topP !== undefined && this.supportsTopP) body.top_p = settings.topP;
        if (settings.stopSequences?.length && this.options.type === "anthropic") body.stop_sequences = settings.stopSequences;
        if (this.options.type === "openai-completion") {
          if (settings.stopSequences?.length) body.stop = settings.stopSequences;
          if (settings.seed !== undefined) body.seed = settings.seed;
          if (settings.presencePenalty !== undefined) body.presence_penalty = settings.presencePenalty;
          if (settings.frequencyPenalty !== undefined) body.frequency_penalty = settings.frequencyPenalty;
        }
        if (this.options.webSearch) {
          body.tools = this.options.type === "anthropic" ? [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }]
            : [{ type: "web_search", search_context_size: "medium" }];
        }
        if (persistent) await persistent.apply(body, context, model);
        if (observer) generation = modelRequestGeneration(body);
        if (this.options.type === "google-generative-ai" && !this.options.fetch) recordRequest();
        return body;
      },
    };
    return { context, model, options, state, persistent };
  }

  private finish(message: AssistantMessage, call: ReturnType<PiAiLLMProvider["prepare"]>): LLMChatOutput {
    call.options.signal?.throwIfAborted();
    if (message.stopReason !== "stop" && message.stopReason !== "length" && message.stopReason !== "toolUse") {
      const failure = systemModelFailure(message);
      if (failure && !call.options.signal?.aborted) {
        call.state.credentialError = new HarnessError({ type: "provider_call",
          message: `API error (${failure.status}): ${JSON.stringify({ code: failure.code })}`, metadata: failure });
      }
      throw this.failure(call);
    }
    if (this.options.type === "openai-completion" && !call.state.finished) throw this.failure(call);
    return {
      text: message.content.flatMap(part => part.type === "text" ? [part.text] : []).join(""),
      finishReason: message.stopReason === "toolUse" ? "tool-calls" : message.stopReason,
      usage: toLLMUsage(message.usage),
    };
  }

  private failure(call: ReturnType<PiAiLLMProvider["prepare"]>): unknown {
    if (call.options.signal?.aborted) return call.options.signal.reason;
    const { status, credentialError } = call.state;
    if (credentialError) return credentialError;
    if (call.state.persistentError) return new HarnessError({ type: "provider_call", message: call.state.persistentError });
    // SDK errors can embed an upstream response body, headers or the endpoint.
    // Keep authentication errors actionable without saving any of that material.
    const message = status === 401 || status === 403 ? `LLM authentication failed (HTTP ${status}). Check the selected AI credential.`
      : status !== undefined && status >= 400 ? `LLM request failed (HTTP ${status}).`
      : "LLM stream did not complete. Check that the selected endpoint supports streaming and try again.";
    return new HarnessError({ type: "provider_call", message, metadata: { provider: this.name, status } });
  }
}

function toLLMUsage(usage: Usage): LLMUsage {
  return {
    inputTokens: usage.input + usage.cacheRead + usage.cacheWrite, outputTokens: usage.output, totalTokens: usage.totalTokens,
    inputTokenDetails: { noCacheTokens: usage.input, cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite },
    outputTokenDetails: usage.reasoning === undefined ? {} : { reasoningTokens: usage.reasoning, textTokens: usage.output - usage.reasoning },
  };
}
