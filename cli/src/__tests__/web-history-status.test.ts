import { afterEach, expect, it, vi } from 'vitest';
import type { AgentSessionSnapshot } from 'steamharness/agent';
import type { ConversationSession } from '../web/workflow-types';
import { conversationHistoryStatus, updateConversationRunningCount } from '../web/ui/history-status';
import { historyBusy, historyResult } from '../web/ui/history-row';

class Element {
  hidden = false; className = ''; textContent = ''; title = ''; ariaLabel = '';
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  children: Element[] = [];
  get classList() { return { contains: (value: string) => this.className.split(' ').includes(value) }; }
  get childNodes() { return this.children; }
  get firstElementChild() { return this.children[0]; }
  get lastElementChild() { return this.children.at(-1)!; }
  set innerHTML(value: string) {
    const glyph = new Element(); glyph.className = value.match(/class="([^"]+)"/)![1]; this.replaceChildren(glyph);
  }
  append(...elements: Element[]) { this.children.push(...elements); }
  replaceChildren(...elements: Element[]) { this.children = elements; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
}

afterEach(() => vi.unstubAllGlobals());
const element = () => new Element() as unknown as HTMLElement;
const session = (id: string, patch: Partial<ConversationSession> = {}): ConversationSession => ({ id, title: id, messages: [], ...patch });
function agent(): AgentSessionSnapshot {
  return { version: 1, ownerId: 'owner', revision: 1, conversationId: 1, foreground: false, backgroundCount: 0, epoch: 0,
    configuration: { version: 0, provider: 'fixture', model: 'fixture', effort: 'off' }, prompt: { hash: 'digest', version: 1 }, plan: { version: 0, items: [] },
    tasks: [], history: [], receipts: [], records: [], usage: [], conversations: [], contexts: [], turns: [] };
}

it.each(['success', undefined])('keeps idle %s history rows quiet', status => {
  expect(historyResult(status, en => en)).toBeUndefined();
  expect(historyBusy(status)).toBe(false);
});

it.each([['running', 'Running', '正在运行'], ['background', 'Background task', '后台任务']])(
  'labels %s activity in both hosts', (status, english, chinese) => {
    expect(historyBusy(status)).toBe(true);
    expect(historyResult(status, en => en)).toBe(english);
    expect(historyResult(status, (_, zh) => zh)).toBe(chinese);
  });

it.each([['waiting_for_input', '待处理'], ['waiting', '待处理'], ['failed', '失败'], ['aborted', '已停止'], ['timed_out', '已超时'], ['interrupted', '已中断']])(
  'shows the same %s result in both hosts', (status, label) => {
    expect(historyResult(status, (_, zh) => zh)).toBe(label);
  });

it('counts all running conversations while excluding idle durable owners and respecting child contexts', () => {
  vi.stubGlobal('document', { createElement: () => new Element() });
  const root = element(), snapshot = agent();
  snapshot.foreground = true;
  snapshot.contexts = [1, 2].map(conversationId => ({ conversationId, foreground: conversationId === 2, backgroundCount: 0, epoch: 0,
    configuration: snapshot.configuration, prompt: snapshot.prompt, plan: snapshot.plan }));
  const sessions = [session('regular', { activeRunId: 'regular-run' }), session('owner', { activeRunId: 'worker', agent: snapshot }),
    session('child', { agent: snapshot, agentConversationId: 2 }), ...Array.from({ length: 40 }, (_, index) => session(`idle-${index}`))];
  updateConversationRunningCount(root, sessions);
  const glyph = root.firstElementChild;
  expect(root.hidden).toBe(false); expect(root.lastElementChild!.textContent).toBe('2'); expect(root.ariaLabel).toBe('Running conversations: 2');
  expect(conversationHistoryStatus(sessions[1])).toBeUndefined();
  updateConversationRunningCount(root, sessions.slice(1));
  expect(root.lastElementChild!.textContent).toBe('1'); expect(root.firstElementChild).toBe(glyph);
  updateConversationRunningCount(root, [session('owner', { activeRunId: 'worker', agent: agent() })]);
  expect(root.hidden).toBe(true); expect(root.firstElementChild).toBe(glyph);
});

it('distinguishes background activity from failed and pending sessions', () => {
  const snapshot = agent(); snapshot.backgroundCount = 2;
  expect(conversationHistoryStatus(session('background', { agent: snapshot }))).toBe('background');
  expect(conversationHistoryStatus(session('failed', { messages: [{ role: 'assistant', content: '', status: 'failed' }] }))).toBe('failed');
  expect(conversationHistoryStatus(session('waiting', { messages: [{ role: 'assistant', content: '', pendingInput: { requestId: 'approval', nodeName: 'approval', title: 'Review', params: [] } }] }))).toBe('waiting_for_input');
});
