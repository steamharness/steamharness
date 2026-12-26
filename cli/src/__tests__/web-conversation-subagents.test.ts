// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { initI18n } from '@steamharness/i18n';
import type { AgentSessionSnapshot, AgentSessionTask } from 'steamharness/agent';
import { childConversationSubagent, ChildConversationStatus, conversationSubagents } from '../web/ui/conversation-subagents';
import { ConversationOutput } from '../web/ui/conversation-output';

const task = (id: number, values: Partial<AgentSessionTask> = {}): AgentSessionTask => ({
  id, conversationId: 1, kind: 'project.delegation', label: `Video ${id}`, status: 'waiting', phase: 'wait',
  background: true, stopping: false, blockedOn: [], ...values,
});
const snapshot = (): AgentSessionSnapshot => ({
  ownerId: 'owner', conversationId: 1,
  conversations: [{ id: 1 }, { id: 2, parentId: 1 }, { id: 3, parentId: 1, forkEntryId: 6 }],
  tasks: [task(10, { childConversationId: 2, agent: { taskId: 10, workId: 'video', agentId: 'researcher', label: 'Research video',
    status: 'waiting', attempt: 2, childConversationId: 2, progress: { completed: 2, total: 3, phase: 'evidence' } } }),
  task(11, { status: 'running', phase: 'create' }), task(20, { conversationId: 2, kind: 'pi.tool', toolName: 'read', label: 'Read evidence' }),
  task(21, { kind: 'pi.tool', toolName: 'subagent' }), task(30, { conversationId: 3 })],
  history: [task(12, { status: 'completed', details: { status: 'completed', result: 'Saved evidence' }, childConversationId: 2 }),
    task(13, { status: 'faulted', details: { status: 'faulted', error: { message: 'Provider unavailable' } } })],
} as AgentSessionSnapshot);

const outputs: ConversationOutput[] = [];
afterEach(() => { for (const output of outputs.splice(0)) output.dispose(); document.body.replaceChildren(); initI18n({ preference: 'en' }); vi.useRealTimers(); });
function mount() {
  const root = document.createElement('div'), open = vi.fn(); document.body.append(root);
  const output = new ConversationOutput(root, { copy() {}, plan() {}, file() {}, image() {}, resource() {}, subagent: open }); outputs.push(output);
  const render = (frame: AgentSessionSnapshot | undefined, status = 'running', connected = true, scope?: number) => {
    output.update({ role: 'assistant', content: 'Coordinator update', status }, 'project', 'entry', 'session', []);
    output.updateSubagents(conversationSubagents(frame, scope, connected));
  };
  return { root, open, output, render };
}

it('counts actual delegations once, resolves anonymous children and isolates conversations and independent forks', () => {
  const frame = snapshot(); frame.history.push(task(10, { status: 'failed' }));
  const model = conversationSubagents(frame, undefined, true)!;
  expect(model.tasks.map(task => task.id)).toEqual([10, 11, 12, 13]);
  expect(model.tasks.map(task => task.status)).toEqual(['running', 'queued', 'completed', 'failed']);
  expect(model.tasks[0]).toMatchObject({ role: 'researcher', childId: 2, activity: 'Read evidence', attempt: 2, progress: { completed: 2, total: 3 } });
  expect(model.tasks[2]).toMatchObject({ childId: 2, result: 'Saved evidence' });
  expect(model.tasks[3].error).toBe('Provider unavailable');
  expect(conversationSubagents(frame, 2, true)).toBeUndefined();
  expect(conversationSubagents(frame, 3, true)!.tasks.map(task => task.id)).toEqual([30]);
  expect(conversationSubagents(undefined, undefined, true)).toBeUndefined();
  frame.conversations = frame.conversations.filter(conversation => conversation.id !== 2);
  expect(conversationSubagents(frame, 1, true)!.tasks[2].childId).toBeUndefined();
});

