import type { AgentSessionTurn } from 'steamharness/agent';
import { t } from '../localization';
import { compactionInput, conversationMessageRequestId, conversationModelName, outputText, projectParameters, type ConversationMessage, type ConversationQueuedInput, type ConversationSession, type OutputItem, type Project, type ResolvedInput } from '../workflow-types';

export interface ConversationTimelineRow {
  id: string;
  message: ConversationMessage;
  replaces?: string;
  previous?: boolean;
  planHistory?: boolean;
  progress?: ConversationMessage;
}
interface Boundary {
  message: ConversationMessage;
  requestId: string;
  turn?: AgentSessionTurn;
}
interface OutputCut {
  items: Set<string>;
  text: string;
}

/** Split presentation only: a steering input still belongs to its original Agent turn. */
export class ConversationTimeline {
  private scope = '';
  private readonly cuts = new Map<string, OutputCut>();

  project(scope: string, session: ConversationSession, promoted: ConversationQueuedInput[] = [], project?: Project): ConversationTimelineRow[] {
    if (this.scope !== scope) { this.scope = scope; this.cuts.clear(); }
    const promotionRequests = new Set(promoted.map(input => input.requestId ?? input.id));
    const confirmed = promotionRequests.size ? new Set(session.messages.map(conversationMessageRequestId)) : undefined;
    const awaitingPromotion = promoted.filter(input => !compactionInput(input) && !confirmed?.has(input.requestId ?? input.id));
    const pendingPromotions = new Set(awaitingPromotion.map(input => input.requestId ?? input.id));
    const turns = session.agent?.turns.filter(turn => turn.conversationId === (session.agentConversationId ?? session.agent?.conversationId)) ?? [];
    const boundaries = new Map<string, Boundary>();
    for (const message of session.messages) {
      if (message.role !== 'user' || message.status !== 'steer') continue;
      const requestId = conversationMessageRequestId(message);
      if (requestId) boundaries.set(requestId, { requestId, message, turn: turns.find(turn => turn.requestId === requestId) });
    }
    const queued = session.queuedInputs ?? [];
    const pending = turns.filter(turn => turn.mode === 'steer' && turn.status === 'queued' && !turn.hiddenInput && !pendingPromotions.has(turn.requestId))
      .map(turn => queued.find(input => (input.requestId ?? input.id) === turn.requestId)
        ?? { id: turn.requestId, text: turn.prompt, params: {}, attachments: [], createdAt: turn.startedAt ?? session.updatedAt ?? 0 });
    for (const input of pending) {
      const requestId = input.requestId ?? input.id;
      if (boundaries.has(requestId) || session.messages.some(message => message.role === 'user'
        && (message.sessionRequestId === requestId || message.input?.requestId === requestId))) continue;
      boundaries.set(requestId, { requestId, turn: turns.find(turn => turn.requestId === requestId), message: {
        id: `steer:${requestId}`, role: 'user', status: 'steer', content: input.text, createdAt: input.createdAt,
        sessionRequestId: requestId, attachments: input.attachments, references: input.references,
      } });
    }
    for (const requestId of this.cuts.keys()) if (!boundaries.has(requestId)) this.cuts.delete(requestId);
    const answers = session.messages.filter(message => message.role === 'assistant');
    const byAnswer = new Map<ConversationMessage, Boundary[]>();
    const unassigned: Boundary[] = [];
    for (const boundary of boundaries.values()) {
      const position = boundary.turn?.entryId;
      const source = position === undefined ? undefined : turns.filter(turn => turn.mode !== 'steer' && turn.entryId !== undefined
        && turn.entryId < position && (turn.answerId === undefined || turn.answerId > position)).sort((a, b) => b.entryId! - a.entryId!)[0];
      const answer = (source && answers.find(message => message.sessionRequestId === source.requestId
        || source.requestId === (message.agentAnchorRequestId ?? message.runId)
        || source.requestId.startsWith(`${message.agentAnchorRequestId ?? message.runId}:`)))
        || answers.filter(message => !boundary.message.createdAt || !message.createdAt || message.createdAt <= boundary.message.createdAt).at(-1);
      if (!answer) { unassigned.push(boundary); continue; }
      const list = byAnswer.get(answer) ?? [];
      list.push(boundary); byAnswer.set(answer, list);
    }
    const rows: ConversationTimelineRow[] = [];
    for (const [index, original] of session.messages.entries()) {
      if (original.role === 'user' && original.status === 'steer') continue;
      const id = original.id ?? `${index}:${original.role}`;
      const message = original.role === 'assistant' ? projectPlanReplies(rows, id, original, turns) : original;
      const requestId = promotionRequests.size ? conversationMessageRequestId(message) : undefined;
      const replaces = requestId && promotionRequests.has(requestId) && promotionId(requestId, message.role);
      const list = byAnswer.get(original);
      if (!list?.length) { rows.push({ id, message, ...(replaces && { replaces }) }); continue; }
      list.sort((a, b) => a.turn?.entryId !== undefined && b.turn?.entryId !== undefined
        ? a.turn.entryId - b.turn.entryId : (a.message.createdAt ?? 0) - (b.message.createdAt ?? 0));
      const cuts = list.map(boundary => {
        let cut = this.cuts.get(boundary.requestId);
        if (!cut) {
          cut = { items: new Set((message.items ?? []).map((item, i) => item.id ?? String(i))), text: message.content };
          this.cuts.set(boundary.requestId, cut);
        }
        return cut;
      });
      const segments: OutputItem[][] = Array.from({ length: list.length + 1 }, () => []);
      for (const [i, item] of (message.items ?? []).entries()) {
        // Durable output IDs contain the ledger position, so reopening history
        // reconstructs the same boundaries even without a live UI checkpoint.
        const entryId = item.id?.startsWith('agent-session-') ? Number(item.id.match(/-(\d+)-(?:\d+|retry|compaction|sources|search-.*)$/)?.[1]) : NaN;
        const startedAt = item.metadata?.startedAt;
        let segment = 0;
        for (const [j, boundary] of list.entries()) {
          const after = Number.isFinite(entryId) && boundary.turn?.entryId !== undefined ? entryId > boundary.turn.entryId
            : typeof startedAt === 'number' && boundary.message.createdAt !== undefined ? startedAt >= boundary.message.createdAt
              : !cuts[j].items.has(item.id ?? String(i));
          if (after) segment = j + 1;
        }
        segments[segment].push(item);
      }
      for (let i = 0; i <= list.length; i++) {
        if (i) rows.push({ id: `steer:${list[i - 1].requestId}`, message: list[i - 1].message });
        const previous = i < list.length;
        let content = outputText(segments[i]);
        if (!message.items?.length) {
          const start = i ? cuts[i - 1].text : '';
          const end = previous ? cuts[i].text : message.content;
          content = end.startsWith(start) ? end.slice(start.length) : end;
        }
        rows.push({ id: i ? `${id}:after:${list[i - 1].requestId}` : id, ...(!i && replaces && { replaces }), previous, progress: previous ? undefined : message, message: {
          ...message, items: segments[i], content,
          ...(previous ? { status: 'interrupted', error: undefined, pendingInput: undefined, submittingInput: undefined,
            cancelRequested: false, tokenUsage: undefined, timers: undefined, resolvedInputs: undefined } : {}),
        } });
      }
    }
    for (const boundary of unassigned) rows.push({ id: `steer:${boundary.requestId}`, message: boundary.message });
    // Send now starts a new reply. Never project cancellation of the old reply onto the preview.
    for (const input of awaitingPromotion) {
      const requestId = input.requestId ?? input.id;
      rows.push({ id: promotionId(requestId, 'user'), message: { role: 'user', content: input.text, createdAt: input.createdAt,
        attachments: input.attachments, references: input.references } },
      { id: promotionId(requestId, 'assistant'), message: { role: 'assistant', content: '', status: 'sending',
        createdAt: input.createdAt, model: conversationModelName(input, project && projectParameters(project, input.entrypointId).fields) } });
    }
    return rows;
  }
}

