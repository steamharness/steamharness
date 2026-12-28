// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initI18n } from '@steamharness/i18n';
import { AGENT_MODELS_CONFIGURATION_FIELD, createConfigurationState } from '@steamharness/project-configuration';
import { ConversationTools } from '../web/ui/conversation-tools';
import { mountProjectConfigurations, type ProjectConfigurationsPanel } from '../web/ui/project-configurations';
import { projectInfoButton } from '../web/ui/toolbar';
import type { Project, Tool, ToolPolicies } from '../web/workflow-types';

const project: Project = {
  id: 'project', entryId: 'agent', aggregateName: 'Example project', name: 'Agent', defaultEntry: 'agent',
  projectType: 'bot', entryRoot: '/project', folderPath: '/project', uri: 'file:///project', fields: [], entrypoints: [],
  entries: [{ entryId: 'agent', type: 'bot', name: 'Agent', root: '.', entry: 'index.ts' }],
};
const state = createConfigurationState([AGENT_MODELS_CONFIGURATION_FIELD, { name: 'title', type: 'string', defaultValue: 'Original' }], () => 'default');
const host = { postMessage: vi.fn() };
let dialogs: ConversationTools, readOnly: boolean, available: boolean;
let configurations: ProjectConfigurationsPanel;
let tools: Tool[], policies: ToolPolicies;
let botManagementAvailable: boolean;
let listener: EventListener | undefined;
const policiesChanged = vi.fn();
const openArtifacts = vi.fn(), openMemory = vi.fn(), openSettings = vi.fn(), openCredentials = vi.fn();
const emit = (data: unknown) => window.dispatchEvent(new MessageEvent('message', { source: null, data }));
const settle = () => vi.advanceTimersByTimeAsync(0);
const tab = (id: string) => document.querySelector<HTMLButtonElement>(`.project-information-tabs [data-tab=${id}]`)!;
const panel = (id: string) => document.querySelector<HTMLElement>(`.project-settings-panel[data-section=${id}]`)!;
const click = (label: string, root: ParentNode = document) => {
  const button = [...root.querySelectorAll<HTMLButtonElement>('button')].find(button => (button.ariaLabel || button.textContent) === label)!;
  expect(button, label).toBeTruthy(); button.click(); return button;
};
beforeEach(() => {
  vi.useFakeTimers(); initI18n({ preference: 'en' }); host.postMessage.mockReset(); policiesChanged.mockReset(); readOnly = false; available = true;
  tools = [{ name: 'read' }, { name: 'skill', description: 'Read SKILL.md' }]; policies = {};
  botManagementAvailable = false; vi.clearAllMocks();
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event('close')); } });
  const addEventListener = window.addEventListener.bind(window);
  vi.spyOn(window, 'addEventListener').mockImplementation(((type: string, callback: EventListener, options?: AddEventListenerOptions) => {
    if (type === 'message' && !options?.signal) listener = callback;
    addEventListener(type, callback, options);
  }) as typeof window.addEventListener);
  document.body.innerHTML = `<header class="toolbar"><div class="toolbar-actions">${projectInfoButton()}</div></header>`;
  configurations = mountProjectConfigurations(host, {
    open: () => dialogs.projectInfo(project, 'configurations'), isOpen: () => dialogs.activeSection === 'configurations',
  });
  dialogs = new ConversationTools({
    path: target => host.postMessage({ type: 'open-path', ...target }),
    checkPaths: async paths => new Set(paths),
    account: () => host.postMessage({ type: 'open-account' }),
    configurations,
    artifacts: { available: () => botManagementAvailable, open: openArtifacts },
    settings: { available: () => botManagementAvailable, open: openSettings },
    memory: { available: () => botManagementAvailable, open: openMemory },
    credentials: { available: () => botManagementAvailable, open: openCredentials },
    tools: () => ({ parameters: { fields: [], tools }, policies, changed: policiesChanged, readOnly }),
    usage: { available: () => available, load: requestId => host.postMessage({ type: 'usage', requestId }) },
  });
  document.getElementById('project-info')!.onclick = () => dialogs.projectInfo(project);
});
afterEach(() => {
  dialogs.close(); if (listener) window.removeEventListener('message', listener); listener = undefined;
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal'); Reflect.deleteProperty(HTMLDialogElement.prototype, 'close'); document.body.replaceChildren();
});

