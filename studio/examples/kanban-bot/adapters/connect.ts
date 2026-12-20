import type { BotClient, BotLayout, KanbanBrowserApi } from 'steamharness';

declare global {
  interface Window { readonly steamHarnessKanban: KanbanBrowserApi }
}

/** Return the cleanup synchronously so an unmount during either await cannot leak a writer. */
export function connect(element: HTMLElement, entryId: string, conversationId: string, mode: BotLayout) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const slot = document.createElement('div');
  slot.style.height = '100%'; element.append(slot);
  void (async () => {
    const client: BotClient = await window.steamHarnessKanban.entries.bot(entryId).open({ conversationId, signal });
    signal.throwIfAborted();
    await client.mount(slot, { mode });
  })().catch(error => {
    if (signal.aborted) return;
    lifetime.abort(); slot.textContent = error.message;
  });
  return () => { lifetime.abort(); slot.remove(); };
}
