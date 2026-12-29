import { locale, t } from '../localization';
import type { ConversationMessage, OutputItem } from '../workflow-types';
import { isInlineConversationImage } from '../conversation-paths';
import { diagnosticText, modelNotice } from './model-notice';
import { isComposerOutputItem } from './output-display';

export type ActivityStatus = 'running' | 'success' | 'failed' | 'stopped' | 'waiting';
export interface AgentActivity {
  kind: string;
  icon: string;
  status: ActivityStatus;
  action: string;
  target?: string;
  label: string;
  title: string;
  sections: { label: string; value: unknown; error?: boolean }[];
  toolName?: string;
  retry?: { cause: string; attempt?: number; progress: string; retryAt?: number; configuration: boolean };
  images?: { src: string; path?: string }[];
}
const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const first = (value: Record<string, unknown>, ...keys: string[]): string | undefined => keys.map((key) => text(value[key])).find(Boolean);
const normalize = (value: string): string => value.replace(/\s+/g, ' ').trim();
const matches = (tool: string, ...names: string[]): boolean => names.some((name) => tool === name || tool.endsWith(`_${name}`));

/** Keep internal continuations in Trace; only connection retries appear in the answer. */
export function isSilentAgentRetry(item: OutputItem): boolean {
  if (!['agent-part', 'opencode-part', 'opencode-retry'].includes(String(item.metadata?.kind))) return false;
  if (item.metadata?.partType && item.metadata.partType !== 'retry') return false;
  let content = record(item.content);
  if (!content && typeof item.content === 'string') { try { content = record(JSON.parse(item.content)); } catch { return false; } }
  return (item.metadata?.partType ?? content?.type) === 'retry' && ['recovery', 'length', 'lost-call'].includes(String(content?.kind));
}

export function visibleConversationItem(item: OutputItem, composer: boolean): boolean {
  return item.metadata?.kind !== 'agent-session' && !isSilentAgentRetry(item) && (!composer || !isComposerOutputItem(item));
}

export function retryStatus(retry: NonNullable<AgentActivity['retry']>, now = Date.now()): string {
  return retry.configuration ? t('Rechecking permissions') : (retry.retryAt ?? 0) > now ? t('Waiting to retry') : t('Retrying');
}

function toolAction(toolName: string, input: Record<string, unknown>): Pick<AgentActivity, 'kind' | 'icon' | 'action' | 'target'> {
  const tool = toolName.toLowerCase().replace(/[-.]/g, '_');
  const path = first(input, 'filePath', 'file_path', 'path', 'file');
  const directory = first(input, 'path', 'directory', 'dir', 'workdir', 'cwd');
  const query = first(input, 'pattern', 'query', 'search', 'text');
  if (tool === 'sleep') { return { kind: 'sleep', icon: 'clock', action: t("Wait"), target: typeof input.seconds === 'number' ? t("{0}s", input.seconds) : undefined }; }
  if (matches(tool, 'read')) { return { kind: 'read', icon: 'book', action: t("Read"), target: path ?? t("File") }; }
  if (matches(tool, 'grep', 'glob', 'search', 'codesearch', 'code_search')) {
    const quoted = query && `\u201c${query}\u201d`;
    return { kind: 'search', icon: 'search', action: t("Search"), target: directory && quoted ? t("{1} in {0}", directory, quoted) : directory || quoted || t("File") };
  }
  if (matches(tool, 'list', 'ls')) { return { kind: 'list', icon: 'folder-opened', action: t("List"), target: directory ? t("Files in {0}", directory) : t("File") }; }
  if (matches(tool, 'bash', 'shell', 'command', 'exec', 'execute', 'exec_command')) {
    return { kind: 'command', icon: 'terminal', action: t("Run"), target: first(input, 'command', 'cmd', 'script') ?? t("Command") };
  }
  if (matches(tool, 'edit', 'replace', 'edit_file')) { return { kind: 'edit', icon: 'edit', action: t("Edit"), target: path ?? t("File") }; }
  if (matches(tool, 'write', 'create_file', 'write_file')) { return { kind: 'write', icon: 'new-file', action: t("Write"), target: path ?? t("File") }; }
  if (matches(tool, 'patch', 'apply_patch', 'multiedit', 'multi_edit')) { return { kind: 'patch', icon: 'diff', action: t("Apply changes"), target: path }; }
  if (matches(tool, 'websearch', 'web_search')) { return { kind: 'web', icon: 'globe', action: t("Search web"), target: query }; }
  if (matches(tool, 'webfetch', 'web_fetch', 'fetch')) { return { kind: 'web', icon: 'globe', action: t("Read web page"), target: first(input, 'url', 'uri') }; }
  if (matches(tool, 'todowrite', 'todo_write', 'todoread', 'todo_read')) { return { kind: 'todo', icon: 'checklist', action: t("Update tasks") }; }
  if (matches(tool, 'task', 'subtask', 'agent')) { return { kind: 'task', icon: 'steamharness-bot', action: t("Run subtask"), target: first(input, 'description', 'title', 'prompt') }; }
  if (matches(tool, 'question')) { return { kind: 'question', icon: 'comment-discussion', action: t("Ask"), target: first(input, 'title', 'question') }; }
  return { kind: 'tool', icon: 'tools', action: t("Call tool"), target: toolName };
}