it('centers the image controls between title and close and keeps the entire body for the viewport', () => {
  const disconnect = vi.fn();
  let resize!: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback; }
    observe() {} disconnect = disconnect;
  });
  const trigger = document.getElementById('project-info')!; trigger.focus();
  dialogs.image('blob:preview', 'Screenshot preview');
  const dialog = document.querySelector<HTMLDialogElement>('.image-dialog[open]')!;
  const header = dialog.querySelector('header')!, toolbar = header.querySelector('[role=toolbar]')!;
  expect(header.children[1]).toBe(toolbar);
  expect(header.querySelector('h2')?.title).toBe('Screenshot preview');
  expect(header.lastElementChild?.ariaLabel).toBe('Close');
  const viewport = dialog.querySelector<HTMLElement>('.dialog-body > .image-preview-viewport:only-child')!;
  expect(document.activeElement).toBe(viewport);
  const image = viewport.querySelector('img')!;
  let width = 600;
  Object.defineProperties(viewport, { clientWidth: { get: () => width }, clientHeight: { value: 400 } });
  Object.defineProperties(image, { naturalWidth: { value: 200 }, naturalHeight: { value: 100 } });
  image.dispatchEvent(new Event('load'));
  expect(viewport.style.aspectRatio).toBe('200 / 100');
  expect([image.style.width, image.style.height, toolbar.querySelector('output')?.value]).toEqual(['600px', '300px', '300%']);
  click('Actual size', toolbar); expect(image.style.width).toBe('200px');
  width = 150; resize(); expect(image.style.width).toBe('200px'); expect(viewport.dataset.pannable).toBe('true');
  click('Fit image', toolbar); expect(image.style.width).toBe('150px'); expect(viewport.dataset.pannable).toBe('false');
  width = 900; resize(); expect(image.style.height).toBe('400px');
  dialogs.image('blob:next', 'Next');
  expect(dialog.querySelectorAll('[role=toolbar]')).toHaveLength(1); expect(toolbar.isConnected).toBe(false);
  dialogs.attachmentDetails('file.txt', 'Text');
  expect(dialog.querySelector('[role=toolbar], .image-preview-viewport, h2[title]')).toBeNull();
  expect(disconnect).toHaveBeenCalledTimes(2);
  click('Close', dialog); expect(document.activeElement).toBe(trigger);
});

it('dismisses the image on the outer shade and letterboxing, but not on controls or a drag from the image', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const trigger = document.getElementById('project-info')!; trigger.focus();
  const dialog = document.querySelector<HTMLDialogElement>('#project-information-dialog')!;
  const press = (target: Element) => target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  const release = (target: Element) => {
    target.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
  };
  for (const selector of ['.image-preview-stage', '.image-preview-viewport', '.dialog-body', '.image-dialog']) {
    dialogs.image('blob:preview', 'Screenshot');
    const image = dialog.querySelector('img')!, shade = document.querySelector(selector)!;
    const toolbar = dialog.querySelector('[role=toolbar]')!;
    press(image); release(image); press(toolbar); release(toolbar);
    expect(dialog.open).toBe(true);
    press(image); release(shade);
    press(shade); release(image);
    expect(dialog.open).toBe(true);
    press(shade); release(shade);
    expect(dialog.open, selector).toBe(false);
    expect(document.activeElement).toBe(trigger);
  }
  dialogs.plan('Continue');
  const body = dialog.querySelector('.dialog-body')!;
  press(body); release(body); expect(dialog.open).toBe(true);
});

it.each(['en', 'zh-CN'] as const)('shows file information instead of the image dialog in %s', language => {
  initI18n({ preference: language }); document.querySelector('#project-information-dialog')!.remove();
  dialogs = new ConversationTools({ embeddedConversation: true });
  const zh = language === 'zh-CN', download = vi.fn();
  const trigger = document.getElementById('project-info')!; trigger.focus();
  dialogs.attachmentDetails('table.xlsx', 'XLSX · 12 KiB', download);
  const dialog = document.querySelector<HTMLDialogElement>('dialog[open]')!;
  expect(dialog.querySelector('h2')!.textContent).toBe(zh ? '文件信息' : 'File details');
  expect(dialog.querySelector('strong')!.textContent).toBe('table.xlsx');
  expect(dialog.querySelector('p')!.textContent).toBe('XLSX · 12 KiB');
  expect(dialog.querySelector('img, .image-preview-toolbar, .image-preview-viewport')).toBeNull();
  click(zh ? '下载文件' : 'Download file', dialog); expect(download).toHaveBeenCalledOnce();
  click(zh ? '关闭' : 'Close', dialog); expect(document.activeElement).toBe(trigger);
});

