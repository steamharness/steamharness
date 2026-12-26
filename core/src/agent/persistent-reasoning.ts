import type { Api, AssistantMessage, Context, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { supportsPersistentReasoning } from "@steamharness/project-configuration";
import { HarnessError } from "../workflow/errors";
import type { AgentThinkingLevel } from "./effort";
import { persistentRequestError } from "./stream-error";

type Item = Record<string, unknown>;
export interface PersistentTurn {
  id: string;
  deadline?: Item;
  rememberDeadline?(deadline: Item): Promise<void>;
}
export interface PersistentMessage extends AssistantMessage {
  projectPersistent?: { turn?: string; output: Item[] };
}

/** Durable stores this string unchanged in its agent state and request
 * checkpoint. The provider adapter removes the mode before calling pi-ai. */
export function durableThinkingLevel(level: AgentThinkingLevel): ModelThinkingLevel {
  return level as ModelThinkingLevel;
}

export function isPersistent(value: unknown): value is "persistent" {
  return value === "persistent";
}

export function unsupportedPersistent() {
  return new HarnessError({ type: "input_validation", message:
    "Persistent reasoning requires GPT-6.3 Astra on an OpenAI Responses endpoint that supports the hosted clock. Choose another effort or model." });
}

export function persistentFailure(message: AssistantMessage): string | undefined {
  const error = persistentRequestError(message);
  if (!error) return;
  const reason = error.code === "PERSISTENT_CLOCK_UNSUPPORTED"
    ? "This endpoint does not support the hosted clock required by Persistent."
    : "This endpoint does not support Persistent reasoning.";
  // Preserve the HTTP status and a stable code for retry and rendering policy.
  return `API error (${error.status}): ${JSON.stringify({ code: error.code, message: reason + " Choose a fixed effort or a compatible endpoint." })}`;
}

export function supportsPersistentModel(model: Model<Api>): boolean {
  // Custom records only carry the marker after checking their actual adapter.
  return model.api === "steamharness-custom"
    ? model.reasoning && (model.thinkingLevelMap as Item | undefined)?.persistent === "persistent"
    : supportsPersistentReasoning(model.api, model.id, model);
}

function item(value: unknown): value is Item {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Responses uses store:false. The provider's absolute deadline is an output
 * item, never a locally calculated timestamp or a fixed reasoning effort. */
export class PersistentResponse {
  private readonly completed = new Map<number, Item>();
  private output?: Item[];

  constructor(private readonly turn?: PersistentTurn) {}

  async observe(event: unknown): Promise<void> {
    if (!item(event)) return;
    if (event.type === "response.output_item.done" && typeof event.output_index === "number" && item(event.item)) {
      this.completed.set(event.output_index, structuredClone(event.item));
      if (event.item.type === "reasoning_deadline") await this.remember(event.item);
    }
    if ((event.type === "response.completed" || event.type === "response.incomplete") &&
      item(event.response) && Array.isArray(event.response.output) && event.response.output.length) {
      this.output = structuredClone(event.response.output.filter(item));
      const deadline = this.output.filter(value => value.type === "reasoning_deadline").at(-1);
      if (deadline) await this.remember(deadline);
    }
  }

  // Commit the cutoff as soon as it arrives. Even if the stream breaks before
  // an answer or tool call is committed, retrying must not restart the clock.
  private async remember(value: Item): Promise<void> {
    if (!this.turn?.rememberDeadline || (this.turn.deadline && this.turn.deadline.id === value.id)) return;
    await this.turn.rememberDeadline(value);
    this.turn.deadline = structuredClone(value);
  }

  attach(message: PersistentMessage): void {
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      // Mark the failed dispatch for retry policy, never replay partial tools.
      message.projectPersistent = { output: [] };
      return;
    }
    const output = this.output ?? [...this.completed].sort(([a], [b]) => a - b).map(([, value]) => value);
    if (output.length) message.projectPersistent = { ...(this.turn && { turn: this.turn.id }), output };
  }

  apply(body: Item, context: Context, model: Model<Api>): void {
    const reasoning = item(body.reasoning) ? { ...body.reasoning } : {};
    delete reasoning.effort;
    const experimental = item(reasoning.experimental) ? reasoning.experimental : {};
    body.reasoning = { ...reasoning, experimental: { ...experimental, persistent: { deadline: "24h" } } };
    body.store = false;
    body.include = [...new Set([...(Array.isArray(body.include) ? body.include : []), "reasoning.encrypted_content"])];
    body.tools = [...(Array.isArray(body.tools) ? body.tools.filter(tool => !item(tool) || tool.type !== "clock") : []), { type: "clock" }];

    // Match pi's converted assistant items by provider id. Replace each group
    // once, so the exact native order (including clock pairs, phase, encrypted
    // reasoning and hosted searches) precedes the matching local tool results.
    const groups = new Map<string, Item[]>();
    for (const message of context.messages) {
      if (message.role !== "assistant" || message.provider !== model.provider || message.model !== model.id ||
        message.stopReason === "error" || message.stopReason === "aborted") continue;
      const saved = (message as PersistentMessage).projectPersistent;
      if (!saved || saved.turn !== this.turn?.id) continue;
      for (const entry of saved.output) {
        if (typeof entry.id === "string") groups.set(entry.id, saved.output);
        if (entry.type === "function_call" && typeof entry.call_id === "string") groups.set(`call:${entry.call_id}`, saved.output);
      }
    }
    const restored = new Set<Item[]>();
    const input = (Array.isArray(body.input) ? body.input : []).flatMap((entry: Item) => {
      const group = groups.get(String(entry.id)) ?? (entry.type === "function_call" ? groups.get(`call:${entry.call_id}`) : undefined);
      if (!group) return [entry];
      if (restored.has(group)) return [];
      restored.add(group);
      return structuredClone(group);
    });
    // Compaction can remove the response that activated this turn. Retain
    // its exact deadline without replaying any compacted messages or tools.
    if (this.turn?.deadline && !input.some(entry => entry.type === "reasoning_deadline")) {
      const first = input.findIndex(entry => entry.role !== "system" && entry.role !== "developer");
      input.splice(first < 0 ? input.length : first, 0, structuredClone(this.turn.deadline));
    }
    body.input = input;
  }
}