function activityStatus(value: unknown, message?: ConversationMessage): ActivityStatus {
  const status = ['running', 'pending', 'in_progress'].includes(String(value)) ? 'running'
    : ['failed', 'error'].includes(String(value)) ? 'failed'
      : ['aborted', 'cancelled', 'canceled', 'cleared'].includes(String(value)) ? 'stopped' : 'success';
  if (status !== 'running' || !message) { return status; }
  if (message.pendingInput || message.status === 'waiting_for_input') { return 'waiting'; }
  if (message.status === 'failed' || message.status === 'timed_out') { return 'failed'; }
  if (message.status && message.status !== 'running') { return 'stopped'; }
  return status;
}

function statusTitle(action: string, target: string | undefined, status: ActivityStatus): string {
  if (action === t("Auto-compact context")) {
    return status === 'running' ? t("Auto-compacting context...") : status === 'success' ? t("Context auto-compacted")
      : status === 'failed' ? t("Automatic context compaction failed") : t("Automatic context compaction stopped");
  }
  if (action === t("Compact context")) {
    return status === 'running' ? t("Summarizing context...") : status === 'success' ? t("Context summary completed")
      : status === 'failed' ? t("Context summary failed") : t("Context summary stopped");
  }
  const label = status === 'running' ? t("{0}...", action) : status === 'waiting' ? t("Awaiting confirmation: {0}", action)
    : status === 'failed' ? t("{0} failed", action) : status === 'stopped' ? t("Stopped {0}", action) : action === t("Thinking") ? t("Thought complete") : t("{0}", action);
  return normalize([label, target].filter(Boolean).join(' '));
}