it('opens verified plan file references through the same editor callback as answer links', async () => {
  dialogs.plan('[configuration](file:///work/configuration.json#L12C3) and `src/main.ts`');
  await Promise.resolve();
  const links = document.querySelectorAll<HTMLAnchorElement>('.message-content a[href]');
  expect(links).toHaveLength(2);
  links[0].click(); expect(host.postMessage).toHaveBeenLastCalledWith({ type: 'open-path', path: '/work/configuration.json', line: 12, column: 3 });
  links[1].click(); expect(host.postMessage).toHaveBeenLastCalledWith({ type: 'open-path', path: 'src/main.ts' });
});

it('opens one settings shell with five sections, accessible vertical navigation and no eager requests', () => {
  const trigger = document.getElementById('project-info')!; trigger.focus(); trigger.click();
  const dialog = document.querySelector<HTMLDialogElement>('.project-information-dialog')!;
  expect(dialog.open).toBe(true); expect(document.querySelectorAll('dialog')).toHaveLength(1);
  expect(document.querySelector('.project-information-tabs')?.getAttribute('aria-orientation')).toBe('vertical');
  expect([...document.querySelectorAll<HTMLButtonElement>('.project-information-tabs button')].map(button => button.dataset.tab)).toEqual(['overview', 'configurations', 'tools', 'skills', 'usage']);
  expect(panel('overview').textContent).toContain('Example project'); expect(host.postMessage).not.toHaveBeenCalled();
  for (const button of document.querySelectorAll<HTMLButtonElement>('.project-information-tabs button')) {
    const target = document.getElementById(button.getAttribute('aria-controls')!)!;
    expect(target.getAttribute('role')).toBe('tabpanel'); expect(target.getAttribute('aria-labelledby')).toBe(button.id);
  }
  tab('overview').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  expect(dialogs.activeSection).toBe('configurations'); expect(document.activeElement).toBe(tab('configurations'));
  expect(document.querySelectorAll('dialog')).toHaveLength(1); expect(host.postMessage.mock.calls.at(-1)?.[0].call.action).toBe('get');
  emit({ type: 'project-configuration-result', requestId: host.postMessage.mock.calls.at(-1)![0].requestId, value: state });
  click('Close'); expect(document.activeElement).toBe(trigger); expect(dialog.open).toBe(false);
});

it.each(['en', 'zh-CN'] as const)('places Bot management in the details and leaves them mounted while opening actions in %s', language => {
  initI18n({ preference: language }); botManagementAvailable = true; const zh = language === 'zh-CN';
  dialogs.projectInfo(project);
  const overview = panel('overview'), group = overview.querySelector('.lp-detail-action-group')!;
  expect(tab('bot-management')).toBeNull();
  expect(group.getAttribute('aria-label')).toBe(zh ? 'Bot 管理' : 'Bot management');
  expect(overview.querySelector('.lp-detail-secondary')?.nextElementSibling?.className).toBe('lp-detail-entries');
  const declarations = overview.querySelector('details')!; declarations.open = false;
  overview.scrollTop = 42;
  const actions = [
    [zh ? '产物库' : 'Artifact library', openArtifacts],
    [zh ? '记忆管理' : 'Memory management', openMemory],
    [zh ? '变量与绑定' : 'Variables and bindings', openSettings],
    [zh ? '凭据管理' : 'Credential management', openCredentials],
  ] as const;
  for (const [label, handler] of actions) {
    const trigger = click(label, group);
    expect(handler).toHaveBeenCalledOnce(); expect(dialogs.open).toBe(true);
    expect(dialogs.activeSection).toBe('overview'); expect(document.activeElement).toBe(trigger);
  }
  expect(panel('overview')).toBe(overview); expect(overview.scrollTop).toBe(42); expect(declarations.open).toBe(false);
});

