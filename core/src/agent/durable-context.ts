import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message, SystemMessage } from "@earendil-works/pi-ai";
import type { ContextView } from "@earendil-works/pi-durable";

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
