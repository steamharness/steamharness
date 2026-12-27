import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateProjectValues, type Project } from '../web/workflow-types';
import type { RunRecord } from '../web/workflow-workspace';

const host = vi.hoisted(() => ({ postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn(), reloadProject: vi.fn() }));
const outputOptions = vi.hoisted(() => vi.fn());
const fileOptions = vi.hoisted(() => ({ current: undefined as { pasteFile(name: string): void } | undefined }));
vi.mock('../web/ui/aggregate', () => ({ mountAggregateToolbar: () => ({ update() {}, rendered() {} }) }));
vi.mock('../web/ui/host', () => ({ acquireProjectHost: () => host }));
vi.mock('../web/ui/workflow-fields', () => ({ Fields: class { constructor(_root: unknown, _actions: unknown, options: { pasteFile(name: string): void }) { fileOptions.current = options; } close() {} render() {} update() {} } }));
const follow = vi.hoisted(() => ({ setScope: vi.fn(), resume: vi.fn(), dispose: vi.fn() }));
vi.mock('../web/ui/output-follow', () => ({ OutputFollow: class { setScope = follow.setScope; resume = follow.resume; dispose = follow.dispose; } }));
vi.mock('../web/ui/conversation-output', () => ({ ConversationOutput: class {
  constructor(_root: unknown, options: unknown) { outputOptions(options); }
  update() {}
  setConnected() {}
} }));
vi.mock('../web/ui/conversation-tools', () => ({ ConversationTools: class { closeUsage() {} close() {} skillsResult() {} } }));
vi.mock('../web/ui/project-configurations', () => ({ projectConfigurationsButton: () => '', mountProjectConfigurations: () => {} }));

class Element {
  hidden = true;
  disabled = false;
  open = false;
  textContent = '';
  private html = '';
  get innerHTML() { return this.html; }
  set innerHTML(value: string) {
    this.html = value;
    this.replaceChildren();
    const icon = value.match(/^<span class="([^"]+)" aria-hidden="true"><\/span>$/);
    if (icon) { const glyph = new Element(); glyph.className = icon[1]; this.append(glyph); }
  }
  className = '';
  title = '';
  ariaLabel = '';
  value = '';
  dataset: Record<string, string> = {};
  children: Element[] = [];
  parentElement?: Element;
  attributes = new Map<string, string>();
  get childNodes() { return this.children; }
  get firstElementChild() { return this.children[0]; }
  get lastElementChild() { return this.children.at(-1); }
  onclick?: () => void;
  events = new Map<string, (event: { preventDefault(): void }) => void>();
  classList = { add: vi.fn(), toggle: vi.fn(), contains: (value: string) => this.className.split(' ').includes(value) };
  scrollIntoView = vi.fn();
  append(...elements: Element[]) { for (const element of elements) { this.insertBefore(element, null); } }
  insertBefore(element: Element, before: Element | null) {
    element.remove(); this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, element); element.parentElement = this;
  }
  prepend() {}
  before(element: Element) { this.parentElement?.insertBefore(element, this); }
  matches() { return false; }
  contains(element: Element): boolean { return !!element && (element === this || this.children.some(child => child.contains(element))); }
  remove() { if (this.parentElement) { this.parentElement.children = this.parentElement.children.filter(child => child !== this); this.parentElement = undefined; } }
  replaceChildren(...elements: Element[]) { for (const child of [...this.children]) { child.remove(); } this.append(...elements); }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string) { this.attributes.delete(name); }
  addEventListener(type: string, callback: (event: { preventDefault(): void }) => void) { this.events.set(type, callback); }
  querySelector(selector: string) {
    if (selector === '.run-subtitle') return this.children.find(child => child.className === 'run-subtitle');
    return selector === ':scope > .sh-history-result' ? this.children.find(child => child.className === 'sh-history-result') : undefined;
  }
  querySelectorAll(selector: string) {
    if (selector === '.session') return this.children.map(child => child.firstElementChild);
    return selector === '.workflow-entry' ? this.children.filter(child => child.className === 'workflow-entry') : [];
  }
  close() { this.open = false; }
  click() { this.onclick?.(); this.events.get('click')?.({ preventDefault() {} }); }
}