it('uses the paired browser host for the credential button without sending a project path or using the native action', () => {
  const parent = { postMessage: vi.fn() };
  vi.stubGlobal('parent', parent);
  document.getElementById('project-information-dialog')!.remove();
  dialogs = new ConversationTools({ credentials: { available: () => true, open: openCredentials } });
  const message = new MessageEvent('message', { origin: 'https://studio.example' });
  Object.defineProperties(message, {
    source: { value: parent }, data: { value: { type: 'workflow-host', projectDetails: { version: 1, revision: 'current', localUsage: false, webCredentials: true } } },
  });
  window.dispatchEvent(message);
  dialogs.projectInfo(project);
  const trigger = click('Credential management', panel('overview'));
  expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'workflow-bot-credentials', version: 1, revision: 'current' }, 'https://studio.example');
  expect(openCredentials).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(trigger);
  expect(dialogs.open).toBe(true);
});

it('preserves configuration drafts, tool search and section scroll while navigating', async () => {
  dialogs.projectInfo(project, 'configurations');
  emit({ type: 'project-configuration-result', requestId: host.postMessage.mock.calls.at(-1)![0].requestId, value: state }); await settle();
  document.querySelector<HTMLButtonElement>('.configuration-profile-link')!.click();
  const input = document.querySelector<HTMLInputElement>('[aria-label="title"]')!;
  input.value = 'Keep this draft'; input.dispatchEvent(new Event('input'));
  tab('tools').click(); const search = panel('tools').querySelector<HTMLInputElement>('[type=search]')!;
  search.value = 'read'; search.dispatchEvent(new Event('input')); panel('tools').scrollTop = 75;
  tab('skills').click(); expect(panel('skills').querySelector('input[type=checkbox], select')).toBeNull(); expect(panel('skills').textContent).not.toContain('Auto-approve');
  tab('tools').click(); expect(search.value).toBe('read'); expect(panel('tools').scrollTop).toBe(75);
  tab('configurations').click(); expect(input.value).toBe('Keep this draft'); expect(panel('configurations').contains(input)).toBe(true);
  expect(host.postMessage).toHaveBeenCalledTimes(1); expect(policiesChanged).not.toHaveBeenCalled();
});

it('routes configuration shortcuts into the existing shell and ignores late field focus after navigation', async () => {
  dialogs.projectInfo(project); const dialog = document.querySelector('dialog');
  configurations.openAgentModels();
  expect(dialogs.activeSection).toBe('configurations'); expect(document.querySelectorAll('dialog')).toHaveLength(1); expect(document.querySelector('dialog')).toBe(dialog);
  const requestId = host.postMessage.mock.calls.at(-1)![0].requestId;
  tab('skills').click(); tab('skills').focus();
  emit({ type: 'project-configuration-result', requestId, value: state }); await settle();
  expect(dialogs.activeSection).toBe('skills'); expect(document.activeElement).toBe(tab('skills'));
});

it('keeps usage responses inside their section and rejects stale refresh and closed-dialog results', () => {
  dialogs.projectInfo(project); tab('usage').click();
  const first = host.postMessage.mock.calls.at(-1)![0].requestId;
  tab('overview').click(); dialogs.usageResult(first, { balance: 12, groups: [] });
  expect(dialogs.activeSection).toBe('overview'); expect(panel('usage').textContent).toContain('$12.00'); expect(panel('overview').textContent).not.toContain('$12.00');
  tab('usage').click(); click('Refresh usage'); const second = host.postMessage.mock.calls.at(-1)![0].requestId;
  dialogs.usageResult(first, { balance: 99, groups: [] }); expect(panel('usage').textContent).not.toContain('$99.00');
  dialogs.usageResult(second, undefined, 'Usage failed'); expect(panel('usage').querySelector('[role=alert]')?.textContent).toBe('Usage failed');
  expect(click('Refresh usage').disabled).toBe(true); const third = host.postMessage.mock.calls.at(-1)![0].requestId;
  dialogs.close(); dialogs.projectInfo(project, 'usage'); dialogs.usageResult(third, { balance: 99, groups: [] });
  expect(panel('usage').textContent).toContain('Loading usage'); expect(panel('usage').textContent).not.toContain('$99.00');
});