function planReply(input: ResolvedInput): string | undefined {
  if (input.request?.metadata?.type !== 'agent-plan-approval') return;
  const instructions = typeof input.values.instructions === 'string' && input.values.instructions.trim() ? input.values.instructions : '';
  if (input.values.decision === 'decline') return instructions || t('Please revise the plan.');
  if (input.values.decision === 'approve') return [t('Please implement the plan.'), instructions].filter(Boolean).join('\n\n');
}

function turnMetrics(turn: AgentSessionTurn | undefined, fallback: number | undefined, usage: ConversationMessage['tokenUsage']) {
  return {
    createdAt: turn?.startedAt ?? fallback,
    durationMs: turn?.startedAt !== undefined && turn.endedAt !== undefined ? Math.max(0, turn.endedAt - turn.startedAt) : undefined,
    tokenUsage: usage && turn?.usage ? { ...usage, run: { ...turn.usage } } : undefined,
  };
}

// The worker resumes the same run. Only its last visible reply owns the real
// message ID, prompt and run actions; earlier plans stay in the conversation.
function projectPlanReplies(rows: ConversationTimelineRow[], id: string, message: ConversationMessage, turns: AgentSessionTurn[]): ConversationMessage {
  if (message.submittingInput?.request?.metadata?.type !== 'agent-plan-approval'
    && !message.resolvedInputs?.some(input => input.request?.metadata?.type === 'agent-plan-approval')) return message;
  const inputs = [...new Map([...(message.resolvedInputs ?? []), ...(message.submittingInput ? [message.submittingInput] : [])]
    .map(input => [input.requestId, input])).values()];
  // A replayed receipt may arrive after a newer decision. Use the captured
  // output boundary rather than arrival order or the model's internal prompts.
  const items = message.items ?? [];
  const positions = new Map(items.map((item, index) => [item.id ?? String(index), index]));
  const ordered = inputs.map(input => {
    let end = 0;
    for (const key of input.precedingOutputItemIds ?? []) {
      const index = positions.get(key);
      if (index !== undefined && !items[index].display) end = Math.max(end, index + 1);
    }
    return { input, end };
  }).sort((a, b) => a.end - b.end || Date.parse(a.input.submittedAt) - Date.parse(b.input.submittedAt));
  let start = 0, createdAt = message.createdAt;
  let receipts: ResolvedInput[] = [];
  const anchor = message.agentAnchorRequestId ?? message.runId ?? id;
  const related = turns.filter(turn => turn.requestId === anchor || turn.requestId.startsWith(`${anchor}:`));
  let turn = related.at(0);
  for (const { input, end } of ordered) {
    const text = planReply(input);
    if (!text) { receipts.push(input); continue; }
    // Older records may not carry output IDs. Match only an actual plan card.
    const boundary = end || items.findIndex((item, index) => index >= start && item.metadata?.plan === true) + 1;
    if (boundary <= start) { receipts.push(input); continue; }
    const segment = items.slice(start, boundary).filter(item => !item.display);
    const key = `${id}:plan:${input.requestId}`;
    rows.push({ id: key, planHistory: true, message: {
      id: key, role: 'assistant', status: 'success', items: segment, content: outputText(segment),
      contextEpoch: message.contextEpoch, model: message.model, resolvedInputs: receipts,
      ...turnMetrics(turn, createdAt, message.tokenUsage),
    } });
    const submittedAt = Date.parse(input.submittedAt);
    createdAt = Number.isFinite(submittedAt) ? submittedAt : undefined;
    rows.push({ id: `${key}:input`, message: { id: `${key}:input`, role: 'user', content: text, createdAt, contextEpoch: message.contextEpoch } });
    start = boundary; receipts = [];
    turn = related.find(turn => turn.requestId.endsWith(`:plan:${input.requestId}`));
  }
  if (!start) return message;
  const remaining = items.filter((item, index) => index >= start || item.display);
  const submitting = message.submittingInput;
  return { ...message, items: remaining, content: outputText(remaining), ...turnMetrics(turn, createdAt, message.tokenUsage),
    resolvedInputs: receipts.filter(input => input !== submitting), submittingInput: submitting && receipts.includes(submitting) ? submitting : undefined,
  };
}

function promotionId(requestId: string, role: ConversationMessage['role']): string {
  return `promotion:${requestId}:${role}`;
}
