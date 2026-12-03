// @vitest-environment jsdom
import { installBotPanelPopovers, removeBotPanelPopovers } from './bot-panel-popover-fixture';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMemoryRuntimePersistence } from 'steamharness/runtime-storage';
import { openBotSettings } from '../web/ui/bot-settings';

beforeEach(installBotPanelPopovers);
afterEach(removeBotPanelPopovers);
beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, 'show', { configurable: true, writable: true, value(this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event('close')); } });
});
afterEach(() => {
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal'); Reflect.deleteProperty(HTMLDialogElement.prototype, 'show'); Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});

it('lets Studio own the modal and keeps existing settings visible during refresh', async () => {
  const open = vi.spyOn(HTMLDialogElement.prototype, 'show').mockImplementation(function (this: HTMLDialogElement) { this.open = true; });
  const storage = createMemoryRuntimePersistence(), store = storage.botSettings!({ entryId: 'main', projectId: 'fixture' });
  store.manage('variables', { action: 'set', name: 'report.columns', definition: { value: [1] } });
  let hold: Promise<void> | undefined;
  const close = openBotSettings({ embedded: true, identity: 'Bot', request: async (collection, input) => { await hold; return store.manage(collection, input); } });
  try {
    await vi.waitFor(() => expect(document.querySelector('.bot-settings-dialog li')?.textContent).toContain('report.columns'));
    expect(open).toHaveBeenCalledOnce();
    let release!: () => void; hold = new Promise<void>(resolve => { release = resolve; });
    document.querySelector<HTMLButtonElement>('.bot-settings-controls .icon-button')!.click();
    expect(document.querySelector('.bot-settings-dialog li')?.textContent).toContain('report.columns');
    release();
  } finally { close(); open.mockRestore(); await storage.close(); }
});

it('edits an inherited default from the conversation panel and restores it without changing the Bot', async () => {
  const storage = createMemoryRuntimePersistence();
  const store = storage.botSettings!({ entryId: 'entry', projectId: 'project' }, 'current');
  store.manage('variables', { action: 'set', name: 'report.columns', definition: { value: ['date'] } });
  const close = openBotSettings({ identity: 'Report Bot', conversation: 'Selected conversation', request: async (collection, input) => store.manage(collection, input) });
  const action = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === label)!;
  try {
    const row = () => document.querySelector<HTMLButtonElement>('[data-name="report.columns"]');
    await vi.waitFor(() => expect(row()).toBeTruthy()); row()!.click();
    await vi.waitFor(() => expect(document.querySelector('textarea')?.value).toContain('date'));
    document.querySelector('textarea')!.value = '["owner", "count"]';
    document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(action('Restore inheritance')).toBeDefined());
    expect(store.manage('variables', { action: 'get', name: 'report.columns' }).entry?.definition).toEqual({ value: ['owner', 'count'] });
    document.querySelector<HTMLButtonElement>('.bot-settings-dialog li [aria-haspopup=menu]')!.click();
    action('Restore inheritance').click();
    document.querySelector<HTMLButtonElement>('.action-dialog button[type="submit"]')!.click();
    await vi.waitFor(() => expect(action('Restore inheritance')).toBeUndefined());
    expect(store.manage('variables', { action: 'get', name: 'report.columns' }).entry).toMatchObject({ scope: 'bot', definition: { value: ['date'] } });
  } finally {
    close(); await storage.close();
  }
});


it('read-only viewers can inspect structured values without mutation controls', async () => {
  const storage = createMemoryRuntimePersistence(), store = storage.botSettings!({ entryId: 'main', projectId: 'fixture' }, 'chat');
  store.manage('variables', { action: 'set', name: 'region', definition: { value: 'west' } });
  const close = openBotSettings({ identity: 'Bot', conversation: 'Chat', readOnly: true, request: async (collection, input) => store.manage(collection, input, true) });
  try {
    const detailButton = () => document.querySelector<HTMLButtonElement>('[data-name=region]') ?? undefined;
    await vi.waitFor(() => expect(detailButton()).toBeDefined()); detailButton()!.click();
    await vi.waitFor(() => expect(document.querySelector('pre')?.textContent).toContain('west'));
    expect(document.querySelectorAll('form,textarea')).toHaveLength(0);
    expect([...document.querySelectorAll('button')].map(button => button.textContent)).not.toContain('Add variable');
  } finally { close(); await storage.close(); }
});

it('clears a stale editor when loading another row fails and supports retry', async () => {
  const storage = createMemoryRuntimePersistence(), store = storage.botSettings!({ entryId: 'main', projectId: 'fixture' });
  for (const name of ['first', 'second']) store.manage('variables', { action: 'set', name, definition: { value: name } });
  let failNextGet = false;
  const close = openBotSettings({ identity: 'Bot', request: async (collection, input) => {
    if (failNextGet && 'action' in input && input.action === 'get') { failNextGet = false; throw new Error('fixture'); }
    return store.manage(collection, input);
  } });
  try {
    const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('.bot-setting-row')];
    await vi.waitFor(() => expect(buttons()).toHaveLength(2)); buttons()[0].click();
    await vi.waitFor(() => expect(document.querySelector('textarea')?.value).toContain('first'));
    expect(document.querySelector<HTMLElement>('.bot-settings-listing')!.hidden).toBe(true);
    document.querySelector<HTMLButtonElement>('.bot-editor-heading button')!.click();
    failNextGet = true; buttons()[1].click();
    await vi.waitFor(() => expect(document.querySelector('[role=status]')?.textContent).toMatch(/Could not/));
    expect(document.querySelector('form')).toBeNull(); buttons()[1].click();
    await vi.waitFor(() => expect(document.querySelector('textarea')?.value).toContain('second'));
  } finally { close(); await storage.close(); }
});

it('returns to the original page after editing and backs up when its last variable is deleted', async () => {
  const storage = createMemoryRuntimePersistence(), store = storage.botSettings!({ entryId: 'main', projectId: 'pages' });
  for (let n = 0; n < 7; n++) store.manage('variables', { action: 'set', name: `region${n}`, definition: { value: n } });
  const close = openBotSettings({ identity: 'Bot', request: async (collection, input) => store.manage(collection, input) });
  const control = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
  try {
    await vi.waitFor(() => expect(document.querySelectorAll('.bot-setting-row')).toHaveLength(6));
    control('[aria-label="Next page"]').click(); control('[data-name=region6]').click();
    await vi.waitFor(() => expect(document.querySelector('textarea')?.value).toBe('6'));
    control('.bot-editor-footer button').click(); expect(document.querySelectorAll('.bot-setting-row')).toHaveLength(1);
    control('[data-name=region6]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
    control('[data-action=delete]').click(); control('.action-dialog button[type=submit]').click();
    await vi.waitFor(() => expect(document.querySelectorAll('.bot-setting-row')).toHaveLength(6));
    expect(document.querySelector<HTMLElement>('.bot-list-pager')?.hidden).toBe(true);
    const collection = document.querySelector<HTMLSelectElement>('.bot-settings-controls select')!;
    collection.value = 'bindings'; collection.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(document.querySelector('[role=status]')?.textContent).toContain('No saved settings'));
    control('.bot-settings-controls .primary').click(); expect(document.querySelector('.bot-editor-heading h3')?.textContent).toBe('Add binding');
  } finally { close(); await storage.close(); }
});
