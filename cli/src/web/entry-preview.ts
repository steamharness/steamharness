import { botTurn, type BotState } from '@steamharness/kanban-project';
import type { RunRecord } from './workflow-workspace';
import type { ProjectCardMetadata } from '@steamharness/project-card-metadata';
import type { OutputItem, Project } from './workflow-types';
import { t } from './localization';

export type PreviewContent = { title?: string; text: string; markdown?: boolean };
export type EntryPreview = {
  kind: 'bot' | 'run' | 'kanban';
  projectCard?: Omit<ProjectCardMetadata, 'iconUrl'>;
  entryId: string;
  status: string;
  id: string;
  requestId?: string;
  question?: string;
  error?: string;
  pending?: string;
  content?: PreviewContent[];
  logs?: string;
  files?: string[];
  steps?: { title: string; status: string }[];
  board?: { nonce: string; path: string };
};

/** Include only local glyph data in a scoped preview, never URLs or the target catalogue. */
export function previewAppearance(project: Pick<Project, 'projectCard' | 'aggregateProjectCard'>) {
  const card = project.projectCard ?? project.aggregateProjectCard;
  if (!card) return {};
  const { icon, iconColor, iconBackgroundColor } = card;
  return { projectCard: { icon, iconColor, iconBackgroundColor } };
}

const text = (value: unknown) => (typeof value === 'string' ? value.slice(0, 65536) : undefined);
function output(items: OutputItem[]) {
  const content: PreviewContent[] = [];
  let remaining = 120_000;
  for (const item of items.slice(-100)) {
    if (item.metadata?.kind === 'entry-card' || item.metadata?.kind === 'agent-part' || item.content == null) continue;
    const value = typeof item.content === 'string' ? item.content : JSON.stringify(item.content, null, 2);
    if (!value) continue;
    const body = value.slice(0, remaining);
    content.push({ title: text(item.title)?.slice(0, 200), text: body, markdown: item.contentType === 'markdown' });
    remaining -= body.length;
    if (!remaining) break;
  }
  return content;
}

/** Never transport the controller, approval form, draft, history, or other turns. */
export function previewBot(state: BotState, requestId?: string): EntryPreview {
  const id = requestId ?? [...state.messages].reverse().find((message) => message.requestId)?.requestId;
  const turn = id && botTurn(state, id);
  if (turn && turn.status === 'missing') throw new Error(t('This resource no longer exists.'));
  const question =
    state.messages.find((message) => message.role === 'user' && message.requestId === id)?.content ??
    state.queue.find((input) => input.requestId === id)?.text;
  const items = (state.messages.find((message) => message.role === 'assistant' && message.requestId === id)?.items ??
    []) as OutputItem[];
  const steps = items
    .flatMap((item) => {
      const meta = item.metadata;
      const tool =
        meta?.kind === 'agent-part' && meta.partType === 'tool' && item.content && typeof item.content === 'object'
          ? (item.content as Record<string, unknown>)
          : undefined;
      const title =
        text(tool?.tool) ??
        text(meta?.toolName) ??
        text(meta?.tool) ??
        (meta?.kind === 'agent-part' ? text(item.title) : undefined);
      return title ? [{ title: title.slice(0, 200), status: text(meta?.status ?? tool?.status) ?? '' }] : [];
    })
    .slice(-30);
  return {
    kind: 'bot',
    entryId: state.entryId,
    id: state.conversationId,
    requestId: id,
    status: turn ? turn.status : 'idle',
    question: text(question),
    steps,
    content: turn && turn.text ? [{ text: text(turn.text)!, markdown: true }] : output(items),
    ...(turn && { error: text(turn.error), pending: text(turn.pendingInput?.title) }),
  };
}

export function previewRun(entryId: string, run: RunRecord, items: OutputItem[], foreign = false): EntryPreview {
  const steps = run.nodes
    .slice(-80)
    .map((node) => ({
      title: text((node.metadata as {title?:unknown}|undefined)?.title ?? node.title ?? node.name ?? node.nodeName ?? node.nodeId ?? node.id)?.slice(0, 200) ?? '',
      status: text(node.status)?.slice(0, 64) ?? '',
    }));
  return {
    kind: 'run',
    entryId,
    id: run.id,
    status: run.status,
    content: output(items),
    ...(!foreign && {
      steps: steps.length ? steps : [{title:run.entrypointId ?? run.title,status:run.status}],
      error: text(run.error),
      pending: text(run.pendingInput?.title),
      logs: run.logs?.slice(-40000),
      files: run.files.slice(0, 100).map((file) => file.name.slice(0, 256)),
    }),
  };
}