it('keeps the response label, discloses real progress and preserves row identity, focus and expansion through completion', () => {
  const { root, open, render } = mount(), frame = snapshot(); render(frame);
  const button = root.querySelector<HTMLButtonElement>('.subagents-button')!, panel = root.querySelector<HTMLElement>('.subagents-panel')!;
  expect(root.querySelector('.pending-label')!.textContent).toBe('Responding...');
  expect(button.parentElement).toBe(root.querySelector('.pending'));
  expect(button.textContent).toContain('1 Running'); expect(button.textContent).toContain('1 Queued'); expect(button.textContent).toContain('1 Failed');
  expect(panel.hidden).toBe(true); expect(panel.querySelectorAll('.subagent-task')).toHaveLength(0);
  button.click(); expect(panel.hidden).toBe(false); expect(button.getAttribute('aria-expanded')).toBe('true');
  const row = panel.querySelector<HTMLDetailsElement>('[data-task-id="10"]')!; row.open = true;
  expect(row.textContent).toContain('Role: researcher'); expect(row.textContent).toContain('Read evidence'); expect(row.textContent).toContain('2/3 completed');
  const link = row.querySelector<HTMLButtonElement>('.subagent-open')!; link.focus(); link.click(); expect(open).toHaveBeenLastCalledWith(2, 'owner');
  const list = panel.querySelector('.subagents-list')!; list.scrollTop = 120;
  frame.tasks[0].agent!.progress!.completed = 3; render(frame);
  expect(root.querySelector('[data-task-id="10"]')).toBe(row); expect(row.open).toBe(true); expect(document.activeElement).toBe(link); expect(list.scrollTop).toBe(120);
  expect(row.textContent).toContain('3/3 completed');
  render(frame, 'success'); expect(root.querySelector('.pending')).toBeNull(); expect(button.isConnected).toBe(true); expect(row.open).toBe(true);
  expect(root.querySelector('.subagents-summary')!.contains(button)).toBe(true);
  expect(root.querySelector('[data-task-id="13"]')!.textContent).toContain('Provider unavailable');
  panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); expect(panel.hidden).toBe(true); expect(document.activeElement).toBe(button);
});

it('shows the model failure and next step for a failed child without replacing its recorded error', () => {
  initI18n({ preference:'zh-CN' });
  const {root,render} = mount(), frame = snapshot();
  const message = 'provider API error (429): {"code":"insufficient_quota","reason":"DAILY_LIMIT_EXCEEDED"}';
  frame.history[1].details = {status:'faulted',error:{message}};
  render(frame);
  root.querySelector<HTMLButtonElement>('.subagents-button')!.click();
  const visible = root.querySelector('[data-task-id="13"] .subagent-error')?.textContent;
  expect(visible).toContain('今日模型额度已用完');
  expect(visible).toContain('重置');
  expect(visible).not.toContain('API error');
  expect(conversationSubagents(frame, 1, true)?.tasks[3].error).toBe(message);
});

it('retains last known state offline, disables navigation, and uses the current owner after reconnect', () => {
  const { root, open, render } = mount(), frame = snapshot(); render(frame); root.querySelector<HTMLButtonElement>('.subagents-button')!.click();
  const row = root.querySelector<HTMLDetailsElement>('[data-task-id="10"]')!; row.open = true;
  render(frame, 'success', false);
  const link = row.querySelector<HTMLButtonElement>('.subagent-open')!; expect(link.disabled).toBe(true); link.click(); expect(open).not.toHaveBeenCalled();
  expect(root.querySelector('.subagents-connection')).toBeNull();
  expect(root.querySelector<HTMLButtonElement>('.subagents-button')!.title).toBe('Showing the last known task state.');
  frame.ownerId = 'replacement'; render(frame, 'success'); expect(row.open).toBe(true); expect(link.disabled).toBe(false);
  link.click(); expect(open).toHaveBeenLastCalledWith(2, 'replacement');
  render(frame, 'success', true, 3); expect(root.querySelector<HTMLElement>('.subagents-panel')!.hidden).toBe(true);
  root.querySelector<HTMLButtonElement>('.subagents-button')!.click(); expect(root.querySelector('[data-task-id="10"]')).toBeNull();
  render(undefined); expect(root.querySelector('.subagents-button')).toBeNull(); expect(root.querySelector('.subagents-panel')).toBeNull();
});

it.each(['en', 'zh-CN'] as const)('renders localized labels in %s and preserves literal user content', language => {
  initI18n({ preference: language });
  const { root, render } = mount(), frame = snapshot(); frame.tasks[0].label = '<img src=x onerror=alert(1)>';
  frame.tasks[0].agent!.label = frame.tasks[0].label; render(frame); root.querySelector<HTMLButtonElement>('.subagents-button')!.click();
  expect(root.querySelector('.subagents-button')!.textContent).toContain(language === 'en' ? 'Subagents' : '子 Agent');
  expect(root.querySelector('.subagent-meta')!.textContent).toContain(language === 'en' ? 'Role: researcher' : '角色：researcher');
  expect(root.querySelector('.subagent-title')!.textContent).toBe(frame.tasks[0].label); expect(root.querySelector('img')).toBeNull();
});

