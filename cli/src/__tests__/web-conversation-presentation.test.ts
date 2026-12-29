// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
import { ContentSearch } from '../web/ui/content-search';
import { ConversationOutput } from '../web/ui/conversation-output';
import { collapseIntermediateDefault } from '../web/ui/conversation-presentation';
import type { ConversationMessage, OutputItem, Project } from '../web/workflow-types';

const host = vi.hoisted(() => ({ postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn() }));
vi.mock('../web/ui/host', () => ({ acquireProjectHost: () => host }));
vi.mock('../web/ui/conversation-tools', () => ({ ConversationTools: class { open = false; close() {} closeUsage() {} } }));
const outputs: ConversationOutput[] = [];
afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  for (const output of outputs.splice(0)) output.dispose();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView'); document.body.replaceChildren();
});
const text = (id: string, content: string): OutputItem => ({ id, content, contentType: 'markdown', metadata: { kind: 'agent-part', partType: 'text' } });
const tool: OutputItem = { id: 'tool', content: { tool: 'bash', status: 'success', input: { command: 'pwd' }, output: '/workspace' },
  contentType: 'json', collapsed: true, metadata: { kind: 'agent-part', partType: 'tool' } };
const memory = (name: string, status = 'success'): OutputItem => ({ ...tool, id: name, content: { tool: name, status } });
const turn = (): ConversationMessage => ({ id: 'a', role: 'assistant', content: 'Checking files\nFinal reply', status: 'success', durationMs: 1056000,
  model: 'MiniMax-M3.1-Flash', tokenUsage: { enabled: true, display: true, run: { totalTokens: 1677738 } },
  items: [text('progress', 'Checking files'), tool, text('final', 'Final reply')] });
function setup(project?: Project) {
  const header = document.createElement('header'), root = document.createElement('div'); document.body.append(header, root);
  const output = new ConversationOutput(root, { project: () => project, copy() {}, plan() {}, file() {}, image() {}, resource() {} }); outputs.push(output);
  header.append(output.processToggle);
  const update = (message: ConversationMessage, enabled = true) => output.update(message, 'project', "main", 'session', [], 'local', '[]', enabled);
  return { root, output, update, process: () => root.querySelector<HTMLDetailsElement>('.conversation-process')! };
}

it('keeps compaction visible outside collapsed tools, updates the same row and shows only the summary text', () => {
  const view = setup();
  const compact = (status: string, auto = true): OutputItem => ({
    id: 'agent-session-reply-23-compaction', contentType: 'json', collapsed: true,
    content: { type: 'compaction', auto, status, ...(status === 'success' && { summary: 'Keep <notes> intact.' }) },
    metadata: { kind: 'agent-part', partType: 'compaction', status, ...(auto && { reason: 'threshold' }) },
  });
  view.update({ ...turn(), status: 'running', items: [tool, compact('running')] });
  const row = view.root.querySelector<HTMLDetailsElement>('[data-kind="compaction"]')!;
  expect(row.dataset.state).toBe('running');
  expect(row.querySelector('summary')!.textContent).toContain('Auto-compacting context');
  row.open = true;
  view.update({ ...turn(), items: [tool, compact('success'), text('final', 'Final reply')] });
  expect(view.process().open).toBe(false);
  expect(view.process().querySelector('[data-kind="compaction"]')).toBeNull();
  expect(view.root.querySelectorAll('[data-kind="compaction"]')).toHaveLength(1);
  expect(view.root.querySelector('[data-kind="compaction"]')).toBe(row);
  expect(row.open).toBe(true);
  expect(row.textContent).toContain('Context auto-compacted');
  expect(row.textContent).toContain('Context reached the compaction threshold');
  expect(row.textContent).toContain('Keep <notes> intact.');
  expect(row.querySelector('notes')).toBeNull();
  expect(view.root.lastElementChild!.textContent?.trim()).toBe('Final reply');
  view.update({ ...turn(), items: [tool, text('final', 'Final reply'), compact('running', false)] });
  expect(row.dataset.state).toBe('running');
  expect(row.textContent).toContain('Manual request');
  expect(view.process().open).toBe(false);
  view.update({ ...turn(), status: 'failed', error: 'Interrupted', items: [tool, compact('failed')] });
  expect(row.dataset.state).toBe('failed');
  expect(row.closest('.conversation-process')).toBeNull();
});