// Agent and OpenCode use the same structured activity contract as Desktop.
export function agentActivity(item: OutputItem, message?: ConversationMessage): AgentActivity | undefined {
  if (isSilentAgentRetry(item)) return;
  const kind = item.metadata?.kind;
  const extraTypes: Record<string, string> = { 'agent-error': 'error', 'opencode-error': 'error', 'opencode-retry': 'retry', 'opencode-diff': 'patch', 'opencode-todo': 'todo', 'opencode-stream-recovery': 'stream_recovery' };
  if (!['agent-part', 'opencode-part'].includes(String(kind)) && !extraTypes[String(kind)]) { return; }
  let content = record(item.content);
  if (!content && typeof item.content === 'string') { try { content = record(JSON.parse(item.content)); } catch { return; } }
  if (!content) { return; }
  const type = extraTypes[String(kind)] ?? item.metadata?.partType ?? content.type;
  if (type === 'text' || type === 'plan') { return; }
  // An idle /compact can still be running after the preceding answer has settled.
  const status = activityStatus(item.metadata?.status ?? content.status, type === 'compaction' && message?.status === 'success' ? undefined : message);
  const toolName = type === 'tool' ? text(content.tool) : undefined;
  const sections: AgentActivity['sections'] = [];
  if (type === 'compaction') {
    const action = content.auto === true ? t("Auto-compact context") : t("Compact context");
    const title = statusTitle(action, undefined, status);
    const reason = item.metadata?.reason === 'threshold' ? t('Context reached the compaction threshold')
      : item.metadata?.reason === 'overflow' ? t('The model reported a context overflow')
      : content.auto === false ? t('Manual request') : undefined;
    if (reason) sections.push({ label: t('Trigger'), value: reason });
    if (text(content.summary)) sections.push({ label: t('Context summary'), value: content.summary });
    if (text(content.error)) sections.push({ label: t('Error'), value: content.error, error: true });
    return { kind: 'compaction', icon: 'fold', action, title, label: title, status, sections };
  }
  if (type === 'retry') {
    const reason = text(content.reason) ?? text(content.message) ?? '';
    const configuration = content.kind === 'configuration';
    const cause = configuration ? t('Permission check') : modelNotice(reason)?.summary ?? t('Model request failed');
    const attempt = typeof content.attempt === 'number' && Number.isSafeInteger(content.attempt) ? content.attempt : undefined;
    const progress = attempt ? `${attempt}${Number.isSafeInteger(content.maxAttempts) ? `/${content.maxAttempts}` : ''}` : '';
    const retryAt = typeof content.retryAt === 'number' && Number.isSafeInteger(content.retryAt) ? content.retryAt : undefined;
    if (reason) sections.push({ label: t('Technical details'), value: diagnosticText(reason) });
    const title = progress ? `${cause} · ${t('Retry {0}', progress)}` : cause;
    return { kind:'retry', icon:'refresh', status, action:t('Retry'), label:cause, title, sections, retry:{cause,attempt,progress,retryAt,configuration} };
  }
  let descriptor: Pick<AgentActivity, 'kind' | 'icon' | 'action' | 'target'>;
  let sleepTitle: string | undefined;
  let images: AgentActivity['images'];
  if (type === 'tool') {
    const input = record(content.input) ?? {};
    descriptor = toolAction(toolName ?? item.title ?? 'tool', input);
    if (Object.keys(input).length) { sections.push({ label: t("Parameters"), value: input }); }
    else if (content.rawInput !== undefined) { sections.push({ label: t("Parameters"), value: content.rawInput }); }
    if (descriptor.kind === 'sleep') {
      const output = record(content.output), details = record(output?.details) ?? output;
      const formatTime = (value: unknown): string | undefined => typeof value === 'number' && Number.isFinite(value) && Number.isFinite(new Date(value).getTime())
        ? new Date(value).toLocaleString(locale(), { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short' }) : undefined;
      const expectedEnd = formatTime(details?.wakeAt), actualEnd = formatTime(details?.endedAt ?? item.metadata?.endedAt);
      if (expectedEnd) { sections.push({ label: t("Expected end time"), value: expectedEnd }); }
      if (actualEnd) { sections.push({ label: t("Actual end time"), value: actualEnd }); }
      if (status === 'running' && expectedEnd) { sleepTitle = t("Waiting until {0}", expectedEnd); }
      if (status === 'success' && actualEnd) { sleepTitle = t("Wait completed at {0}", actualEnd); }
    }
    const output = record(content.output);
    if (Array.isArray(output?.content) && output.content.some(part => part?.type === 'image')) {
      const path = first(record(output.details) ?? {}, 'path', 'absolutePath') ?? first(input, 'filePath', 'file_path', 'path', 'file');
      const parts = output.content.map(part => {
        if (part?.type !== 'image') return part;
        const { data, mimeType } = part;
        if (status === 'success' && typeof data === 'string' && typeof mimeType === 'string' && isInlineConversationImage(mimeType, data.length)
          && /^[a-z\d+/]+={0,2}$/i.test(data)) {
          (images ??= []).push({ src: `data:${mimeType};base64,${data}`, path });
        }
        return { type: 'image', mimeType };
      });
      sections.push({ label: t('Result'), value: { ...output, content: parts } });
    } else if (content.output !== undefined) { sections.push({ label: t("Result"), value: content.output }); }
    if (content.error !== undefined) { sections.push({ label: t("Error"), value: content.error, error: true }); }
    if (Array.isArray(content.attachments) && content.attachments.length) { sections.push({ label: t("Attachment"), value: content.attachments }); }
  } else {
    const descriptors: Record<string, Pick<AgentActivity, 'kind' | 'icon' | 'action'>> = {
      reasoning: { kind: 'reasoning', icon: 'lightbulb', action: t("Thinking") },
      stream_recovery: { kind: 'retry', icon: 'refresh', action: t("Reconnect") },
      patch: { kind: 'patch', icon: 'diff', action: t("Apply changes") },
      file: { kind: 'file', icon: 'file', action: t("Generated file") },
      todo: { kind: 'todo', icon: 'checklist', action: t("Update tasks") },
      agent: { kind: 'task', icon: 'steamharness-bot', action: t("Run subtask") },
      subtask: { kind: 'task', icon: 'steamharness-bot', action: t("Run subtask") },
      error: { kind: 'error', icon: 'error', action: t("Agent run") },
    };
    descriptor = descriptors[String(type)];
    if (!descriptor) { return; }
    const value = type === 'reasoning' ? content.text : content;
    if (value !== undefined && value !== '') {
      sections.push({ label: type === 'reasoning' ? t("Reasoning") : type === 'error' ? t("Error") : t("Details"), value, error: type === 'error' });
    }
    if (type === 'file') { descriptor = { ...descriptor, target: first(content, 'filename', 'path', 'name') }; }
  }
  const resolvedStatus = type === 'error' ? 'failed' : status;
  return { ...descriptor, ...(toolName && { toolName }), ...(images && { images }), status: resolvedStatus, label: statusTitle(descriptor.action, undefined, resolvedStatus), title: sleepTitle ?? statusTitle(descriptor.action, descriptor.target, resolvedStatus), sections };
}

export function activeAgentActivity(message: ConversationMessage, composer = true): AgentActivity | undefined {
  const items = message.items ?? [];
  let latest = true;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (!visibleConversationItem(item, composer)) continue;
    if (!latest && item.metadata?.partType === 'retry') continue;
    const activity = agentActivity(item, message);
    if (latest && activity?.retry && message.status === 'running' && !message.pendingInput && !message.cancelRequested) {
      const label = retryStatus(activity.retry);
      return { ...activity, label, title:label, status:'running' };
    }
    if (activity?.status === 'running' || activity?.status === 'waiting') { return activity; }
    latest = false;
  }
}

export function activityGroupSummary(activities: AgentActivity[], neutralActivities = false): { title: string; status: ActivityStatus } {
  const latest = activities.at(-1);
  if (latest?.retry) return { title:latest.title, status:latest.status };
  if (activities[0]?.images) {
    const count = activities.reduce((total, activity) => total + (activity.images?.length ?? 0), 0);
    return { title: count === 1 ? t('Viewed 1 image') : t('Viewed {0} images', count), status: 'success' };
  }
  if (activities.length === 1 && activities[0].kind === 'sleep') { return { title: activities[0].title, status: activities[0].status }; }
  const active = [...activities].reverse().find((activity) => activity.status === 'running' || activity.status === 'waiting');
  // A nonzero command exit still counts as a finished step in the Bot transcript.
  const failures = activities.filter(activity => activity.status === 'failed');
  const ran = neutralActivities ? failures.filter(activity => activity.kind === 'command').length : 0;
  const completed = activities.filter(activity => activity.status === 'success').length + ran;
  if (active) { return { title: t("{0} \u00B7 {1}/{2} items", active.kind === 'sleep' ? active.title : statusTitle(active.action, undefined, active.status), completed, activities.length), status: active.status }; }
  const stopped = activities.some((activity) => activity.status === 'stopped');
  const labels: Record<string, string> = { read: t("Read file"), search: t("Search content"), list: t("List files"), command: t("Run command"), edit: t("Edit file"), write: t("Write file"), patch: t("Apply changes") };
  const actions = [...new Set(activities.map((activity) => labels[activity.kind] ?? activity.action))];
  const title = failures.length > ran ? t("Run records \u00B7 {0} items, {1} failed", activities.length, failures.length - ran)
    : stopped ? t("Stopped \u00B7 {0}/{1} items completed", completed, activities.length)
      : t("{0}{1} \u00B7 {2} items", actions.slice(0, 3).join(t(", ")), actions.length > 3 ? t(" and others") : '', activities.length);
  return { title, status: failures.length ? 'failed' : stopped ? 'stopped' : 'success' };
}

export function activityValueText(value: unknown): string {
  if (typeof value === 'string') { return value; }
  const output = record(value);
  if (Array.isArray(output?.content) && output.content.length > 0 && output.content.every((part) => record(part)?.type === 'text' && typeof record(part)?.text === 'string')) {
    return output.content.map((part) => record(part)!.text).join('\n\n') + (output.details !== undefined ? `\n\n${JSON.stringify(output.details, null, 2)}` : '');
  }
  return JSON.stringify(value, null, 2) ?? '';
}
