// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { initI18n } from '@steamharness/i18n';
import { ConversationOutput } from '../web/ui/conversation-output';
import { InputPrompt } from '../web/ui/input-prompt';
import type { InputRequest } from '../web/workflow-types';

const request: InputRequest = { requestId: 'plan', nodeName: 'plan-approval', title: 'Plan ready',
  metadata: { type: 'agent-plan-approval' }, params: [{ name: 'decision', type: 'string' }, { name: 'instructions', type: 'string' }] };

afterEach(() => { document.body.replaceChildren(); initI18n({ preference: 'en' }); });

it('streams the draft into one plan card and enables actions on the completed Markdown only', () => {
  const root = document.createElement('div'), plan = vi.fn(), copy = vi.fn(), downloadPlan = vi.fn();
  document.body.append(root);
  const output = new ConversationOutput(root, { plan, copy, downloadPlan, file() {}, image() {}, resource() {} });
  const update = (content: string, done = false) => output.update({ id: 'answer', role: 'assistant', content: '',
    status: done ? 'waiting_for_input' : 'running', pendingInput: done ? request : undefined, items: [
      { id: done ? 'agent-session-turn-42-1' : 'agent-session-turn-partial-1', content, contentType: 'markdown',
        metadata: { kind: 'agent-notice', plan: true, status: done ? 'success' : 'running' } },
    ] }, 'bot', 'main', 'session', []);
  try {
    update('# Scope');
    const card = root.querySelector<HTMLElement>('.plan-card')!;
    expect(card.querySelector('h1')?.textContent).toBe('Scope');
    expect(root.querySelector(':scope > .message-content')).toBeNull();
    expect(card.querySelector('button:enabled')).toBeNull();
    card.querySelector('h1')!.click(); expect(plan).not.toHaveBeenCalled();
    update('# Scope\n\n1. Inspect');
    expect(root.querySelector('.plan-card')).toBe(card);
    expect(card.querySelector('li')?.textContent).toBe('Inspect');
    const final = '# Scope\n\n1. Inspect\n2. Test';
    update(final, true);
    expect(root.querySelectorAll('.plan-card')).toHaveLength(1);
    expect(root.querySelector('.plan-card')).toBe(card);
    expect(card.querySelectorAll('li')).toHaveLength(2);
    const [download, clipboard, expand] = card.querySelectorAll('button');
    download.click(); clipboard.click(); expand.click();
    expect(downloadPlan).toHaveBeenCalledWith(final); expect(copy).toHaveBeenCalledWith(final, clipboard);
    expect(plan).toHaveBeenCalledExactlyOnceWith(final);
  } finally { output.dispose(); }
});

it('renders a sanitized plan, folds investigation and keeps the entire original available for each action', () => {
  const root = document.createElement('div'), plan = vi.fn(), copy = vi.fn(), downloadPlan = vi.fn();
  document.body.append(root);
  const output = new ConversationOutput(root, { plan, copy, downloadPlan, file() {}, image() {}, resource() {} });
  const text = '# Scope\n\n**Important**\n\n> Check this\n\n1. First\n2. Second\n\n<script>unsafe()</script>\n\n' + 'Details '.repeat(100);
  try {
    output.update({ id: 'answer', role: 'assistant', content: '', pendingInput: request, status: 'waiting_for_input', items: [
      { id: 'note', content: 'Inspecting', contentType: 'text' }, { id: 'plan', content: text, contentType: 'markdown', metadata: { plan: true } },
    ] }, 'bot', 'main', 'session', [], 'local', '', true);
    expect(root.querySelector('.conversation-process')?.textContent).toContain('Inspecting');
    const card = root.querySelector<HTMLElement>(':scope > .plan-card')!;
    expect(card.querySelector('h1')?.textContent).toBe('Scope');
    expect(card.querySelector('strong')?.textContent).toBe('Important');
    expect(card.querySelector('blockquote')?.textContent).toContain('Check this');
    expect(card.querySelectorAll('li')).toHaveLength(2);
    expect(card.querySelector('script')).toBeNull();
    const [download, clipboard, expand] = card.querySelectorAll('button');
    download.click(); clipboard.click(); expect(plan).not.toHaveBeenCalled();
    expect(downloadPlan).toHaveBeenCalledWith(text); expect(copy).toHaveBeenCalledWith(text, clipboard);
    expand.click(); card.querySelector('h1')!.click();
    expect(plan.mock.calls).toEqual([[text], [text]]);
  } finally { output.dispose(); }
});

it.each(['zh-CN', 'en'] as const)('distinguishes skipping, revising and approving in %s', language => {
  initI18n({ preference: language });
  const submit = vi.fn(), stop = vi.fn();
  const prompt = new InputPrompt(request, { submit, stop }); document.body.append(prompt.root);
  const skip = prompt.root.querySelector<HTMLButtonElement>('.plan-revision button')!;
  expect(skip.textContent).toBe(language === 'zh-CN' ? '暂不执行' : 'Not now');
  skip.click(); expect(stop).toHaveBeenCalledOnce(); expect(submit).not.toHaveBeenCalled();
  const input = prompt.root.querySelector('textarea')!;
  const enter = (options: KeyboardEventInit) => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ...options }));
  enter({}); expect(submit).not.toHaveBeenCalled();
  input.value = 'Add tests'; input.dispatchEvent(new Event('input'));
  expect(skip.hidden).toBe(true);
  expect(prompt.root.querySelector<HTMLButtonElement>('.plan-send')!.ariaLabel).toBe(language === 'zh-CN' ? '发送修改意见' : 'Send feedback');
  enter({ isComposing: true }); enter({ shiftKey: true }); expect(submit).not.toHaveBeenCalled();
  enter({}); enter({}); expect(submit).toHaveBeenCalledExactlyOnceWith({ decision: 'decline', instructions: 'Add tests' });
  expect(prompt.root.querySelector('button:enabled')).toBeNull();
  prompt.setBusy(false, 'Retry'); expect(prompt.root.querySelector('textarea')!.value).toBe('Add tests');
  prompt.root.querySelector<HTMLButtonElement>('.plan-approve')!.click();
  expect(submit).toHaveBeenLastCalledWith({ decision: 'approve', instructions: 'Add tests' });
});

