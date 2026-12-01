// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createMemoryRuntimePersistence } from 'steamharness/runtime-storage';
import { openBotSettings } from '../web/ui/bot-settings';

it('edits an inherited default from the conversation panel and restores it without changing the Bot', async () => {
  const storage = createMemoryRuntimePersistence();
  const store = storage.botSettings!({ entryId: 'entry', projectId: 'project' }, 'current');
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event('close')); } });
  store.manage('variables', { action: 'set', name: 'report.columns', definition: { value: ['date'] } });
  const close = openBotSettings({ identity: 'Report Bot', conversation: 'Selected conversation', request: async (collection, input) => store.manage(collection, input) });
  const action = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === label)!;
  try {
    await vi.waitFor(() => expect(action('Edit')).toBeDefined());
    action('Edit').click();
    await vi.waitFor(() => expect(document.querySelector('textarea')?.value).toContain('date'));
    document.querySelector('textarea')!.value = '["owner", "count"]';
    document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(action('Restore inheritance')).toBeDefined());
    expect(store.manage('variables', { action: 'get', name: 'report.columns' }).entry?.definition).toEqual({ value: ['owner', 'count'] });
    action('Restore inheritance').click();
    document.querySelector<HTMLButtonElement>('.action-dialog button[type="submit"]')!.click();
    await vi.waitFor(() => expect(action('Restore inheritance')).toBeUndefined());
    expect(store.manage('variables', { action: 'get', name: 'report.columns' }).entry).toMatchObject({ scope: 'bot', definition: { value: ['date'] } });
  } finally {
    close(); await storage.close(); Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal'); Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
  }
});
