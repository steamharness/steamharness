export const AGENT_INPUT_MODALITIES = ["text", "image"] as const;
export type AgentInputModality = typeof AGENT_INPUT_MODALITIES[number];
export const MODEL_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "persistent"] as const;

/** The marker selects the transport. The Bot always records "persistent". */
export type PersistentTarget = "persistent" | "codex";

export function isPersistentTarget(value: unknown): value is PersistentTarget {
  return value === "persistent" || value === "codex";
}

/** Never translate an ordinary effort into a long-running task. */
export function validThinkingLevelTarget(level: string, target: unknown): boolean {
  if (target === null) return true;
  if (typeof target !== "string" || !target.trim() || target.length > MAX_THINKING_TARGET_LENGTH) return false;
  if (level === "persistent") return isPersistentTarget(target);
  const fixed = target.trim().toLowerCase();
  return !isPersistentTarget(fixed) && fixed !== "disabled";
}

export const ASTRA_63_THINKING_LEVELS = {
  off: null, minimal: null, xhigh: "xhigh", max: "max", persistent: "persistent",
} as const;

export function isAstra63(model: string): boolean {
  return /(?:^|\/)gpt-6\.3-astra(?:-\d{4}-\d{2}-\d{2})?$/i.test(model.trim());
}

/** Exact Messages model IDs only. Custom aliases keep their own capabilities. */
export function claude56Defaults(model: string) {
  const id = model.trim().toLowerCase();
  if (id !== "claude-sonnet-5-6" && id !== "claude-opus-5-6") return undefined;
  return {
    name: id === "claude-sonnet-5-6" ? "Claude Sonnet 5.6" : "Claude Opus 5.6",
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh", max: "max" },
  } as const satisfies AgentModelAttributes;
}

/** A host can explicitly declare an Astra alias, or disable the mode for a gateway. */
export function supportsPersistentReasoning(api: string, model: string, attributes?: Pick<AgentModelAttributes, "reasoning" | "thinkingLevelMap">): boolean {
  const target = attributes?.thinkingLevelMap?.persistent;
  return api === "openai-responses" && attributes?.reasoning !== false &&
    (target === undefined ? isAstra63(model) : isPersistentTarget(target));
}

/** For host-managed system models, only advertise a verified gateway capability. */
export function offersPersistentReasoning(model: { source: "system" | "third-party"; model: string; apiKind?: string },
  attributes?: Pick<AgentModelAttributes, "reasoning" | "thinkingLevelMap">): boolean {
  if (model.source === "system") return attributes?.reasoning !== false && isPersistentTarget(attributes?.thinkingLevelMap?.persistent);
  return supportsPersistentReasoning(model.apiKind ?? "", model.model, attributes);
}

/** Reduce a confirmed Responses rejection to a safe, closed set of reasons.
 * Never include provider messages, URLs, or request details in the result. */
