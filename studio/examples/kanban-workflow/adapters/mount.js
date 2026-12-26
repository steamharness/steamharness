// Framework cleanup can run before the host has issued the view's ticket.
export function mount(element, entryId, runId) {
  const container = document.createElement('div');
  container.style.height = '100%';
  element.append(container);
  let closed = false, view;
  const workflow = window.steamHarnessKanban.entries.workflow(entryId);
  void workflow.mount(container, runId ? { mode: 'run', runId } : { mode: 'workspace' })
    .then(result => { if (closed) result.dispose(); else view = result; })
    .catch(error => { if (!closed) container.textContent = error.message; });
  return () => { closed = true; view?.dispose(); container.remove(); };
}
