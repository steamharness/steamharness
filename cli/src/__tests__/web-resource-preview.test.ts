import { testDataDirectory } from './test-data-directory';
import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { initI18n } from '@steamharness/i18n';
import { ResourcePreviews } from '../web/resource-preview';
import { DEVELOPER_ASSISTANT_PROJECT_ID } from '../web/assistant-project';
import { startEntryWebServer as startWebServer } from './web-test-storage';
import { cacheVerifiedConfigurationTemplate,createLocalProjectConfigurationStore } from 'steamharness';
import { createConfigurationState,createPublicationDraft,freezeConfigurationTemplate } from '@steamharness/project-configuration';
import { readProjectInfo } from '@steamharness/project-info';
import type { ResourceCard } from '../web/resource-cards';
import type { Project, Runtime } from '../web/workflow-types';

const folders: string[] = [], openedPreviews: ResourcePreviews[] = [];
beforeEach(() => initI18n({ preference: 'en' }));
afterEach(async () => { for(const previews of openedPreviews.splice(0))previews.close(); vi.restoreAllMocks(); for (const directory of folders.splice(0)) { await rm(directory, { recursive: true, force: true }); } });

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'workflow-resource-'))); folders.push(root);
  const storageDir = path.join(testDataDirectory(root));
  const owner: Project = {entryId:"main",aggregateName:"Test aggregate",defaultEntry:"main",entryRoot:root,entries:[{entryId:"main",name:"Main",type:'bot',root:".",entry:"index.ts"}], id: 'ed18b4ed-5d84-4143-babe-407142cb33e9', uri: '', name: 'Owner', folderPath: root, projectType: 'bot', fields: [], entrypoints: [] };
  await writeProjectFixture(path.join(root, 'package.json'), JSON.stringify({ id:owner.id,name:'Owner',version: "0.1.0", entries:owner.entries,defaultEntry:'main' }));
  const board = { ...owner, id: '26649e36-f751-43bc-9eb1-a4a041623f3c', name: 'Board', folderPath: path.join(root, 'board'), projectType: 'kanban' as const,
    entryRoot:path.join(root,'board'),entries:[{entryId:'main',name:'Main',type:'kanban' as const,root:'.',entry:'dist/steamharness/build/main/index.html',configuration:'configuration.json'}],kanban: { artifactDir: 'dist/steamharness/build/main', entry: 'index.html' }, fields: [{ name: 'title', type: 'string', defaultValue: 'Default' }] };
  await mkdir(path.join(board.folderPath, 'dist/steamharness/build/main'), { recursive: true });
  await writeProjectFixture(path.join(board.folderPath, 'package.json'), JSON.stringify({id:board.id,name:'Board',version: "0.1.0", entries:board.entries,defaultEntry:'main'}));
  await writeFile(path.join(board.folderPath, 'dist/steamharness/build/main/index.html'), '<html><head></head><body>Map preview</body></html>');
  await writeFile(path.join(root,'index.ts'),'export {};');
  await writeFile(path.join(board.folderPath,'configuration.json'),JSON.stringify({version:1,fields:board.fields}));
  const runtime = { inspect: vi.fn(async () => ({ projects: [board], errors: [] })),
    kanbanBridge: vi.fn(async () => ({ key: 'map' })) } as unknown as Runtime;
  let connection: { serverUrl: string; accessToken: string } | undefined = { serverUrl: 'https://steamharness.test', accessToken: 'test-only-token' };
  const previews = new ResourcePreviews(owner, runtime, storageDir, () => connection, () => [board.folderPath]);
  openedPreviews.push(previews);
  const card = (kind: ResourceCard['kind'], target: Record<string, string>, extra: Partial<ResourceCard> = {}): ResourceCard => ({ id: 'card', kind, title: 'Resource', target:{entryId:'main',...target}, ...extra });
  return { root, owner, board, runtime, storageDir, previews, card, logout: () => { connection = undefined; previews.clear(); } };
}

function largePng(): Buffer {
  const chunk = (type: string, content: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), content]), size = Buffer.alloc(4), checksum = Buffer.alloc(4);
    size.writeUInt32BE(content.length); checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, checksum]);
  };
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', Buffer.from('00000001000000010806000000', 'hex')),
    chunk('tEXt', Buffer.from(`Comment\0${'x'.repeat(3 * 1024 * 1024)}`)),
    chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 255]))), chunk('IEND', Buffer.alloc(0))]);
}

