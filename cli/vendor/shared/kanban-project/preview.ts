/** Serialized into the board. One client, one opaque native document. Read again on recovery, never replay a write. */
export function createPreviewMount(
  request: (op: string, input: Record<string, unknown>) => Promise<any>,
  invalid: () => Error
) {
  return async (
    container: HTMLElement,
    selection: Record<string, unknown>,
    options: Record<string, any> = {},
    scope?: { bindingId?: string }
  ) => {
    if (!(container instanceof HTMLElement)) throw invalid();
    const { signal, params } = options;
    signal?.throwIfAborted();
    const read = async (phase: string) => {
      const reply = await request('entries.preview', { ...selection, phase, bindingId: scope?.bindingId });
      if (scope) {
        if (!reply.bindingId || (scope.bindingId && scope.bindingId !== reply.bindingId)) throw invalid();
        scope.bindingId = reply.bindingId;
      }
      return reply;
    };
    const initial = await read('load');
    let snapshot = initial.preview;
    if (snapshot?.kind === 'run' && snapshot.id) selection.runId = snapshot.id;
    if (snapshot?.kind === 'bot' && snapshot.requestId) selection.requestId = snapshot.requestId;
    signal?.throwIfAborted();
    const frame = document.createElement('iframe');
    frame.title = String(selection.entryId);
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    frame.style.cssText = 'display:block;border:0;width:100%;height:100%;min-height:120px';
    const life = new AbortController();
    const listen = { signal: life.signal };
    let active = true,
      timer: number | undefined,
      busy = false;
    let ready!: () => void, cancelled!: () => void;
    const loaded = new Promise<void>((resolve, reject) => {
      ready = resolve;
      cancelled = () => reject(invalid());
    });
    const deadline = window.setTimeout(() => {
      dispose();
    }, 15000);
    const dispose = () => {
      if (!active) return;
      active = false;
      life.abort();
      clearTimeout(timer);
      clearTimeout(deadline);
      frame.remove();
      cancelled();
    };
    const fail = () => {
      dispose();
      container.dispatchEvent(new CustomEvent('steamharness:entry-unavailable'));
    };
    const post = (data: object) => frame.contentWindow?.postMessage({ ...data, nonce: initial.nonce }, '*');
    const theme = () => post({ type: 'steamharness:kanban-theme', theme: document.documentElement.dataset.theme });
    const check = async () => {
      if (!active) return;
      try {
        await read('check');
        if (active) timer = window.setTimeout(check, 2000);
      } catch {
        fail();
      }
    };
    window.addEventListener(
      'message',
      (event) => {
        const data = event.data;
        if (!active || event.source !== frame.contentWindow || data?.nonce !== initial.nonce) return;
        if (data.type === 'steamharness:kanban-ready' && selection.kind === 'kanban') {
          ready();
          theme();
          post({ type: 'steamharness:kanban-presentation', presentation: { mode: 'card', params } });
        } else if (data.type === 'steamharness:kanban-bridge-request') {
          const ok = data.operation === 'runtime.getLocale';
          const reply = (value?: unknown) =>
            post({ type: 'steamharness:kanban-bridge-response', ok, requestId: data.requestId, value });
          if (ok) void request('runtime.getLocale', {}).then(reply, () => reply('en'));
          else reply();
        } else if (data.type === 'steamharness:preview-read' && selection.kind !== 'kanban' && !busy) {
          if (snapshot) {
            post({ type: 'entry-preview', requestId: data.requestId, preview: snapshot });
            snapshot = undefined;
            ready();
            return;
          }
          busy = true;
          void read('read')
            .then(({ preview }) => post({ type: 'entry-preview', requestId: data.requestId, preview }), fail)
            .finally(() => {
              busy = false;
            });
        }
      },
      listen
    );
    window.addEventListener('steamharness:kanban-theme-change', theme, listen);
    window.addEventListener('pagehide', dispose, listen);
    window.addEventListener('steamharness:kanban-configuration-change', dispose, listen);
    signal?.addEventListener('abort', dispose, listen);
    frame.onload = theme;
    frame.src = new URL(initial.url, location.href).href;
    container.append(frame);
    await loaded;
    clearTimeout(deadline);
    signal?.throwIfAborted();
    if (scope) timer = window.setTimeout(check, 2000);
    const readonly = async () => {
      throw Object.assign(invalid(), { code: 'PROJECT_CAPABILITY_DENIED' });
    };
    return Object.freeze({
      dispose: async () => dispose(),
      instanceId: initial.nonce,
      configurationId: '',
      invoke: readonly,
      setMode: async (mode: string) => {
        if (mode !== 'preview') await readonly();
      },
      update: readonly,
      retry: readonly,
    });
  };
}