const project: Project = {entryId:"main",aggregateName:"Test aggregate",defaultEntry:"main",entryRoot:'/workflow-ui',entries:[{entryId:"main",name:"Main",type:'workflow',root:".",entry:"index.ts"}],
  id: 'workflow-ui', uri: 'file:///workflow-ui', folderPath: '/workflow-ui', name: 'Studio Control', projectType: 'workflow', fields: [],
  defaultEntrypoint: 'theme', entrypoints: [
    { id: 'theme', title: 'Set Studio theme', fields: [{ name: 'theme', label: 'Theme', type: 'string', required: true }] },
    { id: 'state', title: 'Get Studio state', fields: [] },
  ],
};
function state(run?: RunRecord) {
  return { type: 'state', project, drafts: {}, runs: run ? [run] : [], run, running: false, runningCount: run?.status === 'running' ? 1 : 0,
    history: { total: run ? 1 : 0, hasMore: false, query: '' }, account: { status: 'unauthenticated' }, authenticationRevision: 0 };
}
function record(status: RunRecord['status']): RunRecord {
  return { id: status, scopeId: status, title: 'Get Studio state', entrypointId: 'state', status, createdAt: 1, updatedAt: 1,
    args: [], params: {}, policies: {}, items: [], files: [], events: [], nodes: [], logs: '', resolvedInputs: [],
    ...(status === 'failed' ? { error: 'Run failure' } : {}) };
}

beforeEach(() => { vi.resetModules(); vi.clearAllMocks(); });
afterEach(() => { vi.unstubAllGlobals(); });

async function fixture(workbench = false, initial: ReturnType<typeof state> & { runtimeStorage?: { ready: boolean } } = state(), surface: 'local' | 'remote' | 'embedded' = 'local') {
  const elements = new Map<string, Element>();
  const element = (id: string) => { if (!elements.has(id)) { elements.set(id, new Element()); } return elements.get(id)!; };
  let receive!: (event: { data: unknown; source: null | Window }) => void;
  vi.stubGlobal('location', { href: 'http://localhost/entries/example/' });
  const body = element('body');
  if (surface === 'remote') body.dataset.remoteViewer = 'true';
  vi.stubGlobal('document', { body, documentElement: { lang: 'en', dataset: surface === 'embedded' ? {workflowLayout:'run'} : {} },
    querySelectorAll: () => [], querySelector: element, getElementById: element, createElement: () => new Element(), addEventListener() {} });
  vi.stubGlobal('window', { addEventListener() {}, location: { search: workbench ? '?projectView=view&studioProjectWorkbench=1' : '' }, parent: { postMessage: vi.fn() } });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal('addEventListener', (_type: string, callback: typeof receive) => { receive = callback; });
  await import('../web/ui/workflow-main');
  const emit = (data: unknown) => receive({ data, source: null });
  emit(initial); emit({ type: 'connection', status: 'connected' });
  const request = (type: string) => host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === type).at(-1)!;
  const resolved = () => { const message = request('resolve'); emit({ type: 'params', entrypointId: message.entrypointId, requestId: message.requestId, params: {} }); };
  const fail = (message: Record<string, unknown>, text = 'Please enter Theme.') => emit({ type: 'error', requestType: message.type, errorScope: message.errorScope, message: text });
  if (request('resolve')) resolved();
  const select = (id: string) => { element('entrypoints').children.find(child => child.dataset.entrypoint === id)!.children[0].click(); resolved(); };
  const workbenchAction = (workflowRun: object, source: Window | null = window.parent) => receive({ data: { type: 'workflow-host', workflowRun }, source });
  return { element, emit, request, fail, select, workbenchAction };
}