it('groups billing sources and pack balances without losing the previous snapshot on refresh', () => {
  dialogs.projectInfo(project, 'usage');
  const first = host.postMessage.mock.calls.at(-1)![0].requestId;
  dialogs.usageResult(first, { balance: 29.8559221, groups: [], balanceCreditCnyCents: 100,
    sources: [{ model: 'demo-model', name: null, balance: true }, { model: 'second-model', name: 'Basic', balance: false }],
    packs: [{ name: '<b>Starter</b>', id: 'private-id', remainingUsd: 0.0001, expiresAt: null }] });
  const usage = panel('usage');
  const balance = usage.querySelector('.usage-balance')!;
  expect(balance.querySelector('strong')?.textContent).toBe('$29.86');
  expect(usage.querySelectorAll('.usage-row')).toHaveLength(3);
  expect(usage.querySelector('.usage-credit')!.textContent).toContain('$0.0001');
  expect(usage.textContent).toContain('<b>Starter</b>');
  expect(usage.innerHTML).not.toContain('private-id');
  click('Refresh usage');
  expect(usage.querySelector('.usage-balance')).toBe(balance);
  dialogs.usageResult(host.postMessage.mock.calls.at(-1)![0].requestId, { balance: 7, groups: [] });
  expect(usage.textContent).not.toContain('demo-model');
});

it('allows retry after a usage timeout and clears account details on authentication changes', async () => {
  dialogs.projectInfo(project, 'usage'); await vi.advanceTimersByTimeAsync(20_000);
  expect(panel('usage').querySelector('[role=alert]')?.textContent).toContain('request timed out');
  const refresh = click('Refresh usage'); expect(refresh.disabled).toBe(true);
  dialogs.closeUsage(); expect(dialogs.open).toBe(false);
  available = false; dialogs.projectInfo(project); expect(tab('usage')).toBeNull();
  expect(dialogs.activeSection).toBe('overview');
});

it('updates read-only tool controls while keeping skills free of permission controls', () => {
  dialogs.projectInfo(project, 'tools'); const input = panel('tools').querySelector<HTMLInputElement>('[type=checkbox]')!;
  readOnly = true; dialogs.updatePermissions(); expect(input.disabled).toBe(true); input.click(); expect(policiesChanged).not.toHaveBeenCalled();
  tab('skills').click(); expect(panel('skills').querySelector('input[type=checkbox], select')).toBeNull();
  readOnly = false; dialogs.updatePermissions(); tab('tools').click(); expect(input.disabled).toBe(false); input.click();
  expect(policiesChanged).toHaveBeenCalledWith({ read: { enabled: false, autoApprove: false } });
});

it('synchronizes external policies without losing search, focus, scroll or read-only skill policies', () => {
  dialogs.projectInfo(project, 'tools');
  const search = panel('tools').querySelector<HTMLInputElement>('[type=search]')!;
  search.value = 'read'; search.dispatchEvent(new Event('input')); search.focus(); panel('tools').scrollTop = 45;
  policies = { read: { enabled: false, autoApprove: true }, skill: { enabled: false, autoApprove: false } };
  dialogs.updatePermissions();
  const [enabled, approve] = panel('tools').querySelectorAll<HTMLInputElement>('[type=checkbox]');
  expect(enabled.checked).toBe(false); expect(approve.checked).toBe(true);
  expect(search.value).toBe('read'); expect(document.activeElement).toBe(search); expect(panel('tools').scrollTop).toBe(45);
  enabled.click(); dialogs.updatePermissions();
  expect(enabled.checked).toBe(true); // Unchanged server state must not undo an optimistic edit.
  expect(policiesChanged).toHaveBeenLastCalledWith({ read: { enabled: true, autoApprove: true }, skill: { enabled: false, autoApprove: false } });
});

it('refreshes the live registry while retaining tool filters and the skills read-only presentation', () => {
  dialogs.projectInfo(project, 'tools');
  const search = panel('tools').querySelector<HTMLInputElement>('[type=search]')!;
  search.value = 'read'; search.dispatchEvent(new Event('input')); search.focus();
  tools = [{ name: 'read', label: 'Read current files' }, { name: 'write' }, { name: 'skill', description: 'Updated guide' }];
  readOnly = true; dialogs.updatePermissions();
  const nextSearch = panel('tools').querySelector<HTMLInputElement>('[type=search]')!;
  expect(nextSearch.value).toBe('read'); expect(document.activeElement).toBe(nextSearch);
  expect(panel('tools').textContent).toContain('Read current files');
  expect([...panel('tools').querySelectorAll<HTMLInputElement>('[type=checkbox]')].every(input => input.disabled)).toBe(true);
  expect(panel('skills').textContent).not.toContain('Updated guide'); expect(panel('skills').querySelector('input[type=checkbox]')).toBeNull();
});