export function persistentRejection(status: number, detail: unknown): "PERSISTENT_CLOCK_UNSUPPORTED" | "PERSISTENT_REASONING_UNSUPPORTED" | undefined {
  if (![400, 403, 422].includes(status) || !detail || typeof detail !== "object") return;
  const error = detail as Record<string, unknown>;
  if (error.code === "PERSISTENT_CLOCK_UNSUPPORTED" || error.code === "PERSISTENT_REASONING_UNSUPPORTED") return error.code;
  if (status === 403) return;
  if (typeof error.message === "string" && /^(?:unsupported|unknown) tool type:\s*[`'"]?clock[`'"]?\.?$/i.test(error.message.trim())) {
    return "PERSISTENT_CLOCK_UNSUPPORTED";
  }
  if (typeof error.param === "string" && /^reasoning\.experimental(?:\.persistent(?:\.deadline)?)?$/.test(error.param) &&
    (error.code === "unknown_parameter" || error.code === "unsupported_parameter")) return "PERSISTENT_REASONING_UNSUPPORTED";
  if (error.param === "reasoning.effort" && typeof error.message === "string" &&
    /^(?:invalid|unsupported) value:\s*['"`]?disabled['"`]?(?:[.,\s]|$)/i.test(error.message.trim())) return "PERSISTENT_REASONING_UNSUPPORTED";
}

export interface AgentModelTokenRates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Multipliers on the full request when input plus cache tokens exceed the threshold. */
export interface LongContextPricing {
  threshold: number;
  inputMultiplier: number;
  outputMultiplier: number;
}

export interface AgentModelCost extends AgentModelTokenRates {
  longContext?: LongContextPricing;
}

export function readLongContextPricing(value: unknown): LongContextPricing | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { threshold, inputMultiplier, outputMultiplier } = value as Record<string, unknown>;
  const validMultiplier = (n: unknown): n is number =>
    typeof n === "number" && n >= 1 && n <= 100 && Number(n.toFixed(4)) === n;
  if (typeof threshold !== "number" || !Number.isSafeInteger(threshold) || threshold < 1 || threshold > MAX_CONTEXT_WINDOW ||
    !validMultiplier(inputMultiplier) || !validMultiplier(outputMultiplier) ||
    (inputMultiplier === 1 && outputMultiplier === 1)) return;
  return { threshold, inputMultiplier, outputMultiplier };
}

/** Copy public pricing metadata across the catalogue and host boundaries. */
export function readModelCost(value: unknown): AgentModelCost | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { input, output, cacheRead, cacheWrite, longContext: tier } = value as Record<string, unknown>;
  const validRate = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  if (!validRate(input) || !validRate(output) || !validRate(cacheRead) || !validRate(cacheWrite)) return;
  const longContext = readLongContextPricing(tier);
  return { input, output, cacheRead, cacheWrite, ...(longContext && { longContext }) };
}

export function longContextTokenRates(cost: AgentModelCost): AgentModelTokenRates | undefined {
  if (!cost.longContext) return;
  const { inputMultiplier, outputMultiplier } = cost.longContext;
  return {
    input: cost.input * inputMultiplier,
    output: cost.output * outputMultiplier,
    cacheRead: cost.cacheRead * inputMultiplier,
    cacheWrite: cost.cacheWrite * inputMultiplier,
  };
}

/** Optional overrides for the capabilities, limits and costs of a model. */
export interface AgentModelAttributes {
  name?: string;
  vision?: boolean;
  reasoning?: boolean;
  webSearch?: boolean;
  toolCalling?: boolean;
  input?: readonly AgentInputModality[];
  cost?: AgentModelCost;
  contextWindow?: number;
  /** Selectable context window sizes (in tokens) supported by this model. */
  contextWindowOptions?: readonly number[];
  maxTokens?: number;
  /** null disables a level. Persistent uses "persistent" (hosted clock) or "codex" (client deadline). */
  thinkingLevelMap?: Readonly<Partial<Record<typeof MODEL_THINKING_LEVELS[number], string | null>>>;
}

export function parseCustomModelAttributes(value: unknown, models: readonly { id: string; source: string }[]): Record<string, AgentModelAttributes> {
  if (value === undefined) return Object.create(null);
  const entries = readObject(value);
  const attributes: Record<string, AgentModelAttributes> = Object.create(null);
  for (const model of models) {
    if (model.source === "third-party" && Object.hasOwn(entries, model.id)) {
      attributes[model.id] = parseModelAttributes(entries[model.id]);
    }
  }
  return attributes;
}

/**
 * Attributes a caller may declare for a custom-endpoint model.
 *
 * Kept as a whitelist rather than "anything goes": these values decide what the
 * runtime tells the provider about the model, and a typo silently dropped is
 * worse than one rejected, because the run then looks like the model ignored
 * the setting.
 */
const MODEL_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set([
  "name",
  "vision",
  "reasoning",
  "webSearch",
  "toolCalling",
  "input",
  "cost",
  "contextWindow",
  "contextWindowOptions",
  "maxTokens",
  "thinkingLevelMap",
]);

const INPUT_MODALITIES: ReadonlySet<string> = new Set(AGENT_INPUT_MODALITIES);
const THINKING_LEVELS: ReadonlySet<string> = new Set(MODEL_THINKING_LEVELS);

const MAX_NAME_LENGTH = 200;
const MAX_THINKING_TARGET_LENGTH = 64;
const MAX_CONTEXT_WINDOW = 100_000_000;
export const MAX_CONTEXT_WINDOW_OPTIONS = 16;

export function parseContextWindowOptions(value: unknown): number[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CONTEXT_WINDOW_OPTIONS) {
    throw invalid(`模型属性 contextWindowOptions 必须是包含 1 到 ${MAX_CONTEXT_WINDOW_OPTIONS} 个正整数的数组。`);
  }
  const parsed: number[] = [];
  for (const entry of value) {
    parsed.push(readPositiveInteger(entry, "contextWindowOptions"));
  }
  return [...new Set(parsed)].sort((left, right) => left - right);
}