it('collapses each completed turn independently, preserves final replies and retains expanded tool state through updates', () => {
  const first = setup(), second = setup();
  first.update(turn()); second.update({ ...turn(), id: 'b', items: [text('progress', 'Next steps'), tool, text('final', 'Second final')] });
  expect(first.process().open).toBe(false); expect(second.process().open).toBe(false);
  expect(first.process().querySelector('summary')!.hidden).toBe(true);
  expect(first.output.processToggle.getAttribute('aria-controls')).toBe(first.process().id);
  expect(second.process().id).not.toBe(first.process().id);
  expect(first.output.processToggle.getAttribute('aria-expanded')).toBe('false');
  expect(first.output.processToggle.title).toBe('Show intermediate steps');
  expect(first.process().textContent).toContain('Checking files'); expect(first.process().textContent).not.toContain('Final reply');
  expect(first.root.lastElementChild!.textContent?.trim()).toBe('Final reply');
  expect(second.root.lastElementChild!.textContent?.trim()).toBe('Second final');
  const process = first.process(), final = first.root.lastElementChild;
  first.output.processToggle.click();
  expect(first.output.processToggle.getAttribute('aria-expanded')).toBe('true');
  expect(first.output.processToggle.title).toBe('Hide intermediate steps');
  const detail = process.querySelector<HTMLDetailsElement>('.agent-activity-item')!; detail.open = true; detail.dispatchEvent(new Event('toggle'));
  first.update(turn());
  expect(first.process()).toBe(process); expect(process.open).toBe(true); expect(detail.open).toBe(true);
  expect(first.root.lastElementChild).toBe(final); expect(detail.querySelector('pre')!.textContent).toContain('pwd');
  first.update(turn(), false); expect(first.process()).toBeNull();
  expect(first.output.processToggle.hidden).toBe(true);
  expect([...first.root.children].map(child => child.className)).toEqual(['message-content', 'activity-group single-activity', 'message-content']);
  expect(first.root.lastElementChild).toBe(final); expect(second.process().open).toBe(false);
  first.update(turn()); expect(first.process().open).toBe(false);
});

it('keeps the answer before a late memory write visible together with its follow-up when replaying a completed turn', () => {
  const view = setup();
  const reply = '0.2.11 的更新内容', followUp = '下一步：无需操作。';
  const progress = text('progress', 'Checking the release notes');
  const message = { ...turn(), items: [progress, tool, text('reply', reply), memory('memory_search'), memory('memory_save'),
    { id: 'thinking', content: { text: 'Finished checking' }, metadata: { kind: 'agent-part', partType: 'reasoning' } }, text('follow-up', followUp)] };
  const visibleProse = () => [...view.root.querySelectorAll(':scope > .message-content')].map(node => node.textContent?.trim());
  view.update(message);
  expect(view.process().open).toBe(false);
  expect(visibleProse()).toEqual([reply, followUp]);
  expect(view.process().textContent).toContain('Checking the release notes');
  expect(view.process().textContent).not.toContain(reply);
  view.output.processToggle.click();
  expect(view.process().open).toBe(true);
  expect(view.process().textContent).toContain('memory_save');
  view.update(message, false);
  expect(view.process()).toBeNull();
  expect(visibleProse()).toEqual([progress.content, reply, followUp]);
});

it('folds successful memory writes after the only answer but leaves failed trailing operations visible', () => {
  const view = setup(), message = turn();
  view.update({ ...message, items: [...message.items!, memory('memory_update')] });
  expect(view.process().open).toBe(false);
  expect(view.root.lastElementChild!.textContent?.trim()).toBe('Final reply');
  view.update({ ...message, items: [...message.items!, memory('memory_update', 'failed')] });
  expect(view.process()).toBeNull();
  expect(view.root.lastElementChild!.textContent).toContain('memory_update');
});