it.each(['local','remote','embedded'] as const)('gates entry cards in the %s run surface', async surface => {
  await fixture(false, state(), surface);
  expect(outputOptions).toHaveBeenCalledWith(expect.objectContaining({
    entryLinks: surface !== 'remote',
  }));
});

it('reveals the active form on first open and reopens its collapsed group on New run without resetting the draft', async () => {
  const { element, emit } = await fixture(true);
  const detail = element('workflow-form').parentElement!;
  expect(detail.scrollIntoView).toHaveBeenCalledTimes(1);
  const group = new Element(); group.className = 'workflow-group'; group.append(detail);
  detail.open = false;
  element('raw-args').value = '["draft"]';
  emit(state());
  expect(detail.open).toBe(false);
  element('new').click(); emit(state());
  expect([group.open, detail.open]).toEqual([true, true]);
  expect(detail.scrollIntoView).toHaveBeenCalledTimes(2);
  expect(element('raw-args').value).toBe('["draft"]');
});

it('keeps preview read errors local, without replacing the running workspace alert',async()=>{
  const {emit,element}=await fixture(false,state(),'embedded');
  emit({type:'error',requestType:'preview-entry-card',requestId:'preview',message:'Unavailable preview'});
  expect(element('error').textContent).not.toContain('Unavailable preview');
  emit({type:'error',requestType:'open-entry-card',requestId:'open',message:'Missing run'});
  expect(element('error').textContent).toContain('Missing run');
});

it('waits for Workflow storage before opening a run, never resolves a hidden form, and allows starting concurrent runs', async () => {
  const { emit, request, element } = await fixture(true, { ...state(), runtimeStorage: { ready: false } });
  expect(window.parent.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'workflow-workbench' }), '*');
  const run = { ...record('running'), id: crypto.randomUUID() };
  emit({ ...state(run), occupiedId: run.id, occupiedIds: [run.id], occupiedRun: run, occupiedRuns: [run], running: true });
  expect(window.parent.postMessage).toHaveBeenCalledWith(expect.objectContaining({ id: run.id, busy: true }), '*');
  emit({ ...state(), occupiedId: run.id, occupiedIds: [run.id], occupiedRun: run, occupiedRuns: [run], running: true });
  const formResolve = request('resolve');
  expect(formResolve).toMatchObject({ entrypointId: 'theme' });
  emit({ type: 'params', entrypointId: formResolve.entrypointId, requestId: formResolve.requestId, params: {} });
  expect(element('run').disabled).toBe(false);
  emit(state({ ...run, status: 'success' }));
  host.postMessage.mockClear();
  emit({ type: 'connection', status: 'disconnected' }); emit({ type: 'connection', status: 'connected' });
  expect(request('resolve')).toBeUndefined();
  element('new').click(); emit(state());
  expect(request('resolve')).toMatchObject({ entrypointId: 'theme' });
});

it('does not release a Workbench submission on an intermediate draft update and settles a failed submission', async () => {
  const { element, emit, request, fail, workbenchAction } = await fixture(true);
  const requestId = crypto.randomUUID();
  element('run').click();
  expect(window.parent.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ busy: true }), '*');
  emit(state());
  expect(element('run').disabled).toBe(true);
  workbenchAction({ action: 'flush', requestId });
  emit({ type: 'error', requestType: 'open-url', message: 'Preview failed' });
  expect(element('run').disabled).toBe(true);
  expect(window.parent.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ flushed: requestId }), '*');
  fail(request('workflow-run'));
  expect(element('run').disabled).toBe(false);
  expect(window.parent.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ busy: false, flushed: requestId }), '*');
});

