import { setTimeout as sleep } from "node:timers/promises";
import { MODEL_THINKING_LEVELS as THINKING_LEVELS, parseContextWindowOptions, readModelCost, validThinkingLevelTarget, type LongContextPricing } from "@steamharness/project-configuration";
import { currentPlatformConnections, type PlatformConnection } from "../../platform-connections";
import { HarnessError } from "../../workflow/errors";
import { toAgentModelAttributes } from "./model-attributes";
import { readRetryAfterMs } from "./retry-after";
import { createLLMProvider, LLM_PROVIDER_TYPES, type LLMProviderType } from "./factory";
import {
  startLLMProxyBridge,
  modelEndpoint,
  startOpenAIProxyBridge,
  type ServerLLMProxyBridge,
  type ServerOpenAIProxyBridge,
} from "./openai-proxy-bridge";
import type { LLMCallSettings, LLMProvider } from "./types";

export type {
  ServerLLMProxyBridge,
  ServerOpenAIProxyBridge,
} from "./openai-proxy-bridge";

const CREDENTIAL_REFRESH_WINDOW_MS = 60_000;
const CATALOG_CACHE_TTL_MS = 30_000;
const CATALOG_REFRESH_TIMEOUT_MS = 120_000;
const CATALOG_ATTEMPT_TIMEOUT_MS = 15_000;
const RETRYABLE_CATALOG_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
type ServerLLMSupportedProviderType = Extract<
  LLMProviderType,
  "openai-responses" | "anthropic" | "google-generative-ai"
>;

export interface ServerLLMCredential {
  readonly id: string;
  readonly name: string;
  readonly platform: string;
  readonly providerType: LLMProviderType;
  readonly protocols?: readonly LLMProviderType[];
  readonly models: readonly string[];
  readonly modelDetails: readonly ServerLLMModelDetails[];
  readonly defaultModelId: string | null;
  createProvider(options: {
    model: string;
    protocol?: LLMProviderType;
    system?: string;
    defaults?: LLMCallSettings;
    webSearch?: boolean;
    contextWindow?: number;
  }): LLMProvider;
  startOpenAIProxyBridge(options?: {
    signal?: AbortSignal;
  }): Promise<ServerOpenAIProxyBridge>;
  startLLMProxyBridge(options?: {
    signal?: AbortSignal;
    protocol?: LLMProviderType;
    model?: string;
  }): Promise<ServerLLMProxyBridge>;
}

export interface ServerLLMModelCapabilities {
  readonly vision: boolean;
  readonly webSearch: boolean;
  readonly reasoning: boolean;
  readonly toolCalling: boolean;
}

/**
 * Per-million-token prices the Server publishes for a model.
 *
 * Only ever a hint: a run that never prices a call keeps working with the
 * fields absent.
 */
export interface ServerLLMModelCost {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly longContext?: LongContextPricing;
}

/**
 * What the Server's model catalogue knows about one model.
 *
 * `capabilities` is the four-boolean summary every consumer already reads.
 * Everything below it is the model's attribute record, which the Server
 * resolves from its own catalogue and lets an administrator edit; a Server
 * that predates the catalogue omits all of it and the runtime falls back to
 * its own defaults.
 */
export interface ServerLLMModelDetails {
  readonly id: string;
  readonly name: string;
  readonly capabilities: ServerLLMModelCapabilities;
  /**
   * The catalogue's own answer, present only when it matched this model.
   *
   * Distinct from `capabilities.reasoning`, which is the display summary and
   * reads `false` for a model nobody recognizes. An absent field means "not
   * known", which is what keeps the runtime's default in place.
   */
  readonly reasoning?: boolean;
  /** Modalities the model accepts; `image` is what makes a run send pictures. */
  readonly input?: readonly string[];
  readonly contextWindow?: number;
  readonly contextWindowOptions?: readonly number[];
  readonly maxTokens?: number;
  readonly cost?: ServerLLMModelCost;
  /** pi thinking level → the value sent upstream, `null` when unsupported. */
  readonly thinkingLevelMap?: Readonly<Record<string, string | null>>;
}