describe('resource previews', () => {
  it('reads declared local Workflow operations from Kanban previews and cancels closed previews', async () => {
    const { owner, board, runtime, previews, card } = await fixture();
    board.id = owner.id; owner.folderPath = board.folderPath; owner.entryId = 'agent';
    const workflow = { ...owner, entryId: 'workflow', projectType: 'workflow', entrypoints: [{ id: 'read', readOnly: true }, { id: 'write' }] } as Project;
    vi.mocked(runtime.inspect).mockImplementation(async (_paths, entryId) => ({ projects: entryId === 'workflow' ? [workflow] : [board], errors: [] }));
    runtime.run = vi.fn(async () => ({ status: 'success', result: { data: { errCode: 0, output: { errCode: 0, format: 'markdown', content: '# Workflow result' } } } }));
    const preview = await previews.open(card('kanban', { source: 'local', projectId: owner.id, entryId: 'main' }));
    const call = { requestId: 'read', operation: 'entries.workflow', input: { entryId: 'workflow', action: 'call', entrypointId: 'read', params: {}, requestId: 'read' } };
    expect(await previews.bridge(preview.id, call)).toMatchObject({ content: '# Workflow result' });
    await expect(previews.bridge(preview.id, { ...call, input: { ...call.input, entrypointId: 'write' } })).rejects.toThrow('read-only');
    await expect(previews.bridge(preview.id, { ...call, input: { ...call.input, action: 'start' } })).rejects.toThrow('read-only');
    await expect(previews.bridge(preview.id, { ...call, input: { action:'mount',entryId:'workflow',viewId:crypto.randomUUID(),mode:'workspace' } })).rejects.toThrow('read-only');
    for (const input of [{action:'mount',viewId:crypto.randomUUID()}, {action:'instances'}, {action:'call',method:'list',params:{},requestId:'read'}]) {
      await expect(previews.bridge(preview.id,{...call,operation:'entries.kanban',input:{entryId:'board',...input}})).rejects.toThrow('read-only');
    }
    const signal = vi.mocked(runtime.run).mock.calls.at(-1)![0].abortSignal!;
    previews.close(); expect(signal.aborted).toBe(true);
  });

  it('diagnoses the card instance and its reads, with read-only calls isolated by target and preview lifetime', async () => {
    const { previews, card, board, runtime } = await fixture();
    const preview = await previews.open(card('kanban', { source: 'local', projectId: board.id }));
    const target = { projectDir: board.folderPath, projectId: board.id, entryId: board.entryId };
    const state = { clientId: 'card-client', instanceId: 'card-page', nonce: preview.data.kanban!.nonce,
      configurationId: preview.data.kanban!.configuration.id, ready: true, presentation: { mode: 'card' }, methods: [
        { name: 'map.getInfo', description: 'Image state', inputSchema: { type: 'object' }, readOnly: true },
        { name: 'map.pan', description: 'Pan map', inputSchema: { type: 'object' } },
      ] };
    expect(previews.methodState(preview.id, state)).toEqual([]);
    expect((await previews.diagnostics(target)).instances[0]).toMatchObject({ instanceId: 'card-page', presentation: { mode: 'card' } });
    expect((await previews.diagnostics({ ...target, projectId: 'another' })).available).toBe(false);
    expect((await previews.diagnostics({ ...target, entryId: 'other' })).available).toBe(false);
    expect((await previews.diagnostics({ ...target, projectDir: board.folderPath + '-other' })).available).toBe(false);
    const call = { instanceId: 'card-page', configurationId: state.configurationId, method: 'map.getInfo', args: {} };
    await expect(previews.diagnostics({ ...target, call: { ...call, method: 'map.pan' } })).rejects.toThrow('readOnly');
    await expect(previews.diagnostics({ ...target, call: { ...call, configurationId: 'stale' } })).rejects.toThrow('changed');
    const checking = previews.diagnostics({ ...target, call });
    const invoke = previews.methodState(preview.id, state)[0]!;
    expect(invoke).toMatchObject({ type: 'kanban-method-invoke', method: 'map.getInfo' });
    expect(() => previews.methodReply(preview.id, { ...state, clientId: 'other-client', requestId: invoke.requestId, ok: true, value: {} })).toThrow('changed');
    previews.methodReply(preview.id, { ...state, requestId: invoke.requestId, ok: true, value: { imageReady: false } });
    expect((await checking).result).toEqual({ imageReady: false });
    vi.mocked(runtime.kanbanBridge!).mockRejectedValueOnce(new Error('private backend token', { cause: new DOMException('private details', 'TimeoutError') }));
    await expect(previews.bridge(preview.id, { requestId: 'file-read', operation: 'files.readFile', input: { fileId: 'wf_ab12' } })).rejects.toThrow();
    const diagnostics = await previews.diagnostics(target);
    expect(diagnostics.previews[0]).toMatchObject({ source: 'resource-card', previewId: preview.id });
    expect(diagnostics.requests[0]).toMatchObject({ configurationId: state.configurationId, fileId: 'wf_ab12', error: { category: 'timeout' },
      attempts: [{ source: 'configuration-cache' }, { source: 'configuration-attachment' }] });
    expect(JSON.stringify(diagnostics)).not.toContain('private');
    const pending = expect(previews.diagnostics({ ...target, call })).rejects.toThrow('changed or closed');
    previews.methodClose(preview.id, state); await pending;
    expect((await previews.diagnostics(target)).instances).toEqual([]);
    previews.clear();
    expect((await previews.diagnostics(target)).available).toBe(false);
    expect(() => previews.methodState(preview.id, state)).toThrow('access changed');
  });

  it('previews imported projects even when they are not execution relations', async () => {
    const { owner, board, runtime, storageDir, card } = await fixture();
    const previews = new ResourcePreviews(owner, runtime, storageDir, () => undefined, () => [board.folderPath]);
    expect((await previews.open(card('project', { source: 'local', projectId: board.id }, { preview: false }))).data.project?.id).toBe(board.id);
  });

  it.each(['kanban', 'project'] as const)('resolves current assistant %s cards to its workspace project', async kind => {
    const { owner, board, runtime, storageDir, card } = await fixture();
    owner.assistant = { workdir: board.folderPath, roots: [{ uri: 'file:///map', folderPath: board.folderPath, name: 'Map' }] };
    const previews = new ResourcePreviews(owner, runtime, storageDir, () => undefined, () => []);
    openedPreviews.push(previews);
    const result = await previews.open(card(kind, { source: 'local', projectId: owner.id }));
    expect(result.data).toMatchObject({ format: 'kanban', project: {entryId:"main",aggregateName:"Test aggregate",defaultEntry:"main", id: board.id, folderPath: board.folderPath, projectType: 'kanban' } });
    expect(runtime.inspect).toHaveBeenCalledWith([board.folderPath], 'main');
    expect(String((await previews.asset(new URL(result.data.kanban!.url, 'http://localhost')))?.content)).toContain('Map preview');
  });

  it('resolves explicit assistant workspace cards without requiring an imported project', async () => {
    const { owner, board, runtime, storageDir, card } = await fixture();
    owner.assistant = { workdir: board.folderPath, roots: [{ uri: 'file:///map', folderPath: board.folderPath, name: 'Map' }] };
    const previews = new ResourcePreviews(owner, runtime, storageDir, () => undefined, () => []);
    openedPreviews.push(previews);
    expect((await previews.open(card('project', { source: 'local', projectId: board.id }, { preview: false }))).data.project?.id).toBe(board.id);
  });

  it('does not substitute another imported project when the assistant workspace has no project', async () => {
    const { owner, board, runtime, storageDir, card } = await fixture();
    const workdir = path.join(owner.folderPath, 'folder');
    await mkdir(workdir);
    owner.assistant = { workdir, roots: [{ uri: 'file:///folder', folderPath: workdir, name: 'Folder' }] };
    vi.mocked(runtime.inspect).mockResolvedValue({ projects: [], errors: ['No project found.'] });
    const previews = new ResourcePreviews(owner, runtime, storageDir, () => undefined, () => [board.folderPath]);
    openedPreviews.push(previews);
    await expect(previews.open(card('kanban', { source: 'local', projectId: owner.id }))).rejects.toThrow('The resource project is unavailable.');
    expect(runtime.inspect).toHaveBeenCalledWith([workdir], 'main');
    expect(runtime.inspect).toHaveBeenCalledTimes(1);
  });

  it('does not guess a local directory from a card project UUID', async () => {
    const { previews, card, runtime } = await fixture();
    await expect(previews.open(card('project', { source: 'local', projectId: 'unknown' }))).rejects.toThrow();
    expect(runtime.inspect).not.toHaveBeenCalled();
  });

  it('revalidates inspected child identities and never follows a replacement link or an arbitrary card path', async () => {
    const { root, owner, board, runtime, storageDir, card } = await fixture();
    const workdir = path.join(root, 'allowed');
    await mkdir(workdir);
    const link = path.join(workdir, 'swapped');
    await symlink(board.folderPath, link, process.platform === 'win32' ? 'junction' : 'dir');
    owner.id = DEVELOPER_ASSISTANT_PROJECT_ID;
    owner.assistant = { workdir, roots: [{ uri: 'file:///allowed', folderPath: workdir, name: 'Allowed' }] };
    const previews = new ResourcePreviews(owner, runtime, storageDir, () => undefined);
    openedPreviews.push(previews);
    const target = card('kanban', { source: 'local', projectId: board.id, projectDir: board.folderPath });
    for (const hint of [undefined, link, board.folderPath]) await expect(previews.resolve(target, hint)).rejects.toThrow('unavailable');
    owner.assistant.roots[0]!.folderPath = root;
    await expect(previews.resolve(card('file', { source: 'local', projectId: board.id, filePath: 'index.ts' }), board.folderPath)).rejects.toThrow('unavailable');
    await expect(previews.resolve(card('project', { source: 'local', projectId: board.id, entryId: 'other' }), board.folderPath)).rejects.toThrow('unavailable');
    await expect(previews.resolve(card('project', { source: 'local', projectId: 'wrong' }), board.folderPath)).rejects.toThrow('unavailable');
    owner.id = 'ordinary-bot';
    await expect(previews.resolve(target, board.folderPath)).rejects.toThrow('unavailable');
    expect(runtime.inspect).not.toHaveBeenCalled();
  });

  it('isolates named and temporary map configurations without persisting or selecting them', async () => {
    const { previews, board, storageDir, card } = await fixture();
    await writeFile(path.join(board.folderPath,'configuration.json'),JSON.stringify({version:1,fields:[{name:'title',type:'string',defaultValue:'Default'}]}));
    const store=await createLocalProjectConfigurationStore(board.folderPath);
    let state=await store.read(); const active=state.activeConfigurationId;
    state=await store.dispatch({action:'save',revision:state.revision,id:active,values:{title:'Active'}}) as typeof state;
    state=await store.dispatch({action:'create',revision:state.revision,name:'Other'}) as typeof state;
    const other=state.activeConfigurationId;
    state=await store.dispatch({action:'save',revision:state.revision,id:other,values:{title:'Other'}}) as typeof state;
    state=await store.dispatch({action:'select',revision:state.revision,id:active}) as typeof state;
    const saved=await store.read();
    const first = await previews.open(card('kanban', { source: 'local', projectId: board.id, configurationId: other }, { preview: true, kanban: { mode: 'preview', values: { title: 'Temporary' } } }));
    const second = await previews.open(card('project', { source: 'local', projectId: board.id }, { preview: true }));
    expect(first.data.kanban?.configuration).toMatchObject({ id: other, params: { title: 'Temporary' } });
    expect(second.data.kanban?.configuration).toMatchObject({ id: active, params: { title: 'Active' } });
    expect(await store.read()).toEqual(saved);
    expect(String((await previews.asset(new URL(first.data.kanban!.url, 'http://localhost')))?.content)).toContain('Temporary');
    await expect(previews.open(card('kanban', { source: 'local', projectId: board.id, configurationId: 'deleted' }))).rejects.toThrow();
  });

  it('enforces published locks on temporary card values without persisting permitted previews',async()=>{
    const {root,board,previews,card}=await fixture();
    vi.spyOn(os,'homedir').mockReturnValue(path.join(root,'host'));
    const author=createConfigurationState([{name:'settings',type:'json',defaultValue:{locked:0,open:false},sharing:{includeValue:true},paths:{'/locked':{editable:false}}}],()=> 'official');
    const template=freezeConfigurationTemplate(createPublicationDraft(author),{entryId:"main",projectId:board.id,projectVersion:'1.0.0',sourceHash:'a'.repeat(64)});
    await cacheVerifiedConfigurationTemplate(template);
    await mkdir(path.join(board.folderPath,'configuration-templates/main'),{recursive:true});await writeFile(path.join(board.folderPath,'configuration-templates/main/configuration.template.json'),JSON.stringify(template));
    const store=await createLocalProjectConfigurationStore(board.folderPath),saved=await store.read();
    const preview=(settings:Record<string,number|boolean>)=>previews.open(card('kanban',{source:'local',projectId:board.id},{kanban:{mode:'preview',values:{settings}}}));
    await expect(preview({locked:1,open:true})).rejects.toMatchObject({code:'CONFIGURATION_FORBIDDEN'});
    await expect(preview({open:true})).rejects.toMatchObject({code:'CONFIGURATION_FORBIDDEN'});
    const opened=await preview({locked:0,open:true});
    expect(opened.data.kanban!.configuration.params).toEqual({settings:{locked:0,open:true}});
    expect(await store.read()).toEqual(saved);expect((await store.snapshot()).values.settings).toEqual({locked:0,open:false});
  });

  it.each(['notes.txt', 'notes.md'])('preserves %s content beyond 2 MiB', async filename => {
    const { previews, card, board } = await fixture();
    const content = `# Map annotations\n${'Coordinate: 100, 200\n'.repeat(150_000)}Last annotation`;
    await writeFile(path.join(board.folderPath, filename), content);
    const result = await previews.open(card('file', { source: 'local', projectId: board.id, filePath: filename }));
    expect(result.data.format).toBe(filename.endsWith('.md') ? 'markdown' : 'text');
    expect(result.data.content).toBe(content);
  });

  it('resolves referenced Markdown images relative to the file and keeps access scoped to the preview', async () => {
    const { previews, card, owner, board, logout } = await fixture();
    const docs = path.join(board.folderPath, 'docs');
    await mkdir(docs);
    const image = path.join(board.folderPath, '图 A&B.png');
    await writeFile(image, 'preview');
    await writeFile(path.join(docs, 'notes.md'), [
      '![plot][figure]', '', '[figure]: ../图%20A&amp;B.png?v=1', '',
      '![outside](../../private.png)', '![http](https://example.org/logo.png)', '![absolute](/api/private.png)',
      '![text](notes.md)', '`![inline](hidden.png)`', '', '```', '![code](hidden.png)', '```',
    ].join('\n'));
    const result = await previews.open(card('file', { source: 'local', projectId: board.id, filePath: 'docs/notes.md' }));
    expect(result.data.markdownImages).toHaveLength(1);
    const link = result.data.markdownImages![0];
    expect(link.href).toBe('../图%20A&B.png?v=1');
    const url = new URL(link.url, 'http://localhost');
    expect(url.pathname).toMatch(new RegExp(`^/resource-assets/${result.id}/`));
    expect((await previews.asset(url))?.content).toEqual(Buffer.from('preview'));
    expect(await previews.asset(new URL('hidden.png', url))).toBeUndefined();
    const other = path.join(owner.folderPath, 'outside.png');
    await writeFile(other, 'private');
    await rm(image); await symlink(other, image);
    expect(await previews.asset(url)).toBeUndefined();
    await rm(image); await writeFile(image, 'updated');
    expect((await previews.asset(url))?.content).toEqual(Buffer.from('updated'));
    logout();
    expect(await previews.asset(url)).toBeUndefined();
  });

  it('serves a large assistant workspace image as original bytes through a scoped asset URL', async () => {
    const { previews, card, owner, board } = await fixture();
    owner.assistant = { workdir: board.folderPath, roots: [{ uri: 'file:///map', folderPath: board.folderPath, name: 'Map' }] };
    const bytes = largePng(), filename = '厂区 · 圈选边界.PNG';
    await writeFile(path.join(board.folderPath, filename), bytes);
    const result = await previews.open(card('file', { source: 'local', projectId: owner.id, filePath: filename }));
    expect(result.data).toMatchObject({ format: 'image', content: `/resource-assets/${result.id}/image` });
    const url = new URL(String(result.data.content), 'http://localhost');
    const asset = await previews.asset(url);
    expect(asset?.content).toBeInstanceOf(Buffer);
    expect((asset!.content as Buffer).equals(bytes)).toBe(true);
    expect(asset?.headers).toMatchObject({ 'Content-Type': 'image/png', 'Content-Length': String(bytes.length), 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff' });
    for (const suffix of ['other.png', 'image/private.txt', '%2e%2e%2fprivate.txt']) {
      expect(await previews.asset(new URL(`/resource-assets/${result.id}/${suffix}`, url))).toBeUndefined();
    }
  });

  it('rechecks image paths and revokes their asset URLs after resource access changes', async () => {
    const { previews, card, owner, board, logout } = await fixture();
    const filename = path.join(board.folderPath, 'map.svg');
    await writeFile(filename, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const result = await previews.open(card('file', { source: 'local', projectId: board.id, filePath: 'map.svg' }));
    const url = new URL(String(result.data.content), 'http://localhost');
    expect((await previews.asset(url))?.headers['Content-Type']).toBe('image/svg+xml');
    await writeFile(path.join(owner.folderPath, 'private.svg'), 'Private');
    await rm(filename); await symlink(path.join(owner.folderPath, 'private.svg'), filename);
    expect(await previews.asset(url)).toBeUndefined();
    await rm(filename); await writeFile(filename, '<svg/>');
    expect((await previews.asset(url))?.content).toEqual(Buffer.from('<svg/>'));
    logout();
    expect(await previews.asset(url)).toBeUndefined();
    expect(() => previews.get(result.id)).toThrow('Resource access changed');
  });

  it('does not report a file size error for directory targets', async () => {
    const { previews, card, board } = await fixture();
    await expect(previews.open(card('file', { source: 'local', projectId: board.id, filePath: 'dist' }))).rejects.toThrow('The preview target is not a file.');
  });

  it('rejects file symlinks escaping an authorized project', async () => {
    const { previews, card, owner, board } = await fixture();
    await writeFile(path.join(owner.folderPath, 'private.txt'), 'Private');
    await symlink(path.join(owner.folderPath, 'private.txt'), path.join(board.folderPath, 'outside.txt'));
    await expect(previews.open(card('file', { source: 'local', projectId: board.id, filePath: 'outside.txt' }))).rejects.toThrow('File is outside');
  });

  it('loads large file card images over HTTP without placing binary data in resource messages', async () => {
    const { owner, board, runtime, storageDir } = await fixture();
    owner.assistant = { workdir: board.folderPath, roots: [{ uri: 'file:///map', folderPath: board.folderPath, name: 'Map' }] };
    vi.mocked(runtime.inspect).mockResolvedValue({ projects: [owner], errors: [] }); runtime.dispose = vi.fn();
    const bytes = largePng(); await writeFile(path.join(board.folderPath, 'map.png'), bytes);
    const app = await startWebServer({ projectDir: owner.folderPath, dataDir: storageDir, runtime, host: { surface: 'editor' } });
    const request = (message: object) => fetch(new URL('/api/message', app.url), { method: 'POST',
      headers: { Authorization: `Bearer ${new URL(app.url).hash.slice('#session='.length)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(message) });
    try {
      app.controller!.current.messages.push({ id: 'answer', role: 'assistant', content: '', items: [{ metadata: { kind: 'agent-part', partType: 'tool' },
        content: { tool: 'workflow-ui_present_card', status: 'success', output: { action: 'upsert', cardId: 'image', kind: 'file',
          target: { source: 'current', filePath: 'map.png' } } } }] });
      const opened = (await (await request({ type: 'resource', messageId: 'answer', cardId: 'image' })).json()).messages[0];
      const preview = (await (await request({ type: 'resource-data', id: opened.id })).json()).messages[0].data;
      expect(preview).toMatchObject({ format: 'image', content: `/resource-assets/${opened.id}/image` });
      const url = new URL(preview.content, app.url), response = await fetch(url);
      expect(response.ok).toBe(true); expect(response.headers.get('content-type')).toBe('image/png');
      expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
      const head = await fetch(url, { method: 'HEAD', headers: { Origin: 'null' } });
      expect(head.ok).toBe(true); expect(head.headers.get('content-length')).toBe(String(bytes.length));
      expect((await head.arrayBuffer()).byteLength).toBe(0);
      app.setHostResourceProjects([]);
      expect((await fetch(url)).status).toBe(404);
    } finally { await app.close(); }
  });

  it('allows file preview reads and invalidates open previews on logout', async () => {
    const { previews, card, board, runtime, logout } = await fixture();
    const result = await previews.open(card('project', { source: 'local', projectId: board.id }, { preview: true }));
    await previews.bridge(result.id, { requestId: 'read', operation: 'files.readFile', input: { fileId: 'wf_ab12' } });
    expect(runtime.kanbanBridge).toHaveBeenCalledWith(expect.objectContaining({ id: board.id }), expect.objectContaining({ operation: 'files.readFile' }));
    logout(); expect(() => previews.get(result.id)).toThrow(); expect(await previews.asset(new URL(result.data.kanban!.url, 'http://localhost'))).toBeUndefined();
  });

  it('discards a pending preview read after resource access changes', async () => {
    const { previews, card, board, runtime } = await fixture();
    const result = await previews.open(card('kanban', { source: 'local', projectId: board.id }));
    let finish!: (value: unknown) => void;
    vi.mocked(runtime.kanbanBridge!).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const reading = previews.bridge(result.id, { requestId: 'read', operation: 'files.readFile', input: { fileId: 'wf_ab12' } });
    const rejected = expect(reading).rejects.toThrow('Resource access changed');
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    previews.clear(); finish({ private: 'previous account data' });
    await rejected;
  });

  it('resolves remote preview artwork from the target summary, not the parent Bot',async()=>{
    const {owner,card,previews}=await fixture();
    owner.projectCard={icon:'bot',iconBackgroundColor:'#234567'};
    owner.aggregateProjectCard=owner.projectCard;
    const projectCard={icon:'database',iconBackgroundColor:'#654321'};
    vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(JSON.stringify({errCode:0,data:{
      name:'Project',defaultEntry:'main',projectCard,entries:[{entryId:'main',name:'Board',type:'kanban'}]}})));
    const target=await previews.resolve(card('kanban',{source:'server',projectId:'board'}));
    expect(target?.projectCard).toBeUndefined();
    expect(target?.aggregateProjectCard).toEqual(projectCard);
  });

  it('discards a pending remote asset after resource access changes', async () => {
    const { previews, card } = await fixture();
    const prefix = 'https://steamharness.test/api/projects/board/kanban/previews/nonce/browser/local/';
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => new Response(JSON.stringify({ errCode: 0, data:
      new URL(String(url)).pathname.endsWith('/board')?{id:'board',name:'Board',defaultEntry:'main',entries:[{entryId:'main',name:'Board',type:'kanban',root:'.',entry:'index.html'}]}: String(url).includes('/configurations?') ? createConfigurationState([],()=> 'default') : {
        manifest: { params: [] }, configurations: [], preview: { url: `${prefix}index.html`, nonce: 'nonce' },
      } })));
    const result = await previews.open(card('kanban', { source: 'server', projectId: 'board' }));
    let finish!: (value: Response) => void;
    fetcher.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const reading = previews.asset(new URL(result.data.kanban!.url, 'http://localhost'));
    previews.clear(); finish(new Response('Previous account artifact'));
    expect(await reading).toBeUndefined();
  });

  it('keeps remote Kanban assets available after verifying the same account', async () => {
    const { owner, runtime, storageDir } = await fixture();
    vi.mocked(runtime.inspect).mockResolvedValue({ projects: [owner], errors: [] }); runtime.dispose = vi.fn();
    const connection = { serverUrl: 'https://steamharness.test', accessToken: 'test-only-token' }, originalFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      const address = String(url);
      if (!address.startsWith(connection.serverUrl)) { return originalFetch(url, init); }
      const data = address.endsWith('/api/auth/me') ? { profile: { userId: 'user', email: 'test@example.com', displayName: 'User' } }
        : new URL(address).pathname.endsWith('/board') ? {id:'board',name:'Board',defaultEntry:'main',entries:[{entryId:'main',name:'Board',type:'kanban',root:'.',entry:'index.html'}]}
        : address.includes('/configurations?') ? createConfigurationState([],()=> 'default')
        : address.includes('/kanban?') ? { manifest: { params: [] }, configurations: [],
          preview: { url: `${connection.serverUrl}/api/projects/board/kanban/previews/nonce/browser/local/index.html`, nonce: 'nonce' } }
        : undefined;
      return Promise.resolve(data ? new Response(JSON.stringify({ errCode: 0, data })) : new Response('Remote board artifact'));
    });
    const app = await startWebServer({ projectDir: owner.folderPath, dataDir: storageDir, runtime, host: { surface: 'editor', connection } });
    const request = (message: object) => originalFetch(new URL('/api/message', app.url), { method: 'POST',
      headers: { Authorization: `Bearer ${new URL(app.url).hash.slice('#session='.length)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(message) });
    try {
      app.controller!.current.messages.push({ id: 'answer', role: 'assistant', content: '', items: [{ metadata: { kind: 'agent-part', partType: 'tool' },
        content: { tool: 'workflow-ui_present_card', status: 'success', output: { action: 'upsert', cardId: 'board', kind: 'kanban', target: {entryId:'main', source: 'server', projectId: 'board' } } } }] });
      const opened = (await (await request({ type: 'resource', messageId: 'answer', cardId: 'board' })).json()).messages[0];
      const preview = (await (await request({ type: 'resource-data', id: opened.id })).json()).messages[0].data;
      const asset = () => originalFetch(new URL(preview.kanban.url, app.url));
      expect(await (await asset()).text()).toBe('Remote board artifact');
      expect((await request({ type: 'verify' })).ok).toBe(true);
      expect(await (await asset()).text()).toBe('Remote board artifact');
    } finally { await app.close(); }
  });

  it('opens and restores a current assistant map card with its named configuration', async () => {
    const { owner, board, runtime, storageDir } = await fixture();
    await writeFile(path.join(board.folderPath, 'configuration.json'), JSON.stringify({ version: 1, fields: [{ name: 'title', type: 'string' }] }));
    const store = await createLocalProjectConfigurationStore(board.folderPath);
    await store.read();
    let configuration = await store.read();
    const configurationId = configuration.activeConfigurationId;
    configuration = await store.dispatch({ action: 'save', revision: configuration.revision, id: configurationId, values: { title: 'Named map' } }) as typeof configuration;
    configuration = await store.dispatch({ action: 'create', revision: configuration.revision, name: 'Another map' }) as typeof configuration;
    const map: Project = { ...board };
    vi.mocked(runtime.inspect).mockImplementation(async directories => ({ projects: [directories[0] === owner.folderPath ? owner : map], errors: [] }));
    runtime.dispose = vi.fn();
    const originalFetch = globalThis.fetch, connection = { serverUrl: 'https://steamharness.test', accessToken: 'test-only-token' };
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      if (String(url).endsWith('/api/auth/me')) {
        return Promise.resolve(new Response(JSON.stringify({ errCode: 0, data: { profile: { userId: 'user', email: 'user@example.test', displayName: 'User' } } })));
      }
      return originalFetch(url, init);
    });
    const app = await startWebServer({ projectDir: owner.folderPath, dataDir: storageDir, runtime,
      host: { surface: 'assistant', assistantProjectDir: owner.folderPath, connection,
        assistant: { workdir: map.folderPath, roots: [{ uri: 'file:///map', folderPath: map.folderPath, name: 'Map' }] } } });
    const request = async (message: object) => {
      const response = await originalFetch(new URL('/api/message', app.url), { method: 'POST',
        headers: { Authorization: `Bearer ${new URL(app.url).hash.slice('#session='.length)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(message) });
      const body = await response.json();
      expect(body, JSON.stringify(body)).toHaveProperty('messages');
      expect(response.ok).toBe(true);
      return body.messages[0];
    };
    const presentation = { action: 'upsert', cardId: 'spawn-point', kind: 'kanban', title: 'Map · Spawn', pinned: true, preview: true,
      target: { entryId:'main',source: 'current', configurationId } };
    app.controller!.current.messages.push({ id: 'answer', role: 'assistant', content: '', items: [{ metadata: { kind: 'agent-part', partType: 'tool' },
      content: { tool: 'workflow-ui_present_card', input: presentation, status: 'success', output: { content: [{ type: 'text', text: JSON.stringify(presentation) }], details: {} } } }] });
    try {
      const opened = await request({ type: 'resource', messageId: 'answer', cardId: 'spawn-point', action: 'inline' });
      expect(opened.project).toMatchObject({ id: map.id, folderPath: map.folderPath });
      const reference = JSON.parse(new URL(opened.url, app.url).searchParams.get('resourceRef')!);
      for (const message of [{ type: 'resource-data', id: opened.id }, { type: 'resource-refresh', reference }]) {
        const preview = await request(message);
        expect(preview.data).toMatchObject({ format: 'kanban', project: { id: map.id },
          kanban: { configuration: { id: configurationId, params: { title: 'Named map' } } } });
        expect(await (await originalFetch(new URL(preview.data.kanban.url, app.url))).text()).toContain('Map preview');
      }
      expect(await store.read()).toEqual(configuration);
      expect(app.project.id).toBe(owner.id);
    } finally { await app.close(); }
  });

  it('refreshes an expired map card from its original conversation and rechecks imported projects', async () => {
    const { owner, board, runtime, storageDir } = await fixture();
    vi.mocked(runtime.inspect).mockImplementation(async directories => ({ projects: [directories[0] === owner.folderPath ? owner : board], errors: [] }));
    runtime.dispose = vi.fn();
    const app = await startWebServer({ projectDir: owner.folderPath, dataDir: storageDir, runtime,
      host: { surface: 'editor', resourceProjects: [board.folderPath] } });
    const request = (message: object) => fetch(new URL('/api/message', app.url), { method: 'POST',
      headers: { Authorization: `Bearer ${new URL(app.url).hash.slice('#session='.length)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(message) });
    const original = app.controller!.current;
    original.messages.push({ id: 'answer', role: 'assistant', content: '', items: [{ metadata: { kind: 'agent-part', partType: 'tool' },
      content: { tool: 'map_open_kanban', status: 'success', output: { details: { resourceCard: {
        action: 'upsert', cardId: 'map', kind: 'project', title: 'Map', target: {entryId:'main', source: 'local', projectId: board.id }, preview: true,
      } } } } }] });
    try {
      const opened = (await (await request({ type: 'resource', messageId: 'answer', cardId: 'map' })).json()).messages[0];
      const reference = JSON.parse(new URL(opened.url, app.url).searchParams.get('resourceRef')!);
      expect(reference).toEqual({ sessionId: original.id, messageId: 'answer', cardId: 'map' });
      const first = (await (await request({ type: 'resource-data', id: opened.id })).json()).messages[0].data;
      await app.controller!.create();
      expect(app.controller!.current.id).not.toBe(original.id);
      await writeFile(path.join(board.folderPath, 'dist/steamharness/build/main/index.html'), '<html><head></head><body>Updated map</body></html>');
      for (const type of ['resource-refresh', 'resource-data']) {
        app.setHostResourceProjects([board.folderPath]);
        expect((await request({ type, id: opened.id })).ok).toBe(false);
        const response = await request({ type, id: opened.id, reference });
        expect(response.ok).toBe(true);
        const fresh = (await response.json()).messages[0];
        expect(fresh.id).not.toBe(opened.id);
        expect(fresh.data.kanban.nonce).not.toBe(first.kanban.nonce);
        expect(await (await fetch(new URL(fresh.data.kanban.url, app.url))).text()).toContain('Updated map');
        expect((await fetch(new URL(first.kanban.url, app.url))).status).toBe(404);
      }
      app.setHostResourceProjects([]);
      expect(await (await request({ type: 'resource-refresh', id: opened.id, reference,
        target: { projectId: owner.id }, selection: { projectId: owner.id } })).json()).toMatchObject({ message: expect.stringContaining('Import or open') });
      app.setHostResourceProjects([board.folderPath]);
      expect((await request({ type: 'resource-refresh', id: opened.id, reference: { ...reference, cardId: 'forged' } })).ok).toBe(false);
      original.messages.length = 0;
      expect(await (await request({ type: 'resource-refresh', id: opened.id, reference })).json()).toMatchObject({ message: 'This resource no longer exists.' });
    } finally { await app.close(); }
  });

});

it('refreshes a board map card after its configuration changes through another surface',async()=>{
  const {previews,board,card}=await fixture();
  const store=await createLocalProjectConfigurationStore(board.folderPath);
  let state=await store.read();
  state=await store.dispatch({action:'field.save',revision:state.revision,field:{name:'label',type:'string'}}) as typeof state;
  const opened=await previews.open(card('kanban',{source:'local',projectId:board.id}));
  await store.dispatch({action:'save',revision:state.revision,id:state.activeConfigurationId,values:{label:'updated'}});
  await vi.waitFor(()=>expect(()=>previews.get(opened.id)).toThrow(),{timeout:2500});
  const refreshed=await previews.open(card('kanban',{source:'local',projectId:board.id}));
  expect(refreshed.data.kanban?.configuration.params.label).toBe('updated');
});