it('marks interrupted outstanding work without changing successful history', () => {
  const model = conversationSubagents(snapshot(), undefined, true, true)!;
  expect(model.tasks.map(task => task.status)).toEqual(['interrupted', 'interrupted', 'completed', 'failed']);
});

it.each(['en', 'zh-CN'] as const)('shows execution duration and total tokens on the right in %s, retaining status in the icon and details', language => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(100_000); initI18n({ preference: language });
  const { root, output, render } = mount(), frame = snapshot(); frame.capturedAt = 90_000;
  frame.tasks[0].startedAt = 10_000; frame.tasks[0].usage = { totalTokens: 12345 } as AgentSessionTask['usage'];
  frame.history[0].startedAt = 10_000; frame.history[0].endedAt = 72_000; frame.history[0].usage = { totalTokens: 700 } as AgentSessionTask['usage'];
  render(frame); root.querySelector<HTMLButtonElement>('.subagents-button')!.click();
  const active = root.querySelector<HTMLElement>('[data-task-id="10"]')!, finished = root.querySelector<HTMLElement>('[data-task-id="12"]')!;
  expect(active.querySelector('.subagent-metrics')!.textContent).toBe(language === 'en' ? '1m 30s · 12,345 tokens' : '1 分 30 秒 · 12,345 tokens');
  expect(active.querySelector('.subagent-icon')!.getAttribute('aria-label')).toBe(language === 'en' ? 'Running' : '运行中');
  expect(active.querySelector('.subagent-meta')!.textContent).toContain(language === 'en' ? 'Running' : '运行中');
  expect(active.querySelector('.subagent-status')).toBeNull();
  const finalMetrics = finished.querySelector('.subagent-metrics')!.textContent;
  vi.setSystemTime(120_000); output.tick();
  expect(active.querySelector('.subagent-metrics')!.textContent).toContain(language === 'en' ? '1m 50s' : '1 分 50 秒');
  expect(finished.querySelector('.subagent-metrics')!.textContent).toBe(finalMetrics);
  expect(root.querySelector('[data-task-id="11"] .subagent-metrics')!.textContent).toBe('— · — tokens');
  render(frame, 'success', false); vi.setSystemTime(200_000); output.tick();
  expect(active.querySelector('.subagent-metrics')!.textContent).toContain(language === 'en' ? '1m 20s' : '1 分 20 秒');
  output.updateSubagents(conversationSubagents(frame, 1, true, true)); output.tick();
  expect(active.querySelector('.subagent-metrics')!.textContent).toContain(language === 'en' ? '1m 20s' : '1 分 20 秒');
  frame.tasks[0].status = 'failed'; frame.tasks[0].endedAt = 80_000; frame.tasks[0].usage!.totalTokens = 14567;
  render(frame, 'success');
  expect(active.querySelector('.subagent-metrics')!.textContent).toBe(language === 'en' ? '1m 10s · 14,567 tokens' : '1 分 10 秒 · 14,567 tokens');
  expect(active.querySelector('.subagent-icon')!.getAttribute('aria-label')).toBe(language === 'en' ? 'Failed' : '失败');
  // Hosts can keep project token-usage display disabled without hiding timing.
  output.updateSubagents({ ...conversationSubagents(frame, 1, true)!, displayUsage: false });
  expect(active.querySelector('.subagent-metrics')!.textContent).not.toContain('tokens');
});

it('distinguishes a stop request from a settled cancellation and blocked or queued work', () => {
  const frame = snapshot(); frame.tasks[0].stopping = true; frame.tasks[1].status = 'blocked'; frame.tasks[1].phase = 'wait';
  frame.history[0].status = 'aborted';
  expect(conversationSubagents(frame, undefined, true)!.tasks.map(task => task.status)).toEqual(['stopping', 'waiting', 'stopped', 'failed']);
});

