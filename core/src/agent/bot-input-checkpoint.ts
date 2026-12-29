import type { NodeContext } from "../types/index";
import type { AgentImageInput, AgentInput } from "./types";
import { HarnessError } from "../workflow/errors";

export interface PendingBotInput {
  requestId: string;
  prompt: string;
  images?: AgentImageInput[];
  timestamp: number;
}

/**
 * The host has accepted this input, but the engine has not acknowledged it.
 * Keep only user message parts, never runtime settings, credentials, callbacks
 * or tool commands. The conversation lease serializes bootstrap writers.
 */
export class BotInputCheckpoint {
  private readonly key: string;
  private staged = false;
  private previous: PendingBotInput[] = [];

  constructor(private readonly context: NodeContext, engine: "agent" | "llm",
    readonly requestId: string, sessionKey?: string) {
    const { projectId, entryId, actor, conversation } = context;
    this.key = `steamharness.bot.pending:${JSON.stringify([projectId, entryId, actor?.userId, conversation.conversationId, engine, sessionKey])}`;
  }

  get history(): readonly PendingBotInput[] { return this.previous; }

  async stage(input: AgentInput): Promise<void> {
    const { conversation, abortSignal } = this.context;
    if (!conversation.enabled || input.hostInput !== undefined) return;
    abortSignal?.throwIfAborted();
    const saved = (await conversation.getValue()).values[this.key];
    const pending = Array.isArray(saved) ? saved as PendingBotInput[] : [];
    this.previous = pending.filter(turn => turn.requestId !== this.requestId);
    const current: PendingBotInput = {
      requestId: this.requestId, prompt: input.prompt, timestamp: Date.now(),
      ...(input.images?.length && { images: input.images.map(({ mimeType, data }) => ({ mimeType, data })) }),
    };
    await conversation.setValue(this.key, [...this.previous, current]);
    this.staged = true;
  }

  /** Call only after the engine has durably accepted the complete batch. */
  async acknowledge(): Promise<void> {
    if (!this.staged) return;
    await this.context.conversation.setValue(this.key, []);
    this.previous = [];
    this.staged = false;
  }

  async failed(error: unknown): Promise<void> {
    if (!this.staged) return;
    // Explicit Stop, a declined project grant and invalid inputs must not
    // become implicit requests the next time the user opens this chat.
    const cancelled = this.context.abortSignal?.aborted || (error instanceof HarnessError &&
      (error.type === "execution_aborted" || error.type === "input_validation" || error.type === "tool_permission_denied" ||
       error.metadata?.errCode === 40301 || error.metadata?.errCode === 40302));
    if (cancelled) await this.context.conversation.setValue(this.key, this.previous);
  }
}