export function resolveModelContextWindowOptions(
  attributes?: Pick<AgentModelAttributes, "contextWindow" | "contextWindowOptions">,
): { defaultWindow?: number; options: number[] } {
  const defaultCandidate = typeof attributes?.contextWindow === "number" && Number.isSafeInteger(attributes.contextWindow)
    && attributes.contextWindow > 0 && attributes.contextWindow <= MAX_CONTEXT_WINDOW
    ? attributes.contextWindow : undefined;
  const rawOptions = Array.isArray(attributes?.contextWindowOptions)
    ? [...new Set(attributes.contextWindowOptions.filter((entry): entry is number =>
      typeof entry === "number" && Number.isSafeInteger(entry) && entry > 0 && entry <= MAX_CONTEXT_WINDOW))]
      .sort((left, right) => left - right)
    : [];
  if (rawOptions.length > 0) {
    const defaultWindow = defaultCandidate !== undefined && rawOptions.includes(defaultCandidate)
      ? defaultCandidate
      : rawOptions[0];
    return { ...(defaultWindow !== undefined ? { defaultWindow } : {}), options: rawOptions };
  }
  return { ...(defaultCandidate !== undefined ? { defaultWindow: defaultCandidate } : {}), options: [] };
}

export function formatContextWindowTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return String(tokens);
  if (tokens >= 1_000_000) {
    if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
    if (tokens % 1_048_576 === 0) return `${tokens / 1_048_576}M`;
    return `${Number((tokens / 1_000_000).toFixed(2))}M`;
  }
  if (tokens >= 1_000) {
    if (tokens % 1_000 === 0) return `${tokens / 1_000}K`;
    if (tokens % 1_024 === 0) return `${tokens / 1_024}K`;
    return `${Number((tokens / 1_000).toFixed(1))}K`;
  }
  return String(Math.round(tokens));
}

/** Formats a context window size for editable inputs so parsing it back is lossless. */
export function formatContextWindowOptionInput(tokens: number): string {
  if (!Number.isSafeInteger(tokens) || tokens <= 0) return String(tokens);
  if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
  if (tokens % 1_000 === 0) return `${tokens / 1_000}K`;
  return String(tokens);
}

/** Parses human-friendly token sizes like "272K", "1M", "272000", or "1,000,000". */
export function parseContextWindowSizeInput(raw: string): number | undefined {
  const normalized = raw.trim().replace(/[,_\s]+/g, "");
  if (!normalized) return undefined;
  const match = /^(\d+(?:\.\d+)?)([km])?$/i.exec(normalized);
  if (!match) return undefined;
  const numeric = Number(match[1]);
  if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
  const unit = match[2]?.toLowerCase();
  const multiplier = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
  const tokens = Math.round(numeric * multiplier);
  if (!Number.isSafeInteger(tokens) || tokens <= 0 || tokens > MAX_CONTEXT_WINDOW) return undefined;
  if (Math.abs(numeric * multiplier - tokens) > 1e-6) return undefined;
  return tokens;
}

/** Parses a list such as "272K, 1M". Returns undefined when blank, null when invalid. */
export function parseContextWindowOptionsInput(raw: string): number[] | undefined | null {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split(/[\s,，;；/]+/u).filter(Boolean);
  if (parts.length === 0 || parts.length > MAX_CONTEXT_WINDOW_OPTIONS) return null;
  const values: number[] = [];
  for (const part of parts) {
    const parsed = parseContextWindowSizeInput(part);
    if (parsed === undefined) return null;
    values.push(parsed);
  }
  return [...new Set(values)].sort((left, right) => left - right);
}

/**
 * Reads model attributes from a caller-supplied JSON string or object.
 *
 * The string form is what a project param carries; the object form is what a
 * programmatic caller passes. Both go through the same validation so a project
 * and an embedding host cannot disagree about what a valid record is.
 */