it.each([
  ['a memory lookup without a write', [memory('memory_get')]],
  ['memory maintenance mixed with ordinary tools', [memory('memory_save'), tool]],
] as const)('still folds progress before %s', (_name, activities) => {
  const view = setup();
  view.update({ ...turn(), items: [text('progress', 'Checking facts'), ...activities, text('final', 'Final reply')] });
  expect(view.process().open).toBe(false);
  expect(view.process().textContent).toContain('Checking facts');
  expect(view.root.querySelectorAll(':scope > .message-content')).toHaveLength(1);
  expect(view.root.lastElementChild!.textContent?.trim()).toBe('Final reply');
});

it.each(['running', 'sending', 'aborted', 'waiting_for_input', undefined])('keeps %s output fully visible and folds when it succeeds', status => {
  const view = setup(); view.update({ ...turn(), status });
  expect(view.process()).toBeNull(); expect(view.root.firstElementChild!.textContent?.trim()).toBe('Checking files');
  view.update(turn()); expect(view.process().open).toBe(false);
});

it('does not hide unresolved input, inconsistent success errors, or a turn without a final result', () => {
  const view = setup();
  for (const patch of [
    { pendingInput: { requestId: 'review', fields: [] } }, { error: 'Run failed' },
    { cancelRequested: true }, { submittingInput: { requestId: 'review', values: {} } },
    { items: [tool] }, { items: [text('only', 'Only final reply')] },
  ]) { view.update({ ...turn(), ...patch } as ConversationMessage); expect(view.process()).toBeNull(); }
  view.update({ ...turn(), items: [text('progress', 'Checking'), tool, text('empty', '  ')] });
  // Text before a trailing tool/empty part is progress, without a final result yet.
  expect(view.process()).toBeNull();
  expect(view.root.querySelector(':scope > .message-content')!.textContent?.trim()).toBe('Checking');
});

it.each(['failed', 'timed_out'])('folds all %s output behind the header control and restores it during retry or when disabled', status => {
  const view = setup(), failed = { ...turn(), status, error: 'The model request timed out' };
  view.update(failed);
  expect([...view.root.children]).toEqual([view.process()]);
  expect(view.process().textContent).toContain('Final reply');
  const prose = view.process().querySelector('.message-content');
  view.output.processToggle.click(); expect(view.process().open).toBe(true);
  view.update(failed); expect(view.process().open).toBe(true);
  view.update({ ...failed, status: 'running' });
  expect(view.process()).toBeNull(); expect(view.output.processToggle.hidden).toBe(true);
  expect(view.root.firstElementChild).toBe(prose); expect(view.root.querySelector('.pending')).not.toBeNull();
  view.update(failed); expect(view.process().open).toBe(false);
  view.update(failed, false); expect(view.process()).toBeNull(); expect(view.output.processToggle.hidden).toBe(true);
  expect(view.root.textContent).toContain('Checking files'); expect(view.root.textContent).toContain('Final reply');
  // Even a failed turn without final prose can fold when its error is visible separately.
  view.update({ ...failed, items: [tool] }); expect(view.process().open).toBe(false);
  view.update({ ...failed, items: [], content: 'Partial reply' }); expect(view.process().textContent).toContain('Partial reply');
  view.update({ ...failed, items: [], content: '' }); expect(view.process()).toBeNull(); expect(view.output.processToggle.hidden).toBe(true);
});

it('keeps diagnostics visible when a failed turn has no error or still needs user input', () => {
  const view = setup();
  for (const patch of [
    { error: undefined }, { error: '' }, { error: '  ' },
    { pendingInput: { requestId: 'review', fields: [] } }, { cancelRequested: true },
    { submittingInput: { requestId: 'review', values: {} } },
  ]) {
    view.update({ ...turn(), status: 'failed', error: 'Run failed', ...patch } as ConversationMessage);
    expect(view.process()).toBeNull(); expect(view.output.processToggle.hidden).toBe(true);
    expect(view.root.firstElementChild!.textContent?.trim()).toBe('Checking files');
  }
});