export interface GetServerLLMCredentialsOptions {
  signal?: AbortSignal;
  /** Explicit AI service connection. Never pass project credentials here. */
  connection?: PlatformConnection;
  /** Refresh model metadata even when this process has a recent catalogue. */
  fresh?: boolean;
}

interface ServerLLMCredentialRecord {
  id: string;
  name: string;
  platform: string;
  providerType: ServerLLMSupportedProviderType;
  protocols?: LLMProviderType[];
  models: string[];
  modelDetails: ServerLLMModelDetails[];
  defaultModelId?: string | null;
  proxyPath: string;
  credentialToken: string;
  expiresAt: string;
}

interface ServerLLMCredentialCatalog {
  credentials: ServerLLMCredentialRecord[];
  warnings?: Array<{
    id: string;
    name: string;
    code: string;
  }>;
  fetchedAt: string;
}

interface ApiResponse<T> {
  errCode: number;
  errMessage: string;
  data?: T;
  steamHarnessI18n?: SteamHarnessI18nDescriptor;
}

interface SteamHarnessI18nDescriptor {
  namespace: "common";
  key: string;
  values?: Record<string, unknown>;
}

interface ServerLLMConnection {
  serverUrl: string;
  token: string;
}

let activeManager: { connection: ServerLLMConnection; fetchImpl: typeof fetch; manager: ServerLLMCredentialManager } | undefined;

/** Requires a Server connection to the system AI service. Does not perform interactive login. */
export async function getServerLLMCredentials(
  options: GetServerLLMCredentialsOptions = {},
): Promise<ServerLLMCredential[]> {
  options.signal?.throwIfAborted();
  const connection = resolveServerLLMConnection(options.connection);
  if (!activeManager || activeManager.fetchImpl !== fetch ||
    activeManager.connection.serverUrl !== connection.serverUrl || activeManager.connection.token !== connection.token) {
    activeManager = { connection, fetchImpl: fetch, manager: new ServerLLMCredentialManager(connection) };
  }
  return activeManager.manager.list(options.signal, options.fresh);
}

class ServerLLMCredentialManager {
  private catalog?: ServerLLMCredentialCatalog;
  private reading?: {
    controller: AbortController;
    result: Promise<ServerLLMCredentialCatalog>;
    unavailable: Promise<void>;
    waiters: number;
    fresh: boolean;
  };
  private fetchedAt = 0;
  private catalogSequence = 0;
  private appliedSequence = 0;