it('routes run history actions only from the embedded Workflow Workbench and reports scalar selection receipts', async () => {
  const { element, emit, request, workbenchAction } = await fixture(true);
  const id = crypto.randomUUID(), requestId = crypto.randomUUID();
  expect(element('menu-toggle').hidden).toBe(true);
  workbenchAction({ action: 'open', id }, null);
  workbenchAction({ action: 'open', id: 'invalid' });
  expect(request('workflow-select')).toBeUndefined();
  workbenchAction({ action: 'open', id });
  expect(request('workflow-select')).toMatchObject({ id });
  emit(state({ ...record('success'), id, logs: 'private result' }));
  workbenchAction({ action: 'pin', id, pinned: true });
  expect(request('workflow-pin')).toMatchObject({ id, pinned: true });
  workbenchAction({ action: 'export', id });
  expect(request('workflow-export')).toMatchObject({ id });
  workbenchAction({ action: 'flush', requestId });
  expect(window.parent.postMessage).toHaveBeenLastCalledWith({ type: 'workflow-workbench', version: 1, id, busy: false, flushed: requestId }, '*');
  expect(JSON.stringify(vi.mocked(window.parent.postMessage).mock.calls)).not.toContain('private result');
  workbenchAction({ action: 'new' }, null);
  workbenchAction({ action: 'new', id });
  expect(request('workflow-select').id).toBe(id);
  workbenchAction({ action: 'new' });
  expect(request('workflow-select').id).toBeUndefined();
  emit(state());
  expect(element('entrypoints').hidden).toBe(false);
  expect(request('workflow-run')).toBeUndefined();
});

it('keeps standalone Workflow navigation independent from workbench commands', async () => {
  const { request, workbenchAction } = await fixture();
  workbenchAction({ action: 'new' });
  workbenchAction({ action: 'delete', id: crypto.randomUUID() });
  workbenchAction({ action: 'open', id: crypto.randomUUID() });
  expect(request('workflow-select')).toBeUndefined();
  expect(window.parent.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'workflow-workbench' }), '*');
});

it('does not acknowledge a parked Workflow form before its pending parameters settle', async () => {
  const { element, request, emit, workbenchAction } = await fixture(true);
  const requestId = crypto.randomUUID(), previous = request('resolve');
  const raw = element('raw-args'); raw.value = '["edited"]'; raw.events.get('input')!({ preventDefault() {} });
  workbenchAction({ action: 'flush', requestId });
  const receipt = expect.objectContaining({ type: 'workflow-workbench', flushed: requestId });
  expect(window.parent.postMessage).not.toHaveBeenCalledWith(receipt, '*');
  await vi.waitFor(() => expect(request('resolve')).not.toBe(previous));
  const current = request('resolve');
  expect(current.rawArgs).toBe(raw.value);
  emit({ type: 'error', requestType: 'resolve', requestId: previous.requestId, message: 'Old request' });
  emit({ type: 'error', requestType: 'open-path', message: 'Preview failed' });
  expect(window.parent.postMessage).not.toHaveBeenCalledWith(receipt, '*');
  expect(element('workflow-form').attributes.get('aria-busy')).toBe('true');
  emit({ type: 'params', entrypointId: current.entrypointId, requestId: current.requestId, params: {} });
  expect(window.parent.postMessage).toHaveBeenCalledWith(receipt, '*');
});