export function parseModelAttributes(value: unknown): AgentModelAttributes {
  const record = typeof value === "string" ? parseJsonObject(value) : readObject(value);
  const attributes: AgentModelAttributes = {};

  for (const key of Object.keys(record)) {
    if (!MODEL_ATTRIBUTE_KEYS.has(key)) {
      throw invalid(`未知的模型属性字段 "${key}"。`);
    }
  }

  if ("name" in record) {
    attributes.name = readName(record.name);
  }
  for (const field of ["vision", "reasoning", "webSearch", "toolCalling"] as const) {
    if (field in record) attributes[field] = readBoolean(record[field], field);
  }
  if ("input" in record) {
    attributes.input = readInputModalities(record.input);
  }
  if ("cost" in record) {
    attributes.cost = readCost(record.cost);
  }
  if ("contextWindow" in record) {
    attributes.contextWindow = readPositiveInteger(record.contextWindow, "contextWindow");
  }
  if ("contextWindowOptions" in record) {
    attributes.contextWindowOptions = parseContextWindowOptions(record.contextWindowOptions);
  }
  if ("maxTokens" in record) {
    attributes.maxTokens = readPositiveInteger(record.maxTokens, "maxTokens");
  }
  if ("thinkingLevelMap" in record) {
    attributes.thinkingLevelMap = readThinkingLevelMap(record.thinkingLevelMap);
  }

  return attributes;
}

function parseJsonObject(value: string): Record<string, unknown> {
  const text = value.trim();
  if (text === "") return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw invalid("模型属性不是合法的 JSON。", error);
  }

  return readObject(parsed);
}

function readObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("模型属性必须是一个 JSON 对象。");
  }
  return value as Record<string, unknown>;
}

function readName(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > MAX_NAME_LENGTH) {
    throw invalid("模型属性 name 必须是不超过 200 个字符的非空字符串。");
  }
  return value;
}

function readBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw invalid(`模型属性 ${field} 必须是布尔值。`);
  }
  return value;
}

function readInputModalities(value: unknown): AgentInputModality[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalid('模型属性 input 必须是非空数组，取值只能是 "text" 或 "image"。');
  }
  const modalities = value.filter(
    (entry): entry is AgentInputModality => typeof entry === "string" && INPUT_MODALITIES.has(entry),
  );
  if (modalities.length !== value.length) {
    throw invalid('模型属性 input 只能包含 "text" 或 "image"。');
  }
  return [...new Set(modalities)];
}

function readCost(value: unknown): AgentModelCost {
  const record = readObject(value);
  const fields: ReadonlyArray<readonly [keyof AgentModelTokenRates, unknown]> = [
    ["input", record.input],
    ["output", record.output],
    ["cacheRead", record.cacheRead],
    ["cacheWrite", record.cacheWrite],
  ];
  const cost = {} as AgentModelCost;
  for (const [key, field] of fields) {
    if (typeof field !== "number" || !Number.isFinite(field) || field < 0) {
      throw invalid(`模型属性 cost.${key} 必须是非负数字。`);
    }
    cost[key] = field;
  }
  return cost;
}

function readPositiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > MAX_CONTEXT_WINDOW) {
    throw invalid(`模型属性 ${field} 必须是正整数（不超过 ${MAX_CONTEXT_WINDOW}）。`);
  }
  return value;
}

function readThinkingLevelMap(value: unknown): AgentModelAttributes["thinkingLevelMap"] {
  const record = readObject(value);
  const map: Record<string, string | null> = {};
  for (const [level, target] of Object.entries(record)) {
    if (!THINKING_LEVELS.has(level)) {
      throw invalid(`模型属性 thinkingLevelMap 含有未知档位 "${level}"。`);
    }
    if (target === null) {
      map[level] = null;
      continue;
    }
    if (typeof target !== "string" || !validThinkingLevelTarget(level, target)) {
      throw invalid(`模型属性 thinkingLevelMap.${level} 的取值无效。普通档位使用不超过 64 个字符的上游值，persistent 只能设为 "persistent"、"codex" 或 null。`);
    }
    map[level] = target;
  }
  return map;
}

function invalid(message: string, cause?: unknown): TypeError {
  return new TypeError(message, { cause });
}