it('keeps a plan, trailing citations, usage and resource previews visible outside the process', () => {
  const view = setup();
  const card: OutputItem = { id: 'card', content: { tool: 'workflow-ui_present_card', status: 'success', input: {
    action: 'upsert', cardId: 'preview', kind: 'browser', title: 'Preview', target: { url: 'https://example.com' }, preview: true,
  } }, metadata: { kind: 'agent-part', partType: 'tool' } };
  const ring: OutputItem = { id: 'usage', display: { type: 'ring', placement: 'inline' }, content: { value: 4, total: 10 } };
  const citation: OutputItem = { id: 'sources', content: '- source', contentType: 'markdown', collapsed: true, metadata: { kind: 'agent-part', partType: 'sources' }, title: 'Sources' };
  const message = { ...turn(), items: [text('progress', 'Checking'), tool, card, text('more-progress', 'Checking again'), { ...tool, id: 'another-tool' }, text('final', 'Final reply'), citation, ring] };
  view.update(message);
  expect(view.process().querySelector('.resource-card')).toBeNull(); expect(view.process().querySelector('.output-detail')).toBeNull();
  const resource = view.root.querySelector<HTMLElement>(':scope > .resource-card')!; expect(resource).not.toBeNull();
  const frame = document.createElement('iframe'); resource.querySelector('.resource-inline')!.append(frame);
  const mount = vi.spyOn(view.root, 'insertBefore');
  view.update(message, false); view.update(message);
  expect(mount.mock.calls.some(([node]) => node === resource)).toBe(false);
  expect(view.root.querySelector('.resource-card')).toBe(resource); expect(frame.isConnected).toBe(true);
  expect(view.process().contains(frame)).toBe(false);
  view.update({ ...message, status: 'failed', error: 'Run failed' });
  expect(view.process().contains(resource)).toBe(true); expect(view.process().contains(frame)).toBe(true);
  view.output.processToggle.click(); view.output.processToggle.click();
  view.update({ ...message, status: 'failed', error: 'Run failed' }, false);
  expect(view.root.querySelector(':scope > .resource-card')).toBe(resource); expect(resource.contains(frame)).toBe(true);
  view.update({ ...turn(), items: [text('progress', 'Planning'), tool, { id: 'plan', content: 'The final plan', contentType: 'markdown', collapsed: true, metadata: { kind: 'agent-notice', plan: true } }] });
  expect(view.root.querySelector(':scope > .plan-card')).not.toBeNull(); expect(view.process().textContent).toContain('Planning');
});

it('shows the target entry, project or matching type icon even on collapsed titles', () => {
  const own = {icon:'code',iconBackgroundColor:'#333333'} as const;
  const projectIcon = {icon:'boxes',iconBackgroundColor:'#115e59'} as const;
  const custom = {icon:'zap',iconBackgroundColor:'#673a52',iconColor:'#feedaa'} as const;
  const project = {id:'project',entryId:'main',projectType:'bot',projectCard:own,aggregateProjectCard:projectIcon,
    entries:[{entryId:'tasks',type:'kanban'},{entryId:'jobs',type:'workflow',projectCard:custom},{entryId:'pilot',type:'bot'}]} as Project;
  const items = ['tasks','jobs','pilot'].map((entryId,index)=>({id:'entry-card:'+entryId,metadata:{kind:'entry-card'},
    content:{entryId,cardId:entryId,title:entryId,preview:false,...(index===1 && {runId:crypto.randomUUID()}),
      ...(index===2 && {conversationId:crypto.randomUUID()})}}));
  const view=setup(project);
  view.update({...turn(),items});
  const icons=(root:Element)=>Array.from(root.querySelectorAll<HTMLImageElement>('.resource-target > img.entry-title-icon'));
  const images=icons(view.root);
  expect(images.map(image=>image.src)).toEqual([projectAvatarDataUrl(projectIcon,'kanban'),
    projectAvatarDataUrl(custom,'workflow'),projectAvatarDataUrl(projectIcon,'bot')]);
  expect(images.every(image=>image.alt==='' && image.nextElementSibling?.className==='resource-title')).toBe(true);
  view.update({...turn(),items,status:'running'});
  expect(icons(view.root)[0]).toBe(images[0]);
  const plain=setup({...project,aggregateProjectCard:undefined,entries:[]});
  plain.update({...turn(),items});
  expect(icons(plain.root).map(image=>image.src)).toEqual(['kanban','workflow','bot'].map(type=>projectAvatarDataUrl(undefined,type as Project['projectType'])));
});