describe('Workflow request alerts', () => {
  it('places project reload directly before the avatar and saves the current form before reloading', async () => {
    const { element } = await fixture();
    expect(element('#app').innerHTML).toMatch(/id="project-reload"[^]*?<\/button><button id="project-info"/);
    const raw = element('raw-args'); raw.value = '["edited"]'; raw.events.get('input')!({ preventDefault() {} });
    host.reloadProject.mockRejectedValueOnce(new Error('Project is busy.'));
    element('project-reload').click();
    expect(host.reloadProject).toHaveBeenCalledWith(expect.objectContaining({ type: 'workflow-draft', entrypointId: 'theme', rawArgs: '["edited"]' }));
    await vi.waitFor(() => expect(element('error').textContent).toBe('Project is busy.'));
    expect(element('project-reload').disabled).toBe(false);
  });

  it('clears a clipboard read alert before retrying and ignores a late failure from the earlier read', async () => {
    const { element, emit, request, fail } = await fixture();
    fileOptions.current!.pasteFile('image'); const first = request('attach'); fail(first, 'Clipboard denied');
    expect(element('error').hidden).toBe(false);
    fileOptions.current!.pasteFile('image'); const retry = request('attach');
    expect(retry.clipboard).toBe(true); expect(retry.errorScope).not.toBe(first.errorScope);
    expect(element('error').hidden).toBe(true); fail(first, 'Old clipboard error'); expect(element('error').hidden).toBe(true);
    fail(retry, 'No image found'); expect(element('error').textContent).toBe('No image found');
  });
  it('keeps request-scoped resource failures out of the run alert', async () => {
    const { element, emit } = await fixture();
    emit({ type: 'error', requestType: 'resource', requestId: 'map-preview', message: 'Preview failed' });
    expect(element('error').hidden).toBe(true);
    emit({ type: 'error', requestType: 'workflow-start', message: 'Run failed' });
    expect(element('error').hidden).toBe(false);
    expect(element('error').textContent).toBe('Run failed');
  });

  it('keeps required validation and clears its alert when a later run succeeds and a new run is opened', async () => {
    const { element, emit, request, fail, select } = await fixture();
    element('run').click();
    let validation = '';
    try { validateProjectValues(project.entrypoints[0].fields!, {}); } catch (error) { validation = (error as Error).message; }
    expect(validation).toContain('Theme'); fail(request('workflow-run'), validation);
    expect(element('error').hidden).toBe(false); expect(element('error').textContent).toBe(validation);
    select('state'); expect(element('error').hidden).toBe(true);
    element('run').click(); emit(state(record('success')));
    expect(element('error').hidden).toBe(true); expect(element('error').textContent).toBe('');
    element('new').click(); emit(state());
    expect(element('error').hidden).toBe(true);
  });

  it('clears the alert immediately on new, even before any server state update', async () => {
    const { element, request, fail } = await fixture();
    element('run').click(); fail(request('workflow-run'));
    element('new').click();
    expect(request('workflow-select').id).toBeUndefined();
    expect(element('error').hidden).toBe(true); expect(element('error').textContent).toBe('');
  });

  it('clears an old alert on retry and still displays the new request failure', async () => {
    const { element, request, fail } = await fixture();
    element('run').click(); fail(request('workflow-run'), 'First validation error');
    element('run').click(); expect(element('error').hidden).toBe(true);
    fail(request('workflow-run'), 'Second validation error');
    expect(element('error').hidden).toBe(false); expect(element('error').textContent).toBe('Second validation error');
  });

  it.each(['new', 'entrypoint'])('ignores a late failure after moving to %s without releasing a newer submission', async target => {
    const { element, request, fail, select } = await fixture();
    element('run').click(); const previous = request('workflow-run');
    if (target === 'new') { element('new').click(); } else { select('state'); }
    fail(previous); expect(element('error').hidden).toBe(true);
    expect(element('run').disabled).toBe(false);
    element('run').click(); const current = request('workflow-run');
    expect(element('run').disabled).toBe(true);
    fail(previous); expect(element('run').disabled).toBe(true); expect(element('error').hidden).toBe(true);
    fail(current, 'Current failure');
    expect(element('run').disabled).toBe(false); expect(element('error').textContent).toBe('Current failure');
  });

  it('clears request alerts on a changed run while preserving the run failure and history', async () => {
    const { element, emit, request, fail } = await fixture();
    element('run').click(); fail(request('workflow-run'));
    emit(state(record('failed')));
    expect(element('error').hidden).toBe(true); expect(element('run-error').hidden).toBe(false);
    expect(element('run-error').textContent).toBe('Run failure');
    element('new').click(); emit(state());
    expect(element('entrypoints').hidden).toBe(false); expect(element('run-detail').hidden).toBe(true);
    emit(state(record('failed'))); expect(element('run-error').textContent).toBe('Run failure');
  });

  it('still displays the current request failure when its state update arrives first', async () => {
    const { element, emit, request, fail } = await fixture();
    emit(state(record('success')));
    element('new').click(); const selection = request('workflow-select');
    emit(state()); fail(selection, 'Unable to save selection');
    expect(element('error').hidden).toBe(false); expect(element('error').textContent).toBe('Unable to save selection');
  });
});