it('keeps a failed initial configuration request actionable after leaving and returning to its section', async () => {
  dialogs.projectInfo(project, 'configurations');
  const requestId = host.postMessage.mock.calls.at(-1)![0].requestId;
  tab('tools').click(); emit({ type: 'error', requestId, message: 'Cannot load configurations' }); await settle();
  tab('configurations').click();
  expect(panel('configurations').querySelector('[role=status]')?.textContent).toBe('Cannot load configurations');
  click('Refresh and discard draft'); expect(host.postMessage.mock.calls.at(-1)![0].requestId).not.toBe(requestId);
});

it('closes configuration model editors with the main panel and restores the toolbar focus', async () => {
  const trigger = document.getElementById('project-info')!; trigger.focus(); trigger.click(); tab('configurations').click();
  emit({ type: 'project-configuration-result', requestId: host.postMessage.mock.calls.at(-1)![0].requestId, value: state }); await settle();
  document.querySelector<HTMLButtonElement>('.configuration-profile-link')!.click(); click('Add model');
  const editor = document.querySelector<HTMLDialogElement>('.configuration-ai-editor')!; expect(editor.open).toBe(true);
  dialogs.close(); expect(editor.open).toBe(false); expect(document.activeElement).toBe(trigger);
});

it('closes a custom field editor when navigation leaves configurations', async () => {
  dialogs.projectInfo(project, 'configurations');
  emit({ type: 'project-configuration-result', requestId: host.postMessage.mock.calls.at(-1)![0].requestId, value: state }); await settle();
  document.querySelector<HTMLButtonElement>('.configuration-profile-link')!.click(); click('Add field');
  const editor = document.querySelector<HTMLDialogElement>('.configuration-field-editor')!; expect(editor.open).toBe(true);
  dialogs.projectInfo(project, 'overview'); expect(editor.open).toBe(false); expect(editor.isConnected).toBe(false);
  expect(dialogs.activeSection).toBe('overview');
});

it('cancels a configuration creation prompt with the main panel without sending a mutation', async () => {
  dialogs.projectInfo(project, 'configurations');
  emit({ type: 'project-configuration-result', requestId: host.postMessage.mock.calls.at(-1)![0].requestId, value: state }); await settle();
  click('New configuration');
  const prompt = document.querySelector<HTMLDialogElement>('.action-dialog')!; expect(prompt.open).toBe(true);
  prompt.querySelector<HTMLInputElement>('input')!.value = 'Do not create';
  dialogs.close(); await settle(); expect(prompt.open).toBe(false); expect(prompt.isConnected).toBe(false);
  expect(host.postMessage).toHaveBeenCalledTimes(1);
});

it('uses the conversation selection surface without accent-colored icons or edge stripes in either orientation', () => {
  const css = readFileSync(join(import.meta.dirname, '../web/ui/project-settings.css'), 'utf8');
  const selected = css.match(/\.project-information-tabs > button\[aria-selected=true\][^{]*\{[^}]*\}/g)?.join('\n');
  expect(selected).toContain('background: var(--selection)');
  expect(selected).not.toMatch(/--settings-accent|--vscode-focusBorder|box-shadow/);
});

it('matches keyboard navigation to the responsive tab orientation and releases its resize listener on close', () => {
  const media = new EventTarget() as MediaQueryList;
  Object.defineProperty(media, 'matches', { configurable: true, value: true });
  const remove = vi.spyOn(media, 'removeEventListener'); vi.stubGlobal('matchMedia', vi.fn(() => media));
  dialogs.projectInfo(project);
  const navigation = document.querySelector<HTMLElement>('.project-information-tabs')!;
  expect(navigation.getAttribute('aria-orientation')).toBe('horizontal');
  tab('overview').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  expect(dialogs.activeSection).toBe('overview');
  tab('overview').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  expect(dialogs.activeSection).toBe('configurations');
  Object.defineProperty(media, 'matches', { value: false }); media.dispatchEvent(new Event('change'));
  expect(navigation.getAttribute('aria-orientation')).toBe('vertical');
  dialogs.close(); expect(remove).toHaveBeenCalledWith('change', expect.any(Function));
});