it('separates preview visibility from reading size and keeps the same content when zooming', async () => {
  const view = setup();
  const conversationId = crypto.randomUUID();
  view.update({ ...turn(), items: [{ id: 'entry-card:pilot', metadata: { kind: 'entry-card' },
    content: { entryId: 'pilot', cardId: 'pilot', title: 'Pilot', conversationId, preview: false } }] });
  await Promise.resolve();
  const card = view.root.querySelector<HTMLElement>('.entry-preview')!;
  const content = card.querySelector<HTMLElement>('.entry-content')!;
  const toggle = card.querySelector<HTMLButtonElement>('[data-action=inline]')!;
  const zoom = card.querySelector<HTMLButtonElement>('[data-action=expand]')!;
  expect(toggle.title).toBe('Expand preview');
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(zoom.hidden).toBe(true);
  toggle.click();
  const requestId = card.dataset.previewRequest;
  window.dispatchEvent(new MessageEvent('message', { data: { type: 'entry-preview', requestId,
    preview: { id: conversationId, entryId: 'pilot', kind: 'bot', status: 'success', content: [{ text: 'Short reply' }] } } }));
  const body = content.querySelector('.entry-body');
  expect(body?.textContent).toContain('Short reply');
  expect(toggle.title).toBe('Collapse preview');
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(zoom.hidden).toBe(false);
  expect(zoom.title).toBe('Enlarge preview');
  expect(zoom.getAttribute('aria-pressed')).toBe('false');
  zoom.click();
  expect(zoom.title).toBe('Restore preview size');
  expect(zoom.getAttribute('aria-pressed')).toBe('true');
  expect(toggle.title).toBe('Collapse preview');
  expect(content.classList.contains('expanded')).toBe(true);
  zoom.click();
  expect(zoom.getAttribute('aria-pressed')).toBe('false');
  expect(content.classList.contains('expanded')).toBe(false);
  expect(content.querySelector('.entry-body')).toBe(body);
  expect(card.dataset.previewRequest).toBe(requestId);
  toggle.click();
  expect(content.hidden).toBe(true);
  expect(zoom.hidden).toBe(true);
});

it('keeps a failed open on the clicked entry, preserves its preview and clears it on retry', async () => {
  const root = document.createElement('div'), resource = vi.fn();
  document.body.append(root);
  const output = new ConversationOutput(root, { copy() {}, plan() {}, file() {}, image() {}, resource });
  outputs.push(output);
  const conversationId = crypto.randomUUID();
  const item = { id: 'entry-card:pilot', metadata: { kind: 'entry-card' }, content: {
    entryId: 'pilot', cardId: 'pilot', title: 'Pilot', conversationId,
  } };
  output.update({ ...turn(), items: [item] }, 'project', 'main', 'session', []);
  await Promise.resolve();
  const card = root.querySelector<HTMLElement>('.entry-preview')!;
  const reply = (data: object) => window.dispatchEvent(new MessageEvent('message', { data }));
  reply({ type: 'entry-preview', requestId: card.dataset.previewRequest,
    preview: { id: conversationId, entryId: 'pilot', kind: 'bot', status: 'success', content: [{ text: 'Pilot result' }] } });
  const click = (selector: string) => {
    card.querySelector<HTMLButtonElement>(selector)!.click();
    const requestId = resource.mock.calls.at(-1)![2];
    expect(requestId).toBeTruthy();
    return requestId;
  };
  const fail = (requestId: string) => reply({ type: 'entry-open-error', requestId, message: 'Missing turn' });
  const previous = click('.resource-target');
  const current = click('[data-action=open-bot]');
  fail(previous);
  expect(card.querySelector('[role=alert]')).toBeNull();
  fail(current);
  expect(card.querySelector('[role=alert]')?.textContent).toBe('Missing turn');
  expect(card.querySelector('.entry-content')?.textContent).toContain('Pilot result');
  click('.resource-target');
  fail(current);
  expect(card.querySelector('[role=alert]')).toBeNull();
});