  constructor(
    private readonly connection: ServerLLMConnection,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async list(signal?: AbortSignal, fresh = false): Promise<ServerLLMCredential[]> {
    const cached = this.catalog;
    const catalog = !fresh && cached && this.now() - this.fetchedAt < CATALOG_CACHE_TTL_MS &&
      cached.credentials.every(record => readExpiry(record.expiresAt) - this.now() > CREDENTIAL_REFRESH_WINDOW_MS)
      ? cached : await this.refresh(signal, fresh ? undefined : cached, undefined, fresh);
    if (catalog.credentials.length === 0) {
      throw new HarnessError({
        type: "input_validation",
        message: "This account has no available server AI credentials. Configure the private AI service before using system AI.",
        metadata: {
          warnings: catalog.warnings?.map((warning) => warning.code) ?? [],
          steamHarnessI18n: createI18nDescriptor("serverAiCredentialsUnavailable"),
        },
      });
    }
    return catalog.credentials.map((record) => this.createCredential(record));
  }

  private createCredential(record: ServerLLMCredentialRecord): ServerLLMCredential {
    const models = Object.freeze([...record.models]);
    const modelDetails = Object.freeze(record.modelDetails.map((detail) => Object.freeze({
      ...detail,
      capabilities: Object.freeze({ ...detail.capabilities }),
    })));
    const modelDetailsById = new Map(modelDetails.map((detail) => [detail.id, detail]));
    // Honor the Server-resolved default model only when it actually exists
    // in the credential's available model list; otherwise fall back to null
    // so the host can apply its own priority chain. The lookup matches the
    // Server's rule case-insensitively and returns the credential's own
    // spelling, so a default that passed Server validation is never dropped
    // here just because the two sides disagree on case.
    const defaultModelId = readDefaultModelId(record.defaultModelId, models);
    const protocols = Object.freeze(record.protocols ?? [record.providerType]);
    const selectProtocol = (protocol: LLMProviderType = record.providerType) => {
      if (!protocols.includes(protocol)) throw new HarnessError({ type: 'input_validation', message: `Unsupported system AI protocol: ${protocol}` });
      return protocol;
    };
    const proxyBase = joinServerUrl(this.connection.serverUrl, record.proxyPath).replace(/\/+$/, "");
    return Object.freeze({
      id: record.id,
      name: record.name,
      platform: record.platform,
      providerType: record.providerType,
      ...(record.protocols && { protocols }),
      models,
      modelDetails,
      defaultModelId,
      createProvider: (options: {
        model: string;
        protocol?: LLMProviderType;
        system?: string;
        defaults?: LLMCallSettings;
        webSearch?: boolean;
        contextWindow?: number;
      }) => {
        const model = options.model.trim();
        if (!models.includes(model)) {
          throw new HarnessError({
            type: "input_validation",
            message: `Model "${options.model}" does not belong to AI configuration "${record.name}".`,
            metadata: {
              credentialId: record.id,
              model: options.model,
              steamHarnessI18n: createI18nDescriptor("serverAiModelNotInConfiguration", {
                model: options.model,
                configuration: record.name,
              }),
            },
          });
        }
        if (options.webSearch && !modelDetailsById.get(model)?.capabilities.webSearch) {
          throw new HarnessError({
            type: "input_validation",
            message: `Model "${model}" does not support web search.`,
            metadata: {
              credentialId: record.id,
              model,
              steamHarnessI18n: createI18nDescriptor("serverAiModelWebSearchUnsupported", { model }),
            },
          });
        }
        const protocol = selectProtocol(options.protocol);
        const attributes = toAgentModelAttributes(modelDetailsById.get(model), model);
        const modelAttributes = options.contextWindow === undefined ? attributes
          : { ...attributes, contextWindow: options.contextWindow };
        return createLLMProvider({
          type: protocol,
          apiKey: "steamharness-server-proxy",
          baseURL: proxyBase,
          model,
          system: options.system,
          defaults: options.defaults,
          webSearch: options.webSearch,
          modelAttributes,
          fetch: this.createCredentialFetch(record.id, protocol, protocol === 'google-generative-ai' ? undefined
            : `${proxyBase}/${modelEndpoint(protocol)}`),
        });
      },
      startOpenAIProxyBridge: async (options: { signal?: AbortSignal } = {}) => {
        if (!protocols.includes('openai-responses')) {
          throw new HarnessError({
            type: "input_validation",
            message: `AI configuration "${record.name}" does not support the OpenAI Responses proxy bridge.`,
            metadata: {
              credentialId: record.id,
              providerType: record.providerType,
              steamHarnessI18n: createI18nDescriptor("serverAiResponsesProxyUnsupported", {
                configuration: record.name,
              }),
            },
          });
        }
        return startOpenAIProxyBridge({
          targetUrl: joinServerUrl(
            this.connection.serverUrl,
            `${record.proxyPath.replace(/\/+$/, "")}/responses`,
          ),
          fetchImpl: this.createCredentialFetch(record.id, 'openai-responses'),
          signal: options.signal,
        });
      },
      startLLMProxyBridge: async (options: { signal?: AbortSignal; protocol?: LLMProviderType; model?: string } = {}) => {
        const protocol = selectProtocol(options.protocol);
        const model = options.model ?? defaultModelId ?? models[0];
        if (protocol === 'google-generative-ai' && (model === undefined || !models.includes(model))) {
          throw new HarnessError({ type: 'input_validation', message: `Select a model from AI configuration "${record.name}".` });
        }
        const endpoint = modelEndpoint(protocol, model);
        return startLLMProxyBridge({
          targetUrl: `${proxyBase}/${endpoint}${protocol === 'google-generative-ai' ? '?alt=sse' : ''}`,
          fetchImpl: this.createCredentialFetch(record.id, protocol),
          protocol,
          model,
          signal: options.signal,
        });
      },
    });
  }

  private createCredentialFetch(
    credentialId: string,
    providerType: LLMProviderType,
    targetUrl?: string,
  ): typeof fetch {
    return async (input, init) => {
      let token: string;
      try {
        token = await this.readCredentialToken(credentialId, init?.signal);
      } catch (error) {
        init?.signal?.throwIfAborted();
        // Direct callers can handle HarnessError. A loopback client needs a
        // safe HTTP envelope, or a catalog failure turns into a generic 502
        // and spends the model retry budget on another full catalog refresh.
        if (targetUrl !== undefined || !(error instanceof HarnessError)) throw error;
        const status = error.metadata?.status;
        const denied = status === 401 || status === 403;
        const timeout = error.metadata?.timedOut === true || status === 504;
        return Response.json({ error: {
          code: "AI_CREDENTIAL_LOOKUP_FAILED",
          message: denied ? "System AI credential access was denied." : timeout
            ? "Model service connection timed out." : "System AI credentials are unavailable.",
        } }, { status: denied ? status : timeout ? 504 : 503 });
      }
      const headers = new Headers(input instanceof Request ? input.headers : undefined);
      new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
      headers.delete("authorization");
      headers.delete("x-api-key");
      headers.delete("x-goog-api-key");
      if (providerType === "anthropic") {
        headers.set("x-api-key", token);
      } else if (providerType === "google-generative-ai") {
        headers.set("x-goog-api-key", token);
      } else {
        headers.set("authorization", `Bearer ${token}`);
      }
      const target = targetUrl === undefined ? input : input instanceof Request ? new Request(targetUrl, input) : targetUrl;
      const response = await this.fetchImpl(target, { ...init, headers });
      if ((response.status === 401 || response.status === 403) && this.findCredential(credentialId)?.credentialToken === token) {
        this.catalog = undefined;
        this.reading?.controller.abort(new HarnessError({
          type: "provider_call", message: "System AI access denied.", metadata: { status: response.status },
        }));
        this.reading = undefined;
      }
      return response;
    };
  }

  private async readCredentialToken(
    credentialId: string,
    signal?: AbortSignal | null,
  ): Promise<string> {
    const current = this.findCredential(credentialId);
    if (current && readExpiry(current.expiresAt) - this.now() > CREDENTIAL_REFRESH_WINDOW_MS) {
      return current.credentialToken;
    }

    await this.refresh(signal ?? undefined, this.catalog, credentialId);
    signal?.throwIfAborted();

    const refreshed = this.findCredential(credentialId);
    if (!refreshed) {
      throw new HarnessError({
        type: "provider_call",
        message: "The selected server AI credential is no longer valid. Select a Provider again.",
        metadata: {
          credentialId,
          steamHarnessI18n: createI18nDescriptor("serverAiCredentialInvalid"),
        },
      });
    }
    if (readExpiry(refreshed.expiresAt) <= this.now()) {
      throw new HarnessError({
        type: "provider_call",
        message: "The server AI credential expired and could not be refreshed.",
        metadata: {
          credentialId,
          steamHarnessI18n: createI18nDescriptor("serverAiCredentialExpired"),
        },
      });
    }
    return refreshed.credentialToken;
  }

  private findCredential(id: string): ServerLLMCredentialRecord | undefined {
    return this.catalog?.credentials.find((credential) => credential.id === id);
  }

  private async refresh(signal?: AbortSignal, fallback?: ServerLLMCredentialCatalog, credentialId?: string, fresh = false): Promise<ServerLLMCredentialCatalog> {
    signal?.throwIfAborted();
    if (!this.reading || (fresh && !this.reading.fresh)) {
      const controller = new AbortController();
      let notifyUnavailable!: () => void;
      const unavailable = new Promise<void>(resolve => { notifyUnavailable = resolve; });
      const sequence = ++this.catalogSequence;
      const result = this.fetchCatalog(controller.signal, notifyUnavailable, fresh, sequence).finally(() => {
        if (this.reading?.controller === controller) this.reading = undefined;
      });
      this.reading = { controller, result, unavailable, waiters: 0, fresh };
    }
    const read = this.reading;
    read.waiters++;
    try {
      // A normal caller may use its existing grant on a transient outage. An
      // explicit refresh or a caller without a valid grant keeps waiting.
      const result = !fallback ? read.result : Promise.race([read.result, read.unavailable.then(() => {
        const records = credentialId ? fallback.credentials.filter(r => r.id === credentialId) : fallback.credentials;
        return this.catalog === fallback && records.length && records.every(r => readExpiry(r.expiresAt) > this.now())
          ? fallback : read.result;
      })]);
      return await waitForCatalog(result, signal);
    } finally {
      if (--read.waiters === 0) {
        if (this.reading === read) this.reading = undefined;
        read.controller.abort();
      }
    }
  }

  private async fetchCatalog(signal: AbortSignal, unavailable: () => void, fresh = false, sequence = ++this.catalogSequence): Promise<ServerLLMCredentialCatalog> {
    // Retry the read-only catalogue request, never the model call or the Bot turn.
    const deadline = performance.now() + CATALOG_REFRESH_TIMEOUT_MS;
    const url = joinServerUrl(this.connection.serverUrl, "/api/ai/catalog");
    for (let attempt = 0; ; attempt++) {
      const timeout = Math.min(CATALOG_ATTEMPT_TIMEOUT_MS, Math.ceil(deadline - performance.now()));
      signal.throwIfAborted();
      const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, timeout))]);
      let response: Response;
      let payload: ApiResponse<ServerLLMCredentialCatalog> | undefined;
      try {
        response = await this.fetchImpl(url, {
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${this.connection.token}`,
            "X-SteamHarness-AI-Protocol": "google-generative-ai",
            ...(fresh && { "Cache-Control": "no-cache" }),
          },
          signal: attemptSignal,
        });
        payload = await readApiResponse<ServerLLMCredentialCatalog>(response);
      } catch (error) {
        signal.throwIfAborted();
        unavailable();
        if (await waitForCatalogRetry(attempt, deadline, signal)) continue;
        const timedOut = attemptSignal.aborted || error instanceof Error && error.name === "TimeoutError";
        throw new HarnessError({
          type: "provider_call",
          message: timedOut
            ? "Model service connection timed out."
            : `Could not connect to the private AI service to load credentials: ${this.connection.serverUrl}`,
          metadata: {
            timedOut,
            cause: redactConnectionSecret(error instanceof Error ? error.message : String(error), this.connection.token),
            steamHarnessI18n: createI18nDescriptor("serverAiCredentialsConnectionFailed", {
              url: this.connection.serverUrl,
            }),
          },
        });
      }
      signal.throwIfAborted();
      // Older relays returned an empty 403 even for a dropped connection. Never
      // reuse a cached token after a denial, including during the retry window.
      if ((response.status === 401 || response.status === 403 || response.status === 404) && sequence >= this.appliedSequence) {
        this.catalog = undefined;
      }
      const opaqueForbidden = response.status === 403 && !payload && attempt < 2 &&
        !response.headers.has("www-authenticate") && !response.headers.has("retry-after");
      if (RETRYABLE_CATALOG_STATUSES.has(response.status) && response.status !== 429) unavailable();
      if ((opaqueForbidden || RETRYABLE_CATALOG_STATUSES.has(response.status)) && await waitForCatalogRetry(
        attempt, deadline, signal, readRetryAfterMs(response.headers.get("retry-after"), this.now()),
      )) continue;
      return this.acceptCatalogResponse(response, payload ?? invalidApiResponse(response.status), sequence);
    }
  }

  private acceptCatalogResponse(
    response: Response, payload: ApiResponse<ServerLLMCredentialCatalog>, sequence: number,
  ): ServerLLMCredentialCatalog {
    if (response.status === 404) {
      throw new HarnessError({
        type: "input_validation",
        message: "System AI is unavailable on this public Server. Configure the private AI service URL and API key.",
        metadata: {
          systemAiConfigured: false,
          steamHarnessI18n: createI18nDescriptor("systemAiUnavailable"),
        },
      });
    }
    if (!response.ok || payload.errCode !== 0 || !payload.data) {
      throw new HarnessError({
        type: "provider_call",
        message: payload.errMessage || `The private AI service credential request failed (HTTP ${response.status}).`,
        metadata: {
          status: response.status,
          errCode: payload.errCode,
          ...(payload.steamHarnessI18n
            ? { steamHarnessI18n: payload.steamHarnessI18n }
            : payload.errMessage
              ? {}
              : {
                  steamHarnessI18n: createI18nDescriptor("serverAiCredentialsRequestFailed", {
                    status: response.status,
                  }),
                }),
        },
      });
    }
    const catalog = validateCatalog(payload.data);
    if (sequence >= this.appliedSequence) {
      this.appliedSequence = sequence;
      this.catalog = catalog;
      this.fetchedAt = this.now();
    }
    return this.catalog && this.appliedSequence > sequence ? this.catalog : catalog;
  }
}

async function waitForCatalogRetry(attempt: number, deadline: number, signal: AbortSignal, retryAfterMs = 0): Promise<boolean> {
  const delay = Math.max(Math.min(500 * 2 ** attempt, 8_000), retryAfterMs);
  if (delay >= deadline - performance.now()) return false;
  await sleep(delay, undefined, {signal});
  return performance.now() < deadline;
}

function waitForCatalog<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

function resolveServerLLMConnection(explicit?: PlatformConnection): ServerLLMConnection {
  const host = currentPlatformConnections();
  const connection = explicit ?? host?.ai;
  if (connection) return normalizeConnection(connection.serverUrl, connection.accessToken);
  const specific = host === undefined ? readConnectionPair(
    process.env.STEAMHARNESS_AI_SERVER_URL,
    process.env.STEAMHARNESS_AI_API_KEY,
    "STEAMHARNESS_AI_SERVER_URL/STEAMHARNESS_AI_API_KEY",
  ) : undefined;
  if (specific) return specific;

  throw new HarnessError({
    type: "input_validation",
    message: "System AI requires a Server connection. Run steamharness workspace login --ai --server <URL>, then use --online ai, or open System AI in SteamHarness Studio.",
    metadata: {
      systemAiConfigured: false,
      steamHarnessI18n: createI18nDescriptor("systemAiUnavailable"),
    },
  });
}

function readConnectionPair(
  rawUrl: string | undefined,
  rawToken: string | undefined,
  names: string,
): ServerLLMConnection | undefined {
  const serverUrl = rawUrl?.trim() ?? "";
  const token = rawToken?.trim() ?? "";
  if (!serverUrl && !token) return undefined;
  if (!serverUrl || !token) {
    throw new HarnessError({
      type: "input_validation",
      message: `${names} must be configured together.`,
      metadata: {
        steamHarnessI18n: createI18nDescriptor("projectServerConnectionPairRequired", { names }),
      },
    });
  }
  return normalizeConnection(serverUrl, token);
}

function normalizeConnection(serverUrl: string, token: string): ServerLLMConnection {
  let parsed: URL;
  try {
    parsed = new URL(serverUrl);
  } catch {
    throw new HarnessError({
      type: "input_validation",
      message: "The SteamHarness Server URL is invalid.",
      metadata: { steamHarnessI18n: createI18nDescriptor("projectServerUrlInvalid") },
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HarnessError({
      type: "input_validation",
      message: "The SteamHarness Server URL must use HTTP or HTTPS.",
      metadata: { steamHarnessI18n: createI18nDescriptor("projectServerUrlProtocolInvalid") },
    });
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new HarnessError({
      type: "input_validation",
      message: "The SteamHarness Server URL must not contain credentials, query parameters, or fragments.",
      metadata: { steamHarnessI18n: createI18nDescriptor("projectServerUrlInvalid") },
    });
  }
  return { serverUrl: parsed.toString().replace(/\/$/, ""), token: token.trim() };
}

function redactConnectionSecret(message: string, token: string): string {
  return token ? message.replaceAll(token, "[redacted]") : message;
}

function validateCatalog(value: unknown): ServerLLMCredentialCatalog {
  if (!isRecord(value) || !Array.isArray(value.credentials) || typeof value.fetchedAt !== "string") {
    throw protocolError();
  }
  const credentials = value.credentials.map((item) => validateCredentialRecord(item));
  return {
    credentials,
    fetchedAt: value.fetchedAt,
    warnings: Array.isArray(value.warnings)
      ? value.warnings.flatMap((warning) => isRecord(warning) && typeof warning.id === "string" &&
          typeof warning.name === "string" && typeof warning.code === "string"
        ? [{ id: warning.id, name: warning.name, code: warning.code }]
        : [])
      : undefined,
  };
}

function validateCredentialRecord(value: unknown): ServerLLMCredentialRecord {
  if (!isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    typeof value.platform !== "string" ||
    (value.providerType !== "anthropic" && value.providerType !== "openai-responses" && value.providerType !== "google-generative-ai") ||
    (value.protocols !== undefined && (!Array.isArray(value.protocols) || !value.protocols.includes(value.providerType) ||
      !value.protocols.every(p => LLM_PROVIDER_TYPES.includes(p)))) ||
    !Array.isArray(value.models) || !value.models.every((model) => typeof model === "string" && model.trim() !== "") ||
    typeof value.proxyPath !== "string" || !value.proxyPath.startsWith("/") ||
    typeof value.credentialToken !== "string" || value.credentialToken.trim() === "" ||
    typeof value.expiresAt !== "string" || !Number.isFinite(Date.parse(value.expiresAt))) {
    throw protocolError();
  }
  const models = [...new Set(value.models)];
  return {
    id: value.id,
    name: value.name,
    platform: value.platform,
    providerType: value.providerType,
    ...(Array.isArray(value.protocols) && { protocols: [...new Set<LLMProviderType>(value.protocols)] }),
    models,
    modelDetails: validateModelDetails(value.modelDetails, models),
    // The Server merges the user's personal default model with the admin's
    // per-group default into this optional field. It must survive catalog
    // validation: dropping it here silently disables the whole configured
    // default-model chain in every built-in project. An absent or non-string
    // value is treated as "no configured default" so older Servers keep
    // working.
    defaultModelId: typeof value.defaultModelId === "string" ? value.defaultModelId : undefined,
    proxyPath: value.proxyPath,
    credentialToken: value.credentialToken,
    expiresAt: value.expiresAt,
  };
}

function validateModelDetails(
  value: unknown,
  models: string[],
): ServerLLMModelDetails[] {
  const details = value === undefined ? [] : value;
  if (!Array.isArray(details)) throw protocolError();
  const availableModels = new Set(models);
  const byId = new Map<string, ServerLLMModelDetails>();
  for (const detail of details) {
    if (!isRecord(detail) || typeof detail.id !== "string" || !availableModels.has(detail.id) ||
      typeof detail.name !== "string" || detail.name.trim() === "" || byId.has(detail.id) ||
      !isRecord(detail.capabilities)) {
      throw protocolError();
    }
    const capabilities = detail.capabilities;
    if (typeof capabilities.vision !== "boolean" || typeof capabilities.webSearch !== "boolean" ||
      typeof capabilities.reasoning !== "boolean" || typeof capabilities.toolCalling !== "boolean") {
      throw protocolError();
    }
    // The four booleans are load-bearing, so a wrong type is a protocol error.
    // The attribute record below is advisory: one field the Server got wrong
    // must not fail every run that names the model, so an unusable value is
    // dropped and the runtime keeps its own default. Unknown keys stay ignored
    // for the same reason — a newer Server may add fields this Core never reads.
    const modelReasoning = typeof detail.reasoning === "boolean" ? detail.reasoning : undefined;
    const input = readOptionalModalities(detail.input);
    const contextWindow = readOptionalPositiveInteger(detail.contextWindow);
    const contextWindowOptions = readOptionalContextWindowOptions(detail.contextWindowOptions);
    const maxTokens = readOptionalPositiveInteger(detail.maxTokens);
    const cost = readModelCost(detail.cost);
    const thinkingLevelMap = readOptionalThinkingLevelMap(detail.thinkingLevelMap);
    byId.set(detail.id, {
      id: detail.id,
      name: detail.name,
      capabilities: {
        vision: capabilities.vision,
        webSearch: capabilities.webSearch,
        reasoning: capabilities.reasoning,
        toolCalling: capabilities.toolCalling,
      },
      ...(modelReasoning === undefined ? {} : { reasoning: modelReasoning }),
      ...(input === undefined ? {} : { input }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(contextWindowOptions === undefined ? {} : { contextWindowOptions }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(cost === undefined ? {} : { cost }),
      ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
    });
  }
  return models.map((model) => byId.get(model) ?? {
    id: model,
    name: model,
    capabilities: {
      vision: false,
      webSearch: false,
      reasoning: false,
      toolCalling: false,
    },
  });
}

/** Modalities a model may declare. Anything else is ignored, not rejected. */
const MODEL_INPUT_MODALITIES: ReadonlySet<string> = new Set(["text", "image"]);

const MODEL_THINKING_LEVELS: ReadonlySet<string> = new Set(THINKING_LEVELS);

function readOptionalModalities(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const modalities = value.filter(
    (entry): entry is string => typeof entry === "string" && MODEL_INPUT_MODALITIES.has(entry),
  );
  return modalities.length === 0 ? undefined : [...new Set(modalities)];
}

function readOptionalPositiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function readOptionalContextWindowOptions(value: unknown): number[] | undefined {
  if (value === undefined) return undefined;
  try {
    return parseContextWindowOptions(value);
  } catch {
    return undefined;
  }
}

function readOptionalThinkingLevelMap(value: unknown): Record<string, string | null> | undefined {
  if (!isRecord(value)) return undefined;
  const map: Record<string, string | null> = {};
  for (const [level, target] of Object.entries(value)) {
    if (!MODEL_THINKING_LEVELS.has(level)) continue;
    if (target === null) {
      map[level] = null;
    } else if (typeof target === "string" && validThinkingLevelTarget(level, target)) {
      map[level] = target;
    }
  }
  return Object.keys(map).length === 0 ? undefined : map;
}

async function readApiResponse<T>(response: Response): Promise<ApiResponse<T> | undefined> {
  try {
    const payload = await response.json() as unknown;
    if (isRecord(payload) && typeof payload.errCode === "number" && typeof payload.errMessage === "string") {
      return payload as unknown as ApiResponse<T>;
    }
    // Other JSON error formats can still be genuine access denials.
    return invalidApiResponse(response.status);
  } catch (error) {
    if (response.ok && !(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

function invalidApiResponse<T>(status: number): ApiResponse<T> {
  return {
    errCode: status,
    errMessage: `SteamHarness Server returned an invalid response (HTTP ${status}).`,
    steamHarnessI18n: createI18nDescriptor("projectServerInvalidResponse", { status }),
  };
}

function joinServerUrl(serverUrl: string, path: string): string {
  return `${serverUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

function readExpiry(value: string): number {
  const expiry = Date.parse(value);
  return Number.isFinite(expiry) ? expiry : 0;
}

/**
 * Resolves the Server-provided default model against the credential's own
 * model list. Matching is case-insensitive to mirror the Server, and the
 * returned id is the credential's spelling so downstream `includes` checks
 * and `defaultModelId` lookups stay consistent.
 */
function readDefaultModelId(
  value: string | null | undefined,
  models: readonly string[],
): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const normalized = value.toLowerCase();
  return models.find((model) => model.toLowerCase() === normalized) ?? null;
}

function protocolError(): HarnessError {
  return new HarnessError({
    type: "provider_call",
    message: "The private AI service returned an invalid AI credential catalog.",
    metadata: {
      steamHarnessI18n: createI18nDescriptor("projectServerInvalidAiCatalog"),
    },
  });
}

function createI18nDescriptor(
  key: string,
  values?: Record<string, unknown>,
): SteamHarnessI18nDescriptor {
  return {
    namespace: "common",
    key,
    ...(values === undefined ? {} : { values }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
