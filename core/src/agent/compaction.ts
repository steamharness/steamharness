import type { Api, AssistantMessage, Context, Message, Model, MutableModels, Usage } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { calculateContextTokens, estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentContextUsage } from "./types";
import { createAssistantErrorMessage, normalizeAssistantError, observeProviderThrottle } from "./stream-error";
import { retryAssistantResponse } from "./provider-retry";
import { contextUsageStart, hasInvalidContextUsage } from "./durable-context";

/**
 * Core checks context before each model request, including tool continuations.
 * Durable compaction keeps committed history while replacing model context.
 */
export interface AgentCompactionSettings {
  enabled: boolean;
  /** Fraction of the context window that triggers compaction. */
  threshold: number;
  /** Head-room left for the model's own reply after compaction. */
  reserveTokens: number;
  /** Approximate tokens of recent turns kept verbatim. */
  keepRecentTokens: number;
}

export const DEFAULT_AGENT_COMPACTION_SETTINGS: AgentCompactionSettings = {
  enabled: true,
  threshold: 0.9,
  reserveTokens: 16_000,
  keepRecentTokens: 8_000,
};

export const AGENT_SUMMARIZATION_SYSTEM_PROMPT = [
  "You summarize an agent conversation so the agent can keep working with a smaller context.",
  "Preserve: the user's goal, decisions already made, files created or modified, commands run and their outcomes, and anything still unresolved.",
  "Drop: greetings, restated instructions, and reasoning that did not change the outcome.",
  "Reply with the summary only.",
].join("\n");

/** Only a failed provider response, never a host accounting/observer failure. */
export class AgentCompactionResponseError extends Error {
  constructor(readonly response: AssistantMessage) {
    super(response.errorMessage?.trim() || `The model returned an incomplete compaction summary (${response.stopReason}).`);
  }
}

export function shouldCompactAgent(
  usage: AgentContextUsage | undefined,
  settings: AgentCompactionSettings = DEFAULT_AGENT_COMPACTION_SETTINGS,
): boolean {
  if (!settings.enabled || usage === undefined || usage.total <= 0) {
    return false;
  }

  return usage.used / usage.total >= settings.threshold;
}

/**
 * Rough token estimate used before the provider reports real usage.
 *
 * Characters over four is the usual rule of thumb for latin text, but it
 * undercounts CJK — where a character is often a token of its own — by about
 * three times, and this number is shown to the user as the context they have
 * used. Full-width code points are therefore charged a token each.
 */
export function estimateAgentTokens(value: string): number {
  const normalized = value.trim();
  if (normalized === "") {
    return 0;
  }

  let wide = 0;
  let total = 0;
  for (const character of normalized) {
    total += 1;
    if (isWideCodePoint(character.codePointAt(0) ?? 0)) {
      wide += 1;
    }
  }

  return Math.max(1, Math.ceil((total - wide) / 4) + wide);
}

/** Pi's usage-plus-trailing-messages approach, retaining Core's CJK estimate. */
export function estimateAgentContextTokens(messages: readonly AgentMessage[]): number {
  return contextTokens(messages, false).used;
}

type ContextOccupancy = { used: number; source: "provider" | "estimate" };

/** Only an unmodified model count can be presented as reported usage. */
export function measureAgentContextOccupancy(messages: readonly AgentMessage[]): ContextOccupancy {
  return contextTokens(messages, true);
}