it('does not borrow a local namesake icon or load a URL from a dependency preview',async()=>{
  const view=setup({id:'project',entries:[{entryId:'pilot',type:'bot',projectCard:{icon:'code',iconBackgroundColor:'#efefef'}}]} as Project);
  const conversationId=crypto.randomUUID();
  const item={id:'entry-card:pilot',metadata:{kind:'entry-card'},content:{entryId:'pilot',cardId:'pilot',title:'Pilot',conversationId,
    dependency:{alias:'tools',bindingId:crypto.randomUUID(),sourceRunId:'source'}}};
  view.update({...turn(),items:[item]});
  await Promise.resolve();
  const root=view.root.querySelector<HTMLElement>('.entry-preview')!;
  const icon=root.querySelector<HTMLImageElement>('.entry-title-icon')!;
  expect(icon.src).toBe(projectAvatarDataUrl(undefined,'bot'));
  const projectCard={icon:'brain',iconBackgroundColor:'#456789',iconUrl:'https://example.invalid/remote.png'} as const;
  const reply=(requestId?:string)=>window.dispatchEvent(new MessageEvent('message',{data:{type:'entry-preview',requestId,
    preview:{id:conversationId,entryId:'pilot',kind:'bot',status:'success',projectCard}}}));
  reply('obsolete');
  expect(icon.src).toBe(projectAvatarDataUrl(undefined,'bot'));
  reply(root.dataset.previewRequest);
  expect(icon.src).toBe(projectAvatarDataUrl(projectCard,'bot'));
  expect(root.querySelectorAll('.entry-title-icon')).toHaveLength(1);
  expect(icon.src).not.toContain('example.invalid');
});

it('scopes identical board previews to their owner and keeps embedded run links inert', async () => {
  const view = setup();
  const item: OutputItem = {id:'entry-card:tasks',metadata:{kind:'entry-card'},contentType:'application/json',
    content:{cardId:'tasks',entryId:'tasks',title:'Tasks',preview:true}};
  const first = {...turn(),items:[item]};
  view.update(first);
  await Promise.resolve();
  const getCard = () => view.root.querySelector<HTMLElement>('.resource-card')!;
  const original = getCard();
  expect(original.dataset.previewRequest).toBeTruthy();
  view.update({...first,status:'running'});
  expect(getCard()).toBe(original);
  view.update(first);
  expect(getCard()).toBe(original);
  view.update({...first,id:'second'});
  await Promise.resolve();
  expect(original.isConnected).toBe(false);
  expect(getCard().dataset.previewRequest).not.toBe(original.dataset.previewRequest);
  const root = document.createElement('div'), resource = vi.fn();
  document.body.append(root);
  const output = new ConversationOutput(root,{entryLinks:false,copy(){},plan(){},file(){},image(){},resource});
  outputs.push(output);
  output.update(first,'project','summary','session',[]);
  await Promise.resolve();
  expect(root.querySelector<HTMLButtonElement>('.resource-target')?.disabled).toBe(true);
  expect(root.querySelector('.resource-inline')).toBeNull();
  expect(resource).not.toHaveBeenCalled();
});

