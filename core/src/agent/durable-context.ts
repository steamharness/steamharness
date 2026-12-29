import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message, SystemMessage, Usage } from "@earendil-works/pi-ai";
import type { ContextView, EntryRecord } from "@earendil-works/pi-durable";

const ZERO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

export function readCompactionSummary(entry: EntryRecord | undefined): string | undefined {
  const content = entry?.model?.[0]?.content;
  const text = typeof content === "string" ? content : content?.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
  return text?.match(/<summary>\n([\s\S]*)\n<\/summary>/)?.[1];
}

export function contextUsageStart(messages: readonly AgentMessage[]): number {
  let start = 0;
  for (const [index, message] of messages.entries()) {
    const reset = (message as { projectContextUsageReset?: number }).projectContextUsageReset;
    if (typeof reset === "number" && Number.isInteger(reset) && reset >= 0) start = Math.max(start, index + 1 + reset);
  }
  return start;
}

export function hasInvalidContextUsage(message: AssistantMessage): boolean {
  return (message as AssistantMessage & { projectContextUsageInvalid?: boolean }).projectContextUsageInvalid === true;
}

/** The adapter estimates from usage fields. Clear stale measurements on its copy only. */
export function withoutStaleContextUsage(messages: readonly Message[]): Message[] {
  const start = contextUsageStart(messages);
  return messages.map((message, index) => message.role === "assistant" && (index < start || hasInvalidContextUsage(message))
    ? { ...message, usage: ZERO_USAGE } : message);
}

export function insertRequestSystemMessage(messages: readonly Message[], guidance: Pick<SystemMessage, "content" | "sections">): Message[] {
  const firstHistoryMessage = messages.findIndex(message => message.role !== "system");
  const index = firstHistoryMessage < 0 ? messages.length : firstHistoryMessage;
  // Keep the leading timestamp so Pi can still use the model's measured context.
  const timestamp = messages[0]?.timestamp ?? Date.now();
  return [...messages.slice(0, index), { role: "system", ...guidance, timestamp }, ...messages.slice(index)];
}

/** Model-visible history, with obsolete pre-compaction measurements invalidated. */
export function durableContextMessages(view: ContextView, streaming?: AssistantMessage): readonly AgentMessage[] {
  const compaction = [...view.entries].reverse().find(entry => entry.kind === "pi.compaction");
  const obsolete = new Set(compaction ? view.contributions.flatMap((messages, index) =>
    view.entries[index]!.id <= compaction.id ? messages : []) : []);
  const messages = view.messages.map(message => message.role === "assistant" && obsolete.has(message)
    ? { ...message, projectContextUsageInvalid: true } : message) as AgentMessage[];
  return withStreamingMessage(messages, streaming);
}

export function withStreamingMessage(messages: readonly AgentMessage[], streaming?: AssistantMessage): readonly AgentMessage[] {
  if (!streaming) return messages;
  const content = JSON.stringify(streaming.content);
  const committed = messages.some(message => message.role === "assistant" && message.timestamp === streaming.timestamp &&
    message.provider === streaming.provider && message.model === streaming.model && JSON.stringify(message.content) === content);
  const stopReason = streaming.stopReason === "error" || streaming.stopReason === "aborted" ? streaming.stopReason : "pending";
  return committed ? messages : [...messages, { ...streaming, stopReason }];
}