function contextTokens(messages: readonly AgentMessage[], forDisplay: boolean): ContextOccupancy {
  const usageStart = contextUsageStart(messages);
  for (let index = messages.length - 1; index >= usageStart; index -= 1) {
    const message = messages[index] as Message;
    if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted" ||
        hasInvalidContextUsage(message)) continue;
    const usage = message.usage;
    const input = usage === undefined ? 0 : usage.input + usage.cacheRead + usage.cacheWrite;
    const measuredInput = forDisplay && Number.isFinite(input) && input > 0;
    const reported = usage === undefined ? 0 : readTokenCount(calculateContextTokens(usage));
    const output = readTokenCount(usage?.output);
    let tokens = reported;
    if (message.stopReason === "pending") {
      if (!measuredInput) continue;
      // Some providers leave the opening output count unchanged until the final frame.
      tokens = Math.round(input) + Math.max(output, message.content.length ? estimateContextMessages([message]) : 0);
    } else if (measuredInput) {
      // A completed response's reasoning spend need not be replayed on the next request.
      tokens = Math.round(input) + output - Math.min(output, readTokenCount(usage?.reasoning));
    }
    if (tokens > 0) {
      if (index === messages.length - 1 && tokens === reported && measuredInput &&
          tokens === Math.round(input) + output) return { used: tokens, source: "provider" };
      return { used: tokens + estimateContextMessages(messages.slice(index + 1)), source: "estimate" };
    }
  }
  return { used: estimateContextMessages(messages), source: "estimate" };
}

function estimateContextMessages(messages: readonly AgentMessage[]): number {
  let imageTokens = 0;
  for (const message of messages) {
    const content = (message as Message).content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === "image") imageTokens += 1_200;
      }
    }
  }
  return estimateAgentTokens(serializeAgentMessages(messages)) + imageTokens;
}

function readTokenCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** CJK, kana, hangul and the full-width forms that tokenize near one-for-one. */
function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

export interface AgentCompactionResult {
  /** The summary that replaced the compacted head, or undefined when nothing was dropped. */
  summary?: string;
  messages: AgentMessage[];
  removed: number;
  tokensBefore: number;
}

/**
 * Compacts a transcript by replacing its oldest turns with a model-written
 * summary. Returns the input unchanged when the transcript is already small
 * enough, so callers can invoke it unconditionally.
 */
export async function compactAgentMessages(options: {
  models: MutableModels;
  model: Model<Api>;
  messages: AgentMessage[];
  settings?: AgentCompactionSettings;
  instructions?: string;
  signal?: AbortSignal;
  /** Reports the summary response's usage even when it is incomplete or cancelled. */
  onUsage?: (usage: Usage) => void | Promise<void>;
  /** Summarize all existing messages even when they fit in the recent context budget. */
  force?: boolean;
  /** Base retry backoff; each summary request retains the ten-retry budget. */
  retryDelayMs?: number;
}): Promise<AgentCompactionResult> {
  options.signal?.throwIfAborted();
  const settings = options.settings ?? DEFAULT_AGENT_COMPACTION_SETTINGS;
  const tokensBefore = estimateAgentContextTokens(options.messages);
  const splitIndex = options.force ? options.messages.length : findCompactionSplitIndex(options.messages, settings.keepRecentTokens);

  if (splitIndex <= 0) {
    return { messages: options.messages, removed: 0, tokensBefore };
  }

  const head = options.messages.slice(0, splitIndex);
  const tail = options.messages.slice(splitIndex);
  const summary = await summarizeAgentMessages({
    models: { completeSimple: (...args) => retryAssistantResponse(async () => {
      let message: AssistantMessage;
      const observed = observeProviderThrottle(args[0].api, args[2]);
      try { message = normalizeAssistantError(await options.models.completeSimple(args[0], args[1], observed.options), args[2]?.signal); }
      catch (cause) { message = createAssistantErrorMessage(args[0], cause, args[2]?.signal); }
      // Accounting failures are host failures, outside the provider catch.
      await options.onUsage?.(message.usage);
      return message.stopReason === "error" ? { ...message, ...observed.hint } : message;
    }, options.signal, options.retryDelayMs) },
    model: options.model,
    messages: head,
    instructions: options.instructions,
    signal: options.signal,
    reserveTokens: settings.reserveTokens,
  });

  const summaryMessage: AgentMessage = {
    role: "user",
    content: [
      {
        type: "text",
        text: `Summary of the earlier conversation (compacted by the agent runtime):\n\n${summary}`,
      },
    ],
    timestamp: readLastTimestamp(options.messages),
    // Retained responses measured the old context; this marker survives transcript persistence.
    projectContextUsageReset: tail.length,
  } as unknown as AgentMessage;

  return {
    summary,
    messages: [summaryMessage, ...tail],
    removed: head.length,
    tokensBefore,
  };
}