describe('Workflow history indicators', () => {
  it('opens completed history at the top and pauses live following when the user inspects parameters', async () => {
    const { element, emit } = await fixture();
    const failed = { ...record('failed'), args: ['--input', '{}'], params: { input: 'new draft' } };
    emit(state(failed));
    expect(follow.setScope).toHaveBeenLastCalledWith(failed.id, false);
    expect(element('run-list').firstElementChild.firstElementChild.querySelector('.run-subtitle')?.firstElementChild.textContent).toBe('input={}');
    const live = record('running');
    emit(state(live));
    expect(follow.setScope).toHaveBeenLastCalledWith(live.id, true);
    element('run-input').open = true;
    emit(state({ ...live, logs: 'New output' }));
    expect(follow.setScope).toHaveBeenLastCalledWith(live.id, false);
    expect(element('run-input').open).toBe(true);
    emit(state(record('success')));
    expect(element('run-input').open).toBe(false);
  });

  it('keeps the running icon stable during streaming and reordering, then shows the failure', async () => {
    const { element, emit, request } = await fixture();
    const running = record('running'), completed = record('success');
    emit({ ...state(running), runs: [running, completed] });
    const wrapper = element('run-list').children[0];
    const row = wrapper.firstElementChild;
    const spinner = row.children[1].firstElementChild;
    expect(spinner.className).toContain('codicon-loading');
    expect(row.ariaLabel).toContain('Running');
    for (let index = 0; index < 4; index++) {
      emit({ ...state(completed), runningCount: 1, runs: [running, completed] });
      expect(element('run-list').children[0]).toBe(wrapper); expect(row.children[1].firstElementChild).toBe(spinner);
    }
    emit({ ...state(completed), runningCount: 1, runs: [completed, { ...running, title: 'Renamed running workflow' }] });
    expect(element('run-list').children[1]).toBe(wrapper); expect(row.children[1].firstElementChild).toBe(spinner);
    expect(row.children[0].textContent).toBe('Renamed running workflow'); row.click();
    expect(request('workflow-select').id).toBe(running.id);
    emit({ ...state(completed), runs: [completed, { ...running, status: 'failed' }] });
    expect(row.children[1].textContent).toBe('Failed');
    expect(row.ariaLabel).toContain('Failed');
    emit(state(completed)); expect(element('run-list').children).toHaveLength(1);
  });

  it('uses the project running count even when search or pagination hides the running record', async () => {
    const { element, emit } = await fixture();
    emit({ ...state(), runningCount: 1, history: { total: 40, hasMore: true, query: 'No match' } });
    const count = element('running-count'), glyph = count.firstElementChild;
    expect(element('run-list').children).toHaveLength(0); expect(count.hidden).toBe(false);
    expect(count.lastElementChild!.textContent).toBe('1'); expect(count.ariaLabel).toBe('Running workflows: 1');
    emit({ ...state(record('success')), runningCount: 1 });
    expect(count.hidden).toBe(false); expect(count.firstElementChild).toBe(glyph);
    emit(state(record('success'))); expect(count.hidden).toBe(true);
  });

  it('keeps the count working with an existing host that has not restarted to provide runningCount', async () => {
    const { element, emit } = await fixture();
    const { runningCount: _, ...previousState } = state();
    emit({ ...previousState, occupiedRun: record('running') });
    expect(element('running-count').hidden).toBe(false); expect(element('running-count').lastElementChild!.textContent).toBe('1');
    emit({ ...previousState, occupiedRun: record('waiting_for_input') }); expect(element('running-count').hidden).toBe(true);
    emit(previousState); expect(element('running-count').hidden).toBe(true);
  });

  it('streams live logs directly in the Result view, detects clickable URLs, follows Logs tab, and exposes a Stop button', async () => {
    const { element, emit, request } = await fixture();
    const active = {
      ...record('running'),
      logs: '\u001b[32mVITE v6 ready\u001b[0m\n  ➜  Local: http://localhost:5173/\n',
    };
    emit({ ...state(active), occupiedId: active.id, occupiedRun: active, running: true, runningCount: 1 });

    expect(element('stop-run').hidden).toBe(false);
    expect(element('run-live-logs').hidden).toBe(false);
    expect(element('run-live-logs').dataset.status).toBe('running');
    expect(element('live-logs-output').textContent).toBe('VITE v6 ready\n  ➜  Local: http://localhost:5173/\n');
    expect(element('live-logs-urls').hidden).toBe(false);
    expect(element('live-logs-urls').children).toHaveLength(1);

    element('live-logs-urls').children[0].click();
    expect(request('open-url')).toMatchObject({ url: 'http://localhost:5173/' });

    const wrapper = element('run-list').children[0];
    const row = wrapper.firstElementChild!;
    const spinner = row.children[1].firstElementChild;
    expect(spinner.className).toContain('codicon-loading');

    const updated = { ...active, logs: `${active.logs}HMR update /src/App.tsx\n` };
    emit({ ...state(updated), occupiedId: updated.id, occupiedRun: updated, running: true, runningCount: 1 });
    expect(element('live-logs-output').textContent).toContain('HMR update /src/App.tsx');
    expect(row.children[1].firstElementChild).toBe(spinner);

    follow.setScope.mockClear();
    element('tab-logs').click();
    expect(follow.setScope).toHaveBeenLastCalledWith(updated.id, true);

    element('stop-run').click();
    expect(request('workflow-stop')).toMatchObject({ type: 'workflow-stop', id: updated.id });

    const stopped = { ...updated, status: 'aborted' as const, durationMs: 4200 };
    emit({ ...state(stopped), running: false, runningCount: 0 });
    expect(element('stop-run').hidden).toBe(true);
    expect(element('run-live-logs').hidden).toBe(false);
    expect(element('run-live-logs').dataset.status).toBe('stopped');
    expect(row.children[1].textContent).toBe('Stopped');
  });

  it('keeps the form enabled while another run is active and lets users switch or stop each concurrent run individually', async () => {
    const { element, emit, request } = await fixture();
    const run1 = { ...record('running'), id: 'run-1', title: 'Server Dev' };
    const run2 = { ...record('running'), id: 'run-2', title: 'Studio Dev' };

    emit({ ...state(), runs: [run1], occupiedId: run1.id, occupiedIds: [run1.id], occupiedRun: run1, occupiedRuns: [run1], running: true, runningCount: 1 });
    expect(element('run').disabled).toBe(false);
    expect(element('active-run').hidden).toBe(false);
    expect(element('active-run-list').children).toHaveLength(1);

    element('run').click();
    expect(element('run').disabled).toBe(true);
    emit({ ...state(), runs: [{ ...run1, logs: 'tick\n' }], occupiedId: run1.id, occupiedIds: [run1.id], occupiedRun: run1, occupiedRuns: [run1], running: true, runningCount: 1 });
    expect(element('run').disabled).toBe(true);

    emit({ ...state(run2), runs: [run2, run1], occupiedId: run2.id, occupiedIds: [run2.id, run1.id], occupiedRun: run2, occupiedRuns: [run2, run1], running: true, runningCount: 2 });
    expect(element('run').disabled).toBe(false);
    expect(element('running-count').lastElementChild!.textContent).toBe('2');
    expect(element('active-run-list').children).toHaveLength(2);

    const firstChip = element('active-run-list').children[1];
    firstChip.children[0].click();
    expect(request('workflow-select')).toMatchObject({ id: run1.id });
    firstChip.children[1].click();
    expect(request('workflow-stop')).toMatchObject({ type: 'workflow-stop', id: run1.id });
  });
});