it('retains explicit choices across question steps and submits free text with the selected value', () => {
  const submit = vi.fn();
  const prompt = new InputPrompt({ ...request, metadata: { type: 'agent-ask' }, params: [
    { name: 'scope', label: 'Which scope?', step: 1, type: 'string', required: true, options: [{ value: 'one', label: 'One' }] },
    { name: 'note', step: 2, type: 'string', control: 'textarea', required: true },
  ] }, { submit, stop() {} });
  const root = prompt.root; document.body.append(root); root.querySelector('input')!.click();
  const note = root.querySelector('textarea')!; note.value = 'Details'; note.dispatchEvent(new Event('input'));
  root.querySelector<HTMLButtonElement>('.prompt-steps button')!.click(); expect(root.querySelector('input')!.checked).toBe(true);
  root.querySelector<HTMLButtonElement>('.prompt-steps button:last-child')!.click();
  expect(root.querySelector('textarea')?.value).toBe('Details');
  root.querySelector<HTMLButtonElement>('.prompt-primary')!.click(); expect(submit).toHaveBeenCalledWith({ scope: 'one', note: 'Details' });
});

it('focuses the missed free-text question without discarding later answers', () => {
  const submit = vi.fn();
  const { root } = new InputPrompt({ ...request, metadata: { type: 'agent-ask' }, params: [
    { name: 'question_1', label: 'Where?', step: 1, type: 'string', control: 'textarea', required: true },
    { name: 'question_2', step: 2, type: 'string', control: 'textarea', required: true },
  ] }, { submit, stop() {} });
  document.body.append(root);
  const next = () => root.querySelector<HTMLButtonElement>('.prompt-steps button:last-child')!.click();
  next();
  const input = root.querySelector('textarea')!; input.value = 'Keep'; input.dispatchEvent(new Event('input'));
  root.querySelector<HTMLButtonElement>('.prompt-primary')!.click();
  expect(submit).not.toHaveBeenCalled();
  expect(root.querySelector('.prompt-steps > span')?.textContent).toBe('1 / 2');
  expect(document.activeElement).toBe(root.querySelector('textarea'));
  next(); expect(root.querySelector('textarea')!.value).toBe('Keep');
});

it('requires a selected custom answer and never submits its discarded draft', () => {
  const submit = vi.fn();
  const { root } = new InputPrompt({ ...request, metadata: { type: 'agent-ask' }, params: [
    { name: 'question_1', type: 'string', required: true, options: [{ value: 'option:0' }, { value: 'custom' }] },
    { name: 'question_1_custom', label: 'Your answer', type: 'string', control: 'textarea' },
  ] }, { submit, stop() {} });
  document.body.append(root);
  const send = () => root.querySelector<HTMLButtonElement>('.prompt-primary')!.click();
  root.querySelector<HTMLInputElement>('input[value=custom]')!.click(); send();
  expect(submit).not.toHaveBeenCalled(); expect(root.querySelector('[role=alert]')?.textContent).toContain('Your answer');
  const input = root.querySelector('textarea')!;
  expect(document.activeElement).toBe(input);
  input.value = 'Old text'; input.dispatchEvent(new Event('input', { bubbles: true }));
  expect(root.querySelector('[role=alert]')).toBeNull();
  root.querySelector('input')!.click(); expect(input.parentElement!.hidden).toBe(true); send();
  expect(submit).toHaveBeenCalledExactlyOnceWith({ question_1: 'option:0' });
});

it.each([false, true])('keeps the tool arguments visible for review and submits approved=%s', approved => {
  const submit = vi.fn();
  const { root } = new InputPrompt({ requestId: 'tool', nodeName: 'permission', title: 'Review write',
    metadata: { type: 'tool-approval', toolArguments: { path: 'draft.md' } }, params: [{ name: 'approved', type: 'boolean', required: true }] },
  { submit, stop() {} });
  expect(root.querySelector('details pre')?.textContent).toContain('draft.md');
  root.querySelector<HTMLButtonElement>(approved ? '.prompt-primary' : '.prompt-button:not(.prompt-primary)')!.click();
  expect(submit).toHaveBeenCalledExactlyOnceWith({ approved: String(approved) });
});

it('requires explicit confirmation of a prefilled choice and avoids repeating the question header', () => {
  const submit = vi.fn();
  const { root } = new InputPrompt({ requestId: 'question', nodeName: 'ask', title: 'Scope', params: [{ name: 'target',
    type: 'string', label: 'Folder', required: true, description: 'Scope', defaultValue: 'a', options: [{ value: 'a' }] }] }, { submit, stop() {} });
  document.body.append(root);
  expect(root.querySelector('.prompt-field p')).toBeNull();
  root.querySelector<HTMLButtonElement>('.prompt-primary')!.click();
  expect(submit).not.toHaveBeenCalled(); expect(root.querySelector('[role=alert]')?.textContent).toContain('Folder');
  root.querySelector('input')!.click(); root.querySelector<HTMLButtonElement>('.prompt-primary')!.click();
  expect(submit).toHaveBeenCalledExactlyOnceWith({ target: 'a' });
});