it('keeps newly active work above history and preserves focused details when a task moves after settlement', () => {
  const { root, render } = mount(), frame = snapshot(); frame.tasks.push(task(99, { childConversationId: 2 })); render(frame);
  root.querySelector<HTMLButtonElement>('.subagents-button')!.click();
  expect(Array.from(root.querySelectorAll('.subagent-task'), row => row.getAttribute('data-task-id'))).toEqual(['10', '11', '99', '12', '13']);
  const row = root.querySelector<HTMLDetailsElement>('[data-task-id="10"]')!; row.open = true;
  const link = row.querySelector<HTMLButtonElement>('.subagent-open')!; link.focus(); frame.tasks[0].status = 'completed'; render(frame);
  expect(Array.from(root.querySelectorAll('.subagent-task'), row => row.getAttribute('data-task-id'))).toEqual(['11', '99', '10', '12', '13']);
  expect(document.activeElement).toBe(link); expect(row.open).toBe(true);
});

it('distinguishes unconfirmed media outcomes from ordinary failures, cancellation and verified completion', () => {
  const { root, render } = mount(), frame = snapshot();
  frame.tasks[0].status = 'failed'; frame.tasks[0].agent!.progress = { completed: 0, total: 3, phase: 'needs_review' };
  frame.tasks[0].agent!.error = 'MEDIA_RESULT_UNKNOWN: Headers Timeout Error token=private-value';
  render(frame, 'success'); root.querySelector<HTMLButtonElement>('.subagents-button')!.click();
  const model = conversationSubagents(frame, 1, true)!;
  expect(model.tasks.find(task => task.id === 10)).toMatchObject({ status: 'needs_review', progress: { completed: 0, total: 3 } });
  expect(root.querySelector('.subagents-button')!.textContent).toContain('1 Awaiting verification');
  expect(root.querySelector('.subagents-button')!.textContent).toContain('1 Failed');
  const row = root.querySelector<HTMLElement>('[data-task-id="10"]')!;
  expect(row.dataset.state).toBe('needs_review'); expect(row.textContent).toContain('Reason: MEDIA_RESULT_UNKNOWN');
  expect(row.textContent).not.toContain('private-value'); expect(row.textContent).toContain('[redacted]');
  frame.tasks[0].agent!.progress!.phase = 'research'; // Legacy snapshots only have the original error marker.
  expect(conversationSubagents(frame, 1, true)!.tasks.find(task => task.id === 10)?.status).toBe('needs_review');
  frame.tasks[0].status = 'aborted';
  expect(conversationSubagents(frame, 1, true)!.tasks.find(task => task.id === 10)?.status).toBe('stopped');
  frame.tasks[0].status = 'completed';
  expect(conversationSubagents(frame, 1, true)!.tasks.find(task => task.id === 10)?.status).toBe('completed');
});

it.each(['en', 'zh-CN'] as const)('shows the authoritative business receipt in child details in %s, isolated from independent forks', language => {
  initI18n({ preference: language });
  const frame = snapshot(); frame.history = [];
  frame.tasks[0].status = 'failed'; frame.tasks[0].agent!.error = 'MEDIA_RESULT_UNKNOWN: Headers Timeout Error';
  frame.tasks[0].agent!.progress = { completed: 0, total: 3, phase: 'needs_review' };
  const task = childConversationSubagent(frame, 2, true)!;
  expect(task).toEqual(conversationSubagents(frame, 1, true)!.tasks.find(task => task.id === 10));
  const banner = new ChildConversationStatus(); document.body.append(banner.root); banner.update(task, true);
  expect(banner.root.hidden).toBe(false); expect(banner.root.dataset.state).toBe('needs_review');
  expect(banner.root.textContent).toContain(language === 'en' ? 'Awaiting verification' : '待核对');
  expect(banner.root.textContent).toContain(language === 'en' ? '0/3 completed' : '已完成 0/3');
  expect(banner.root.textContent).toContain('Headers Timeout Error');
  expect(childConversationSubagent(frame, 3, true)).toBeUndefined();
  expect(childConversationSubagent(frame, 1, true)).toBeUndefined();
  expect(childConversationSubagent(undefined, 2, true)).toBeUndefined();
  const receipt = banner.root.textContent;
  banner.update(task, false); expect(banner.root.textContent).toBe(receipt);
  expect(banner.root.title).toBe(language === 'en' ? 'Showing the last known task state.' : '当前显示最近一次的任务状态。');
  banner.update(undefined, true); expect(banner.root.hidden).toBe(true);
});