export async function summarizeAgentMessages(options: {
  models: Pick<MutableModels, "completeSimple">;
  model: Model<Api>;
  messages: AgentMessage[];
  instructions?: string;
  signal?: AbortSignal;
  onUsage?: (usage: Usage) => void | Promise<void>;
  reserveTokens?: number;
}): Promise<string> {
  const systemPrompt = options.instructions === undefined || options.instructions.trim() === ""
    ? AGENT_SUMMARIZATION_SYSTEM_PROMPT
    : `${AGENT_SUMMARIZATION_SYSTEM_PROMPT}\n\nAdditional instructions:\n${options.instructions.trim()}`;

  const window = options.model.contextWindow;
  const maxTokens = Math.max(1, Math.min(options.model.maxTokens,
    options.reserveTokens ?? DEFAULT_AGENT_COMPACTION_SETTINGS.reserveTokens, Math.floor(window / 5)));
  // Bound the summarizer too: restored histories and one large tool result can
  // already exceed the window. Keep room for framing and the summary response.
  const budget = Math.floor(window - maxTokens - estimateAgentTokens(systemPrompt) - 64);
  const emptyContext = normalizeContext({ systemPrompt, messages: [] });
  const providerBudget = clampMaxTokensToContext(options.model, emptyContext, window) - maxTokens;
  if (budget <= 0 || providerBudget <= 0) throw new Error("The model context window is too small for context compaction.");
  const timestamp = readLastTimestamp(options.messages);
  let source = serializeAgentMessages(options.messages);
  while (true) {
    const chunks = splitSummarySource(source, budget, providerBudget);
    const summaries: string[] = [];
    for (const chunk of chunks) {
      options.signal?.throwIfAborted();
      const context: Context = { systemPrompt, messages: [{ role: "user",
        content: [{ type: "text", text: chunk }], timestamp }] };
      const message: AssistantMessage = await options.models.completeSimple(options.model, context, {
        maxTokens, maxRetries: 0, ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      await options.onUsage?.(message.usage);
      options.signal?.throwIfAborted();
      if (message.stopReason !== "stop" || message.content.some(block => block.type === "toolCall")) {
        throw new AgentCompactionResponseError(message);
      }
      const text = message.content.filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map(block => block.text).join("\n").trim();
      if (!text) throw new Error("The model returned an empty compaction summary.");
      summaries.push(text);
    }
    if (summaries.length === 1) return summaries[0]!;
    const merged = summaries.join("\n\n");
    if (estimateAgentTokens(merged) >= estimateAgentTokens(source)) {
      throw new Error("Context compaction summaries did not reduce the conversation size.");
    }
    source = merged;
  }
}

/** Split without losing text or splitting a Unicode code point. */
function splitSummarySource(source: string, budget: number, providerBudget: number): string[] {
  const chunks: string[] = [];
  let chunk = "";
  let quarters = 0;
  for (const character of source) {
    const cost = isWideCodePoint(character.codePointAt(0) ?? 0) ? 4 : 1;
    const next = chunk + character;
    if (chunk && (quarters + cost > budget * 4 || estimateTextTokens(next) > providerBudget)) {
      chunks.push(chunk); chunk = character; quarters = cost;
    } else {
      chunk = next; quarters += cost;
    }
  }
  if (chunk || !chunks.length) chunks.push(chunk);
  return chunks;
}

/**
 * Index of the first message kept verbatim: everything before it is summarized.
 *
 * The tail is measured from the end and then aligned to a turn boundary. A user
 * turn is the boundary a transcript reads best from, so the next one wins when
 * the kept window holds it. It often does not — a long tool-heavy turn since the
 * user's request can sit entirely inside the window — and walking forward from
 * there used to run off the end of the transcript, which summarized *everything*
 * and left the run with no recent context at all. The fallback is therefore the
 * nearest assistant turn, and never a tool result, whose requesting message
 * would have been summarized away.
 */
export function findCompactionSplitIndex(
  messages: readonly AgentMessage[],
  keepRecentTokens: number,
): number {
  if (messages.length === 0) {
    return 0;
  }

  let tokens = 0;
  let index = messages.length;

  while (index > 0) {
    const candidate = messages[index - 1] as unknown as Message;
    const cost = estimateAgentTokens(serializeMessage(candidate));
    if (tokens + cost > keepRecentTokens) {
      break;
    }
    tokens += cost;
    index -= 1;
  }

  // The newest message is never summarized: dropping it would leave the run
  // with nothing of the turn it was asked about.
  index = Math.min(index, messages.length - 1);

  return findIndexAtOrAfter(messages, index, "user")
    ?? findLastIndexUpTo(messages, index, "assistant")
    ?? index;
}

function findIndexAtOrAfter(
  messages: readonly AgentMessage[],
  start: number,
  role: Message["role"],
): number | undefined {
  for (let index = Math.max(0, start); index < messages.length; index += 1) {
    if (readRole(messages[index]) === role) {
      return index;
    }
  }

  return undefined;
}

function findLastIndexUpTo(
  messages: readonly AgentMessage[],
  start: number,
  role: Message["role"],
): number | undefined {
  for (let index = Math.min(start, messages.length - 1); index >= 0; index -= 1) {
    if (readRole(messages[index]) === role) {
      return index;
    }
  }

  return undefined;
}

function readRole(message: AgentMessage | undefined): Message["role"] | undefined {
  return (message as unknown as Message | undefined)?.role;
}

export function serializeAgentMessages(messages: readonly AgentMessage[]): string {
  return messages.map((message) => serializeMessage(message as unknown as Message)).join("\n\n");
}

function serializeMessage(message: Message): string {
  const role = message.role;
  if (role === "system") {
    return `[system] ${readContentText(message.content)}\n${JSON.stringify({ sections: message.sections,
      toolsAdded: message.toolsAdded, toolsRemoved: message.toolsRemoved })}`;
  }
  if (role === "user") {
    return `[user] ${readContentText(message.content)}`;
  }
  if (role === "assistant") {
    const text = message.content.map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "thinking") return `(thinking) ${block.thinking}`;
      return `(tool call) ${block.name} ${JSON.stringify(block.arguments)}`;
    }).join("\n");
    return `[assistant] ${text}`;
  }
  return `[tool result] ${readContentText(message.content)}`;
}

function readContentText(content: Message["content"] | AssistantMessage["content"]): string {
  if (typeof content === "string") {
    return content;
  }

  return content
    .map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "thinking") return block.thinking;
      if (block.type === "image") return "[image]";
      return JSON.stringify(block);
    })
    .join("\n");
}

function readLastTimestamp(messages: readonly AgentMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const timestamp = (messages[index] as { timestamp?: unknown }).timestamp;
    if (typeof timestamp === "number") {
      return timestamp;
    }
  }

  return 0;
}

/**
 * Reads the context usage the runtime reports: tokens already in the transcript
 * plus the window the model was configured with.
 */
export function readAgentContextUsage(options: {
  used: number;
  contextWindow: number | undefined;
  source?: AgentContextUsage["source"];
}): AgentContextUsage | undefined {
  const total = options.contextWindow;
  if (total === undefined || !Number.isFinite(total) || total <= 0 || !Number.isFinite(options.used)) {
    return undefined;
  }

  return { used: Math.max(0, Math.round(options.used)), total, ...(options.source && { source: options.source }) };
}