it('keeps Kanban metadata and refresh in one row and ignores obsolete replies', () => {
  const make = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation((tag, options) => {
    const element = make(tag, options);
    if (tag === 'iframe' && !('sandbox' in element)) Object.defineProperty(element, 'sandbox', { value: { add: vi.fn() } });
    return element;
  });
  const view = setup();
  view.update({ ...turn(), items: [{ ...tool, content: { tool: 'workflow-ui_present_card', status: 'success', input: {
    action: 'upsert', cardId: 'roadmap', kind: 'kanban', title: 'Roadmap', target: { source: 'current', entryId: 'roadmap' },
  } } }] });
  const root = view.root.querySelector<HTMLElement>('.resource-card')!;
  const toggle = root.querySelector<HTMLButtonElement>('[data-action="inline"]')!;
  const refresh = root.querySelector<HTMLButtonElement>('.resource-card-row > [data-action="refresh"]')!;
  const source = root.querySelector<HTMLElement>('.resource-target .resource-source')!;
  const receive = (requestId: string, extra: object) => window.dispatchEvent(new MessageEvent('message', {
    data: { requestId, type: 'resource-preview', action: 'inline', url: '/resource/test', ...extra },
  }));
  expect(refresh.hidden).toBe(true);
  toggle.click();
  const first = root.dataset.requestId!;
  expect(refresh.disabled).toBe(true);
  receive(first, { project: { name: 'Roadmap' } });
  expect(source.textContent).toBe('Local');
  expect(root.querySelector('iframe')?.title).toBe('Roadmap');
  expect(refresh.hidden).toBe(false);
  refresh.click();
  const second = root.dataset.requestId!;
  expect(second).not.toBe(first);
  receive(first, { type: 'error', message: 'stale' });
  expect(refresh.disabled).toBe(true);
  receive(second, { type: 'error', message: 'retry' });
  expect(refresh.disabled).toBe(false);
  expect(root.querySelector('[role="alert"]')?.textContent).toBe('retry');
  refresh.click();
  receive(root.dataset.requestId!, { project: { name: 'Experiments' }, card: { target: { source: 'server' } } });
  expect(source.textContent).toBe('Server / Experiments');
  expect(root.querySelector('iframe')?.src).toContain('resourcePresentation=card');
  toggle.click();
  expect(refresh.hidden).toBe(true);
  expect(root.querySelector('iframe')).toBeNull();
});

it('uses explicit defaults for ordinary projects and defaults Core Agent output to folding', () => {
  const project = { conversation: {} } as Project;
  expect(collapseIntermediateDefault(project, [])).toBe(false);
  expect(collapseIntermediateDefault(project, [turn()])).toBe(true);
  project.conversation!.collapseIntermediate = false; expect(collapseIntermediateDefault(project, [turn()])).toBe(false);
  project.conversation!.collapseIntermediate = true; expect(collapseIntermediateDefault(project, [])).toBe(true);
});

