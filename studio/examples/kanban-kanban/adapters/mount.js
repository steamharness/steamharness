export function mount(container, entryId, taskId) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const board = window.steamHarnessKanban.entries.kanban(entryId);
  void board.mount(container, {signal})
    .then(view => taskId && view.invoke('focusTask', {id:taskId}))
    .catch(error => { if (!signal.aborted) console.error(error); });
  return () => lifetime.abort();
}