it('uses code defaults instead of saved UI preferences, replays folded history, and clears expansion when switching conversations', async () => {
  vi.useFakeTimers();
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  const resizes: (() => void)[] = [];
  vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { resizes.push(callback); } observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  const matches = Element.prototype.matches;
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector) { return selector === ':popover-open' ? false : matches.call(this, selector); });
  host.getState.mockReturnValue({ collapseIntermediate: { 'file:///project': false, 'file:///other': true } });
  document.body.innerHTML = '<div id="app"></div>'; await import('../web/ui/main');
  const transcript = document.querySelector<HTMLElement>('#transcript')!;
  let height = 1000, top = 0;
  Object.defineProperties(transcript, { scrollHeight: { get: () => height }, clientHeight: { get: () => 400 },
    scrollTop: { get: () => top, set: value => { top = Math.max(0, Math.min(value, height - 400)); } } });
  const project: Project = {entryId:"main",aggregateName:"Test aggregate",defaultEntry:"main",entryRoot:'/project',entries:[{entryId:"main",name:"Main",type:'bot',root:".",entry:"index.ts"}], id: 'project', uri: 'file:///project', folderPath: '/project', name: 'Agent', projectType: 'bot', fields: [], entrypoints: [] };
  const emit = (id = 'one', message = turn()) => {
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', project, activeId: id, running: false,
      sessions: [{ id, title: 'Conversation', messages: [message], createdAt: 1, updatedAt: 1 }] } }));
    for (let i = 0; i < 2; i++) for (const frame of frames.splice(0)) frame(0);
  };
  emit(); expect(document.querySelector('#collapse-intermediate')).toBeNull();
  expect(host.setState.mock.lastCall?.[0]).not.toHaveProperty('collapseIntermediate');
  const toggle = document.querySelector<HTMLButtonElement>('.message-header .conversation-process-toggle')!;
  expect(toggle.previousElementSibling?.textContent).toContain('MiniMax-M3.1-Flash · Turn total: 1,677,738 tokens');
  expect(toggle.parentElement?.className).toBe('message-heading');
  const process = document.querySelector<HTMLDetailsElement>('.conversation-process')!; process.open = true;
  emit(); expect(document.querySelector('.conversation-process')).toBe(process); expect(process.open).toBe(true);
  expect(top).toBe(600); process.open = false; toggle.click();
  height = 1600; for (const resize of resizes) resize();
  for (let i = 0; i < 2; i++) for (const frame of frames.splice(0)) frame(0);
  expect(top).toBe(600);
  project.conversation = { collapseIntermediate: false }; emit();
  expect(document.querySelector('.conversation-process')).toBeNull(); expect(toggle.hidden).toBe(true);
  emit('two'); expect(document.querySelector('.conversation-process')).toBeNull();
  project.conversation.collapseIntermediate = true; emit('two');
  expect(document.querySelector<HTMLDetailsElement>('.conversation-process')!.open).toBe(false);
  document.querySelector<HTMLDetailsElement>('.conversation-process')!.open = true;
  emit('three'); expect(document.querySelector<HTMLDetailsElement>('.conversation-process')!.open).toBe(false);
  emit('three', { ...turn(), status: 'failed', error: 'Request timed out after retrying' });
  const failed = document.querySelector<HTMLDetailsElement>('.conversation-process')!;
  expect(failed.open).toBe(false); expect(failed.parentElement!.children).toHaveLength(1);
  const error = document.querySelector<HTMLElement>('.message-error')!;
  expect(error.hidden).toBe(false);
  expect(error.querySelector('.request-error-summary')?.textContent).toBe('Model request timed out');
  expect(error.querySelector('.request-error-hint')?.textContent).toContain('network');
  expect(error.querySelector('details pre')?.textContent).toBe('Request timed out after retrying');
  document.querySelector<HTMLButtonElement>('.conversation-process-toggle')!.click(); expect(failed.open).toBe(true);
  emit('three', { ...turn(), status: 'running' });
  expect(document.querySelector('.conversation-process')).toBeNull(); expect(error.hidden).toBe(true);
  expect(document.querySelector<HTMLButtonElement>('.conversation-process-toggle')!.hidden).toBe(true);
  project.uri = 'file:///other'; project.conversation.collapseIntermediate = false; emit('four');
  expect(document.querySelector('.conversation-process')).toBeNull();
  expect(document.querySelector<HTMLButtonElement>('.conversation-process-toggle')!.hidden).toBe(true);
  project.conversation = undefined; emit('four');
  expect(document.querySelector<HTMLDetailsElement>('.conversation-process')!.open).toBe(false);
  const ordinary = { ...turn(), items: [text('progress', 'Checking'), text('final', 'Final')].map(item => ({ ...item, metadata: undefined })) };
  emit('five', ordinary); expect(document.querySelector('.conversation-process')).toBeNull();
  project.conversation = { collapseIntermediate: true }; emit('five', ordinary);
  expect(document.querySelector<HTMLDetailsElement>('.conversation-process')!.open).toBe(false);
  expect(document.querySelector('#collapse-intermediate')).toBeNull();
});

it.each(['success', 'failed'])('reveals matching intermediate prose when searching a folded %s turn', async status => {
  const view = setup(); view.update({ ...turn(), status, error: status === 'failed' ? 'Run failed' : undefined });
  const scroll = vi.fn(); Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll });
  const navigate = vi.fn(); const search = new ContentSearch(view.root, navigate); search.open();
  const input = document.querySelector<HTMLInputElement>('.content-search input')!;
  input.value = 'Checking files'; input.dispatchEvent(new Event('input'));
  expect(view.process().open).toBe(true); expect(navigate).toHaveBeenCalledOnce(); expect(scroll).toHaveBeenCalledOnce();
  expect(view.process().querySelector('mark')!.textContent).toBe('Checking files');
  await vi.waitFor(() => expect(view.output.processToggle.getAttribute('aria-expanded')).toBe('true'));
  search.close(); expect(view.process().querySelector('mark')).toBeNull();
});
