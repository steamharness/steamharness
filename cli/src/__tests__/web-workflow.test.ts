import { offlineModel } from "./offline-model";
import { testDataDirectory } from './test-data-directory';
import { runtimeStorageService } from './runtime-storage-service';
import { temporaryRuntimePersistence } from "./web-test-storage";
import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile, symlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Controller } from '../web/workflow-controller';
import { migrateProjectHistory, projectStorageReferences, type RunRecord, type WorkspaceContract } from '../web/workflow-workspace';
import { executionSteps, layoutExecutionGraph, layoutProjectGraph } from '../web/workflow-graph';
import { t } from '../web/localization';
import { createWebRuntime } from '../web/runtime';
import { startEntryWebServer as startWebServer } from './web-test-storage';
import { startEntryWebServer as startDiskWebServer } from '../web/server';
import type { Project, Runtime, Report, InputRequest, ConversationSession, ParamState } from '../web/workflow-types';
import { resolveHarnessRoot, resolveHarnessVersion } from './harness-source';

const services: Awaited<ReturnType<typeof startWebServer>>[] = [], folders: string[] = [];
afterEach(async () => { for (const service of services.splice(0)) { await service.close(); } for (const directory of folders.splice(0)) { await rm(directory, { force: true, recursive: true }); } vi.unstubAllEnvs(); vi.restoreAllMocks(); });
const request: InputRequest = { requestId: 'approval', nodeName: 'approval', title: 'Review', params: [{ name: 'approved', type: 'boolean', required: true }] };
const project: Project = {entryId:"main",aggregateName:"Test aggregate",defaultEntry:"main",entryRoot:'/test',entries:[{entryId:"main",name:"Main",type:'workflow',root:".",entry:"index.ts"}],
  id: '14ab25f6-5a51-4b9b-9a09-df612356fd01', uri: 'file:///test', folderPath: '/test', name: 'Test workflow', projectType: 'workflow', fields: [], defaultEntrypoint: 'main',
  entrypoints: [{ id: 'main', title: 'Main', fields: [{ name: 'subject', flag: '--subject', type: 'string', required: true, defaultValue: 'Default' }], paramResolver: { enabled: true }, tools: [{ name: 'read', enabled: true }] },
    { id: 'other', title: 'Other', fields: [{ name: 'subject', flag: '--subject', type: 'string', defaultValue: 'Other' }] }],
};
function runtime(): Runtime {
  return {
    available: true, inspect: vi.fn(async () => ({ projects: [project], errors: [] })), resolveParams: vi.fn(async () => ({ params: {} })),
    run: vi.fn(async () => ({ status: 'success', output: { items: [] }, nodes: [] })), cancel: vi.fn(), dispose: vi.fn(),
    uploadFiles: vi.fn(async () => []), readFile: vi.fn(async () => { throw new Error('Unknown file'); }),
    deleteFiles: vi.fn(async () => {}), cancelConversation: vi.fn(async () => {}), deleteConversation: vi.fn(async () => {}),
  };
}
function controller(saved: Partial<WorkspaceContract> = {}, legacy?: ConversationSession[]) {
  const executor = runtime(), save = vi.fn(async (_value: WorkspaceContract) => {});
  const controller = new Controller(project, executor, saved, { save, legacy, changed: vi.fn(), log: vi.fn() });
  return { controller, runtime: executor, save };
}
async function service(legacy?: ConversationSession[], remoteViewer?: { userId: string; serverUrl: string }) {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'workflow-workspace-'))); folders.push(directory);
  vi.stubEnv('STEAMHARNESS_CLI_AUTH_DIR', path.join(directory, 'auth')); vi.stubEnv('STEAMHARNESS_SERVER_URL', ''); vi.stubEnv('STEAMHARNESS_SERVER_ADMIN_KEY', '');
  const executor = runtime(), descriptor = { ...project, folderPath: directory, entryRoot: directory };
  vi.mocked(executor.inspect).mockResolvedValue({ projects: [descriptor], errors: [] });
  await writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify({ id: project.id, name: 'test-workflow', version: "0.1.0",  entries: project.entries, defaultEntry: 'main'  }));
  await writeFile(path.join(directory, 'index.ts'), 'export {};');
  const dataDir = path.join(testDataDirectory(directory));
  const historyDir = path.join(dataDir, 'projects', project.id, 'entries', project.entryId);
  if (legacy) { await mkdir(historyDir, { recursive: true }); await writeFile(path.join(historyDir, 'conversations.json'), JSON.stringify({ sessions: legacy })); }
  const app = await startWebServer({ projectDir: directory, dataDir, runtime: executor, ...(remoteViewer ? { remoteViewer } : { host: { surface: 'editor', platform: true } }) }); services.push(app);
  const token = new URL(app.url).hash.slice('#session='.length);
  const post = (message: object) => fetch(`${app.origin}/api/message`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(message) });
  const state = async () => (await post({ type: 'ready' }).then(response => response.json())).messages[0];
  return { app, post, state, runtime: executor, directory, historyDir, dataDir };
}

it('uses the remote viewer identity and runs the workflow through the normal page endpoint', async () => {
  const remote = await service(undefined, { userId: 'invited', serverUrl: 'https://console.example.test' });
  const initial = await remote.state();
  expect(initial.account).toMatchObject({ status: 'authenticated', user: { userId: 'invited' } });
  const response = await remote.post({ type: 'workflow-run', entrypointId: 'main', values: { subject: 'Remote' } });
  expect(response.ok).toBe(true);
  await vi.waitFor(() => expect(remote.runtime.run).toHaveBeenCalledTimes(1));
});

describe('Workflow workspace controller', () => {
  it('shows the same history in two live Studio hosts and gives the idle write lease to the next runner', async () => {
    const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-workflow-sharing-'))); folders.push(directory);
    const source = path.join(directory, 'project'), dataDir = path.join(directory, 'runs');
    await mkdir(source);
    await writeProjectFixture(path.join(source, 'package.json'), JSON.stringify({ id: project.id, name: 'test-workflow', version: '0.1.0', entries: project.entries, defaultEntry: 'main' }));
    await writeFile(path.join(source, 'index.ts'), 'export {};');
    vi.stubEnv('STEAMHARNESS_WEB_HOST', 'studio');
    vi.stubEnv('STEAMHARNESS_CLI_AUTH_DIR', path.join(directory, 'auth'));
    const open = async () => {
      const executor = runtime(); vi.mocked(executor.inspect).mockResolvedValue({ projects: [{ ...project, folderPath: source, entryRoot: source }], errors: [] });
      const app = await startDiskWebServer({ projectDir: source, dataDir, runtime: executor, host: { surface: 'editor', platform: true } }); services.push(app);
      const token = new URL(app.url).hash.slice('#session='.length);
      const post = (type: string, message = {}) => fetch(`${app.origin}/api/message`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ type, ...message }) });
      return { app, executor, post, state: async () => (await (await post('ready')).json()).messages[0] };
    };
    const desktop = await open(), web = await open();
    let release!: () => void;
    const running = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(desktop.executor.run).mockImplementationOnce(async () => { await running; return { status: 'success', output: { items: [] }, nodes: [] }; });
    try {
      expect((await desktop.post('workflow-run', { entrypointId: 'other', params: {} })).status).toBe(200);
      const first = (await web.state()).runs[0];
      expect(first.status).toBe('running');
      expect((await web.post('workflow-select', { id: first.id })).status).toBe(200);
      expect((await web.post('workflow-run', { entrypointId: 'other', params: {} })).status).toBe(400);
      expect(web.executor.run).not.toHaveBeenCalled();
      release(); await desktop.app.projectController!.idle();
      expect((await desktop.state()).runs[0].status).toBe('success'); // Observe idle release without closing the Desktop host.
      expect((await web.state()).run).toMatchObject({ id: first.id, status: 'success' });
      expect((await web.post('workflow-run', { entrypointId: 'other', params: {} })).status).toBe(200);
      await web.app.projectController!.idle(); await web.state();
      const runs = (await desktop.state()).runs;
      expect(runs.map((run: RunRecord) => run.status)).toEqual(['success', 'success']);
      expect(runs[1].id).toBe(first.id);

      // A dependency task owns its slot while paused, but its user answers in another editor process.
      vi.mocked(desktop.executor.run).mockResolvedValueOnce({status:'waiting_for_input',pendingUserInput:request});
      const task = await desktop.app.projectController!.start({entrypointId:'other',params:{},entryRequest:{
        sourceEntryId:'caller',bindingId:crypto.randomUUID(),requestId:'external',signature:'external',
      }});
      await desktop.app.projectController!.idle();
      expect((await desktop.state()).runs[0]).toMatchObject({id:task.id,status:'waiting_for_input'});
      expect((await web.post('workflow-resume',{id:task.id,requestId:request.requestId,values:{approved:true}})).status).toBe(200);
      await web.app.projectController!.idle();
      expect((await desktop.state()).runs[0]).toMatchObject({id:task.id,status:'success'});
    } finally { release(); }
  });

  it('starts the worker only after the same durable write has admitted the run', async () => {
    const first = controller();
    first.save.mockRejectedValueOnce(new Error('Storage is unavailable'));
    await expect(first.controller.start({ entrypointId: 'main', params: {} })).rejects.toThrow('Storage is unavailable');
    await first.controller.idle();
    expect(first.runtime.run).not.toHaveBeenCalled();

    const second = controller();
    const record = await second.controller.start({ entrypointId: 'main', params: {} });
    await second.controller.idle();
    expect(second.runtime.run).toHaveBeenCalledOnce();
    expect(second.save.mock.calls.filter(([workspace]) => workspace.runs[0]?.id === record.id && workspace.runs[0]?.status === 'running')).toHaveLength(1);
    expect(second.save.mock.lastCall?.[0].runs[0]?.status).toBe('success');
  });
  it('does not persist parameter validation errors across successful runs or a new draft', async () => {
    const { app, post, state, runtime: executor } = await service();
    const invalid = await post({ type: 'workflow-run', entrypointId: 'main', params: { subject: '' } });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ message: t('Please enter {0}.', 'subject') });
    expect((await state()).runs).toEqual([]); expect(executor.run).not.toHaveBeenCalled();
    const valid = await post({ type: 'workflow-run', entrypointId: 'other', params: {} });
    expect(valid.status).toBe(200); await app.projectController!.idle();
    const completed = await state();
    expect(completed.run).toMatchObject({ entrypointId: 'other', status: 'success' }); expect(completed.run.error).toBeUndefined();
    await post({ type: 'workflow-select' });
    const fresh = await state(); expect(fresh.run).toBeUndefined(); expect(fresh.error).toBeUndefined();
    expect(fresh.runs).toHaveLength(1); expect(fresh.runs[0].status).toBe('success');
  });

  it('reads a historical trace without changing the selected or occupied run', async () => {
    const { app, post, state } = await service();
    await post({ type: 'workflow-run', entrypointId: 'main', params: { subject: 'First' } }); await app.projectController!.idle();
    const first = (await state()).run;
    await post({ type: 'workflow-run', entrypointId: 'main', params: { subject: 'Second' } }); await app.projectController!.idle();
    const before = await state();
    const reply = await post({ type: 'workflow-trace', id: first.id }).then(response => response.json());
    expect(reply.messages[0]).toMatchObject({ type: 'trace-run', runId: first.id, run: { id: first.id, args: first.args } });
    const after = await state(); expect(after.selectedId).toBe(before.selectedId); expect(after.occupiedId).toBe(before.occupiedId);
    expect((await post({ type: 'workflow-trace', id: 'missing' })).status).toBe(400);
  });
  it('allows concurrent runs across entrypoints and the same entrypoint while protecting active records until stopped', async () => {
    const { controller: c, runtime: r } = controller();
    const blockers = new Map<string, () => void>();
    vi.mocked(r.run).mockImplementation(async (req) => {
      if (req.entrypointId === 'main') {
        return { status: 'waiting_for_input', pendingUserInput: request };
      }
      await new Promise<void>(resolve => { blockers.set(String(req.runId), resolve); });
      return { status: 'aborted', nodes: [] };
    });
    vi.mocked(r.cancel).mockImplementation(runId => {
      if (runId) blockers.get(runId)?.();
      else for (const finish of blockers.values()) finish();
    });

    const first = await c.start({ entrypointId: 'main', params: { subject: 'First' } }); await c.idle();
    await c.select(); expect(c.current).toBeUndefined(); expect(c.running).toBe(true);
    const second = await c.start({ entrypointId: 'other', params: {} });
    const third = await c.start({ entrypointId: 'other', params: {} });
    expect(c.occupiedIds).toEqual(expect.arrayContaining([first.id, second.id, third.id]));
    expect(c.isExecuting(second.id)).toBe(true);
    expect(c.isExecuting(third.id)).toBe(true);
    await expect(c.remove(first.id)).rejects.toThrow('Stop');
    await expect(c.remove(second.id)).rejects.toThrow('Stop');

    await c.stopRun(second.id);
    expect(second.status).toBe('aborted');
    expect(c.isExecuting(second.id)).toBe(false);
    expect(c.isExecuting(third.id)).toBe(true);
    expect(first.status).toBe('waiting_for_input');
    expect(c.running).toBe(true);
    await c.remove(second.id);

    await c.stop();
    expect(first.status).toBe('aborted');
    expect(third.status).toBe('aborted');
    expect(c.running).toBe(false);
    expect(c.occupiedIds).toEqual([]);
    expect(third.scopeId).not.toBe(first.scopeId);
  });

  it('recovers the same record through Core replay and replaces live output with the authoritative report', async () => {
    const { controller: c, runtime: r } = controller();
    vi.mocked(r.run).mockImplementationOnce(async (_request, emit) => {
      emit({ type: 'node_chunk', chunk: { type: 'output_item_start', item: { id: 'prefix', content: 'Before approval' } } });
      emit({ type: 'user_input_requested', ...request });
      return { status: 'waiting_for_input', pendingUserInput: request };
    });
    const record = await c.start({ entrypointId: 'main', params: { subject: 'First' } }); await c.idle();
    vi.mocked(r.run).mockImplementationOnce(async (_request, emit) => {
      emit({ type: 'node_chunk', chunk: { type: 'output_item_start', item: { id: 'suffix', content: 'Live suffix' } } });
      return { status: 'success', output: { items: [{ id: 'prefix', content: 'Before approval' }, { id: 'suffix', content: 'Final suffix' }] }, nodes: [{ executionId: 'first', name: 'step', status: 'success' }] };
    });
    await c.resume(record.id, request.requestId, { approved: 'true' }); await c.idle();
    expect(c.runs).toHaveLength(1); expect(record.items.map(item => item.id)).toEqual(['prefix', 'suffix']);
    expect(record.nodes).toHaveLength(1); expect(c.running).toBe(false);
    expect(r.run).toHaveBeenLastCalledWith(expect.objectContaining({ runId: record.id, conversationId: record.scopeId, resumeAfterRequestId: 'approval',
      resolvedInputs: [expect.objectContaining({ values: { approved: true } })] }), expect.any(Function));
    expect(record.resolvedInputs[0].precedingOutputItemIds).toEqual(['prefix']);
    const again = await c.rerun(record.id); await c.idle();
    expect(again.id).not.toBe(record.id); expect(again.args).toEqual(record.args); expect(c.runs).toHaveLength(2);
  });

  it('keeps an unanswered request after a failed resume and clears an empty final output snapshot', async () => {
    const { controller: c, runtime: r } = controller();
    vi.mocked(r.run).mockResolvedValueOnce({ status: 'waiting_for_input', pendingUserInput: request });
    const record = await c.start({ entrypointId: 'main', params: { subject: 'First' } }); await c.idle();
    vi.mocked(r.run).mockRejectedValueOnce(new Error('Network failed'));
    await c.resume(record.id, request.requestId, { approved: 'false' }); await c.idle();
    expect(record.status).toBe('waiting_for_input'); expect(record.pendingInput).toEqual(request); expect(record.resolvedInputs).toEqual([]);
    expect(record.submittingInput).toBeUndefined(); expect(c.running).toBe(true);
    record.items.push({ content: 'Transient output' });
    vi.mocked(r.run).mockResolvedValueOnce({ status: 'success', output: { items: [] } });
    await c.resume(record.id, request.requestId, { approved: 'false' }); await c.idle(); expect(record.items).toEqual([]);
  });

  it.each([{ items: [] }, { items: [{ id: 'prefix', content: 'Before approval' }] }])('persists an unfinished stream when a paused report contains only completed outputs: $items', async ({ items }) => {
    const { controller: c, runtime: r, save } = controller();
    vi.mocked(r.run).mockImplementationOnce(async (_request, emit) => {
      emit({ type: 'node_chunk', chunk: { type: 'output_item_start', item: { id: 'prefix', content: 'Before approval' } } });
      emit({ type: 'node_chunk', chunk: { type: 'output_item_start', item: { id: 'plan', content: 'Inspect project' } } });
      return { status: 'waiting_for_input', output: { items }, pendingUserInput: request };
    });
    const record = await c.start({ entrypointId: 'main', params: { subject: 'Plan' } }); await c.idle();
    expect(record.items.map(item => item.id)).toEqual(['prefix', 'plan']); expect(record.pendingInput).toEqual(request);
    const restored = controller(save.mock.calls.at(-1)![0]);
    expect(restored.controller!.runs[0].items).toEqual(record.items);
  });

  it.each(['failed', 'aborted', 'timed_out'])('retains streamed diagnostics when an empty %s report has no final output', async status => {
    const { controller: c, runtime: r } = controller();
    vi.mocked(r.run).mockImplementationOnce(async (_request, emit) => {
      emit({ type: 'node_chunk', chunk: { type: 'output_item_start', item: { id: 'partial', content: 'Partial diagnostics' } } });
      return { status, output: { items: [] } };
    });
    const record = await c.start({ entrypointId: 'main', params: { subject: 'Run' } }); await c.idle();
    expect(record).toMatchObject({ status, items: [{ id: 'partial', content: 'Partial diagnostics' }] });
  });

  it.each([
    { result: { data: { errCode: 500, errMessage: 'Offline failure example', output: null } }, error: 'Offline failure example' },
    { result: { error: { message: 'Executor failure' } }, error: 'Executor failure' },
    { result: { data: { errCode: 500, errMessage: '' } }, error: 'Workflow failed.' },
  ])('preserves Core failure messages and releases the occupied slot: $error', async ({ result, error }) => {
    const { controller: c, runtime: r, save } = controller();
    vi.mocked(r.run).mockResolvedValueOnce({ status: 'failed', result });
    const record = await c.start({ entrypointId: 'main', params: { subject: 'Failing run' } }); await c.idle();
    expect(record).toMatchObject({ status: 'failed', error }); expect(c.running).toBe(false);
    expect(save.mock.calls.at(-1)![0].runs[0].error).toBe(error);
    await c.start({ entrypointId: 'other', params: {} }); await c.idle();
    expect(c.runs[0].status).toBe('success');
  });

  it('restores a waiting entry task without resolving its input or replaying a write', async () => {
    const {controller:c,runtime:r,save} = controller();
    vi.mocked(r.run).mockResolvedValueOnce({status:'waiting_for_input',pendingUserInput:request});
    const record = await c.start({entrypointId:'main',params:{subject:'Review'},entryRequest:{sourceEntryId:'chat',conversationId:'conversation',runId:'turn',requestId:'r',signature:'signature'}});
    await c.idle(); c.dispose(); await c.persist();
    const next = controller(save.mock.calls.at(-1)![0]);
    expect(next.controller.occupied).toMatchObject({id:record.id,status:'waiting_for_input',pendingInput:request});
    expect(next.runtime.run).not.toHaveBeenCalled();
    await next.controller.resume(record.id,request.requestId,{approved:'true'}); await next.controller.idle();
    expect(next.runtime.run).toHaveBeenCalledWith(expect.objectContaining({entryCall:{entryId:'chat',conversationId:'conversation',runId:'turn'}}),expect.any(Function));
  });

  it('marks unfinished records interrupted after restart, retaining durable input and independent drafts', async () => {
    const { controller: c, runtime: r, save } = controller();
    await c.updateDraft('other', { values: { subject: 'Other draft' }, rawArgs: '["--subject","Raw"]', inputMode: 'raw' });
    vi.mocked(r.run).mockResolvedValueOnce({ status: 'waiting_for_input', pendingUserInput: request });
    const record = await c.start({ entrypointId: 'main', params: { subject: 'Main draft' } }); await c.idle();
    c.dispose(); await c.persist();
    const next = controller(save.mock.calls.at(-1)![0]);
    expect(next.controller!.runs[0].status).toBe('interrupted'); expect(next.controller!.runs[0].pendingInput).toEqual(request);
    expect(next.controller!.running).toBe(true); expect(next.controller!.draft('other').values).toEqual({ subject: 'Other draft' });
    expect(next.controller!.draft('main').values).toEqual({ subject: 'Main draft' });
    await next.controller!.resume(record.id, request.requestId, { approved: 'true' }); await next.controller!.idle(); expect(next.controller!.runs[0].status).toBe('success');
  });

  it('cancels an active worker, settles running nodes as aborted, and ignores late events and final success', async () => {
    const { controller: c, runtime: r } = controller();
    let finish!: (report: Report) => void, emit!: (event: Record<string, unknown>) => void;
    vi.mocked(r.run).mockImplementationOnce((_request, event) => { emit = event; return new Promise(resolve => { finish = resolve; }); });
    const record = await c.start({ entrypointId: 'main', params: { subject: 'Main' } });
    await vi.waitFor(() => expect(r.run).toHaveBeenCalled());
    emit({ type: 'node_started', executionId: 'active-node', nodeName: 'dev-server', startedAt: new Date(Date.now() - 500).toISOString() });
    expect(record.nodes[0]).toMatchObject({ executionId: 'active-node', status: 'running' });
    const stopping = c.stop(); expect(r.cancel).toHaveBeenCalledWith(record.id);
    emit({ type: 'node_started', executionId: 'late', nodeName: 'late' }); finish({ status: 'success', output: { items: [{ content: 'Late output' }] } }); await stopping;
    expect(record.status).toBe('aborted'); expect(record.events).toHaveLength(1); expect(record.items).toEqual([]); expect(c.running).toBe(false);
    expect(record.nodes).toHaveLength(1);
    expect(record.nodes[0]).toMatchObject({ executionId: 'active-node', status: 'aborted' });
    expect(typeof record.nodes[0].endedAt).toBe('string');
    expect(typeof record.durationMs).toBe('number');
  });

  it('settles stale running nodes on persisted stopped or interrupted runs upon reload', () => {
    const stale = controller({
      runs: [
        { id: 'stopped-run', scopeId: 'stopped-run', title: 'Stopped', createdAt: 1000, updatedAt: 2500, status: 'aborted', args: [], params: {}, policies: {}, items: [], events: [], files: [], logs: '', resolvedInputs: [],
          nodes: [{ executionId: 'n1', name: 'dev-server', status: 'running', startedAt: new Date(1000).toISOString() }] },
        { id: 'crashed-run', scopeId: 'crashed-run', title: 'Crashed', createdAt: 1000, updatedAt: 3000, status: 'running', args: [], params: {}, policies: {}, items: [], events: [], files: [], logs: '', resolvedInputs: [],
          nodes: [{ executionId: 'n2', name: 'dev-server', status: 'running', startedAt: new Date(1000).toISOString() }] },
      ],
    });
    expect(stale.controller!.runs[0].nodes[0]).toMatchObject({ executionId: 'n1', status: 'aborted', durationMs: 1500 });
    expect(stale.controller!.runs[1].status).toBe('interrupted');
    expect(stale.controller!.runs[1].nodes[0]).toMatchObject({ executionId: 'n2', status: 'interrupted', durationMs: 2000 });
  });

  it('does not remove files or scopes shared by drafts, other runs or legacy history', async () => {
    const { controller: c, runtime: r } = controller();
    const first = await c.start({ entrypointId: 'main', params: { subject: 'First' } }); await c.idle();
    const file = { id: `wf_${'a'.repeat(32)}`, name: 'Shared.txt', conversationId: first.scopeId, createdAt: '', kind: 'file' as const, storage: 'local' as const, mimeType: 'text/plain', size: 1 };
    first.files.push(file);
    await c.updateDraft('main', { values: { attachment: JSON.stringify([file]) } });
    vi.mocked(r.readFile).mockResolvedValue({ reference: file, path: '/shared' });
    await c.remove(first.id);
    expect(r.deleteFiles).not.toHaveBeenCalled(); expect(r.deleteConversation).not.toHaveBeenCalled();
    expect(projectStorageReferences(c.workspace.drafts).files.has(file.id)).toBe(true);
    const legacy: ConversationSession[] = [{ id: 'old-scope', title: 'Old', messages: [{ role: 'assistant', content: 'Output', files: [{ ...file, conversationId: 'old-scope' }] }] }];
    const migrated = controller(migrateProjectHistory(legacy), legacy);
    await migrated.controller!.remove(migrated.controller!.runs[0].id); expect(migrated.runtime.deleteConversation).not.toHaveBeenCalled();
  });

  it('deletes unreferenced managed attachments and the run scope', async () => {
    const { controller: c, runtime: r } = controller();
    const run = await c.start({ entrypointId: 'main', params: { subject: 'Delete' } }); await c.idle();
    const file = { id: `wf_${'b'.repeat(32)}`, name: 'Export.txt', conversationId: run.scopeId, createdAt: '', kind: 'file' as const, storage: 'local' as const, mimeType: 'text/plain', size: 1 };
    run.files.push(file); vi.mocked(r.readFile).mockResolvedValue({ reference: file, path: '/export' });
    await c.remove(run.id); expect(r.deleteFiles).toHaveBeenCalledWith(project, run.scopeId, [file.id]); expect(r.deleteConversation).toHaveBeenCalledWith(project, run.scopeId);
  });

  it('retains legacy conversation storage even when its history has no file references', async () => {
    const legacy: ConversationSession[] = [{ id: 'old-scope', title: 'Old', messages: [{ id: 'old-run', role: 'assistant', content: 'Stored KV result', status: 'success' }] }];
    const { controller: c, runtime: r } = controller(migrateProjectHistory(legacy), legacy);
    await c.remove('old-run');
    expect(c.runs).toEqual([]); expect(r.deleteConversation).not.toHaveBeenCalled();
  });

  it('does not bulk-delete a scope when another record has an unreadable file reference', async () => {
    const { controller: c, runtime: r } = controller();
    const first = await c.start({ entrypointId: 'main', params: { subject: 'First' } }); await c.idle();
    const second = await c.start({ entrypointId: 'main', params: { subject: 'Second' } }); await c.idle();
    second.args.push(`wf_${'c'.repeat(32)}`);
    vi.mocked(r.readFile).mockRejectedValue(new Error('Metadata temporarily unavailable'));
    await c.remove(first.id);
    expect(c.runs).toHaveLength(1); expect(r.deleteConversation).not.toHaveBeenCalled();
  });
});

describe('SteamHarness Web routing and history', () => {
  it('renames, searches, exports and deletes the addressed Workflow run without switching selection', async () => {
    const { app, post, state } = await service();
    for (const subject of ['First', 'Second']) {
      expect((await post({ type: 'workflow-run', params: { subject } })).ok).toBe(true);
      await app.projectController!.idle();
    }
    const [selected, target] = app.projectController!.runs;
    const rename = (title: unknown) => post({ type: 'workflow-rename', id: target.id, title });
    expect((await rename({ bad: true })).status).toBe(400);
    expect((await rename('   ')).status).toBe(400);
    expect((await rename('  Recorded name  ')).ok).toBe(true);
    expect((await state()).runs[1]).toMatchObject({ id: target.id, title: 'Recorded name', updatedAt: target.updatedAt });
    expect((await state()).selectedId).toBe(selected.id);

    expect((await post({ type: 'workflow-history', query: 'recorded name' })).ok).toBe(true);
    expect((await state()).runs.map((run: { id: string }) => run.id)).toEqual([target.id]);
    const { messages } = await post({ type: 'workflow-export', id: target.id }).then(response => response.json());
    expect(JSON.parse(messages[0].content)).toMatchObject({ id: target.id, title: 'Recorded name' });

    const remove = () => post({ type: 'workflow-delete', id: target.id });
    expect((await Promise.all([remove(), remove()])).map(response => response.status).sort()).toEqual([200, 400]);
    expect((await state()).runs).toEqual([]);
    expect((await state()).run.id).toBe(selected.id);
  });

  it('correlates usage replies, permits draft writes and rejects results after account changes', async () => {
    const { app, post } = await service(), realFetch = globalThis.fetch;
    const usage = { balance: 12.34, groups: [] };
    let delayed = false, release: ((response: Response) => void) | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
      const address = String(url);
      if (!address.startsWith('https://steamharness.test') && !address.startsWith('https://project.test')) { return realFetch(url, options); }
      if (address.startsWith('https://steamharness.test') && address.endsWith('/api/ai/usage') && delayed) { return new Promise(resolve => { release = resolve; }); }
      const data = address.endsWith('/api/ai/usage') ? usage : { profile: { userId: 'user', email: 'user@example.com', displayName: 'User' } };
      return Promise.resolve(new Response(JSON.stringify({ errCode: 0, data })));
    });
    await app.setHostConnection(undefined, { serverUrl: 'https://steamharness.test', accessToken: 'test-usage-token' });
    const current = await post({ type: 'usage', requestId: 'current-usage' }).then(response => response.json());
    expect(current.messages).toEqual([{ type: 'usage', requestId: 'current-usage', usage }]);
    delayed = true;
    const pending = post({ type: 'usage', requestId: 'old-usage' });
    await vi.waitFor(() => expect(release).toBeDefined());
    const saving = post({ type: 'workflow-draft', entrypointId: 'main', params: { subject: 'Edited while loading usage' } });
    try {
      await vi.waitFor(() => expect(app.projectController!.draft('main').values.subject).toBe('Edited while loading usage'));
      await app.setHostConnection(undefined);
    }
    finally { release!(new Response(JSON.stringify({ errCode: 0, data: usage }))); }
    expect((await saving).status).toBe(200);
    const obsolete = await pending;
    expect(obsolete.status).toBe(400);
    expect(await obsolete.json()).toEqual({ message: t("Account changed. Refresh usage.") });
  });

  it('round-trips user-declared credential parameters without changing their names or values', async () => {
    const { app, post, state, runtime: r } = await service();
    app.project.entrypoints = app.project.entrypoints.map(entry => entry.id === 'main' ? { ...entry, fields: [...entry.fields, { name: 'apiKey', flag: '--api-key', type: 'string' }] } : entry);
    vi.mocked(r.resolveParams).mockResolvedValue({ params: { apiKey: { value: 'project-key' } } });
    const resolved = await post({ type: 'resolve', params: { subject: 'Custom', apiKey: 'initial-key' } }).then(response => response.json());
    expect(resolved.messages[0]).toMatchObject({ params: { apiKey: { value: 'project-key' } }, values: { apiKey: 'project-key' } });
    expect((await state()).drafts.main.values.apiKey).toBe('project-key');
    await post({ type: 'workflow-run', params: { subject: 'Custom', apiKey: 'project-key' } }); await app.projectController!.idle();
    const id = app.projectController!.runs[0].id;
    expect((await state()).runs[0].argumentPreview).toBe('subject=Custom · api-key=[redacted]');
    await post({ type: 'workflow-history', query: 'project-key' });
    expect((await state()).runs).toEqual([]);
    const exported = await post({ type: 'workflow-export', id }).then(response => response.json());
    expect(JSON.parse(exported.messages[0].content).params.apiKey).toBe('project-key');
  });

  it.each([false, true])('keeps the newest authenticated account when an older stop finishes (fails: %s)', async fails => {
    const { app, state } = await service();
    let release!: () => void;
    vi.spyOn(app.projectController!, 'stop').mockImplementationOnce(() => new Promise((resolve, reject) => {
      release = () => fails ? reject(new Error('Old task failed to stop')) : resolve();
    }));
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
      if (!String(url).startsWith('https://steamharness.test')) { return realFetch(url, options); }
      const userId = new Headers(options?.headers).get('Authorization') === 'Bearer new-token' ? 'New' : 'Old';
      return Promise.resolve(new Response(JSON.stringify({ errCode: 0, data: { profile: { userId, email: `${userId}@example.com`, displayName: userId } } })));
    });
    const old = app.setHostConnection({ serverUrl: 'https://steamharness.test', accessToken: 'old-token' });
    try {
      await vi.waitFor(() => expect(release).toBeDefined());
      await app.setHostConnection({ serverUrl: 'https://steamharness.test', accessToken: 'new-token' });
    } finally { release?.(); await old; }
    expect((await state()).account).toMatchObject({ status: 'authenticated', user: { displayName: 'New' } });
  });

  it('uses relational run history and ignores legacy conversation files', async () => {
    const legacy: ConversationSession[] = [{ id: 'old-scope', title: 'Legacy', messages: [
      { role: 'user', content: '["--subject","Old"]', args: ['--subject', 'Old'], entrypointId: 'main' },
      { id: 'old-run', runId: 'old-run', role: 'assistant', content: 'Old output', status: 'success' },
    ] }];
    const { app, post, historyDir, state, runtime: r } = await service(legacy);
    const original = await readFile(path.join(historyDir, 'conversations.json'), 'utf8');
    expect(await fetch(app.origin).then(response => response.text())).toContain('/assets/workflow-workspace.js');
    expect((await state()).runs).toHaveLength(0);
    await post({ type: 'workflow-run', params: { subject: 'New' } }); await app.projectController!.idle();
    expect(app.projectController!.runs).toHaveLength(1);
    await expect(readFile(path.join(historyDir, 'runs.json'))).rejects.toHaveProperty('code', 'ENOENT');
    expect(await readFile(path.join(historyDir, 'conversations.json'), 'utf8')).toBe(original);
    expect(r.run).toHaveBeenCalledWith(expect.objectContaining({ entrypointId: 'main', args: ['--subject', 'New'] }), expect.any(Function));
    expect((await post({ type: 'send', text: 'Wrong surface' })).status).toBe(400);
    const id = app.projectController!.runs[0].id;
    expect(await post({ type: 'workflow-export', id }).then(response => response.json())).toMatchObject({ messages: [{ type: 'download', name: `workflow-${id}.json` }] });
  });

  it('paginates 30 records at a time and searches using the same history endpoint', async () => {
    const { app, post, state } = await service();
    const c = app.projectController!;
    const run = await c.start({ entrypointId: 'main', params: { subject: 'Seed' } }); await c.idle();
    c.runs.splice(0, 1, ...Array.from({ length: 65 }, (_, index) => ({ ...run, id: String(index), title: `Run ${index}`, createdAt: 65 - index })));
    expect((await state()).runs).toHaveLength(30);
    await post({ type: 'workflow-history', more: true }); expect((await state()).runs).toHaveLength(60);
    await post({ type: 'workflow-history', more: true }); expect((await state()).runs).toHaveLength(65);
    await post({ type: 'workflow-history', query: 'Run 64' }); expect((await state()).runs).toEqual([expect.objectContaining({ id: '64' })]);
    await post({ type: 'workflow-history', query: '' }); expect((await state()).runs).toHaveLength(30);
  });

  it('counts running workflows outside the current search and history page', async () => {
    const { app, post, state } = await service();
    const c = app.projectController!;
    const run = await c.start({ entrypointId: 'main', params: { subject: 'Seed' } }); await c.idle();
    c.runs.splice(0, 1, ...Array.from({ length: 40 }, (_, index) => ({ ...run, id: String(index), title: `Run ${index}`, status: index === 39 ? 'running' as const : 'success' as const })));
    expect(await state()).toMatchObject({ runningCount: 1, history: { hasMore: true } });
    await post({ type: 'workflow-history', query: 'Missing run' });
    expect(await state()).toMatchObject({ runs: [], runningCount: 1 });
    c.runs.at(-1)!.status = 'waiting_for_input'; expect((await state()).runningCount).toBe(0);
    c.runs.at(-1)!.status = 'success'; expect((await state()).runningCount).toBe(0);
  });

  it('distinguishes same-title runs by the submitted arguments and run ID without broadcasting full inputs in the list', async () => {
    const { app, post, state, runtime: r } = await service();
    vi.mocked(r.resolveParams).mockResolvedValueOnce({ params: { subject: { value: 'Resolved' } } });
    await post({ type: 'workflow-run', params: { subject: 'Draft' } }); await app.projectController!.idle();
    const first = (await state()).run;
    expect(first).toMatchObject({ inputMode: 'form', args: ['--subject', 'Resolved'] });
    const input = ['--subject', 'Second', '--input', '{"storage":"local"}'];
    await post({ type: 'workflow-run', params: { subject: 'Stale form' }, inputMode: 'raw', rawArgs: JSON.stringify(input) });
    await app.projectController!.idle();
    const { runs, run } = await state();
    expect(run).toMatchObject({ inputMode: 'raw', args: input });
    expect(runs.map((row: any) => row.argumentPreview)).toEqual(['subject=Second · input={"storage":"local"}', 'subject=Resolved']);
    for (const row of runs) { expect(row).not.toHaveProperty('args'); expect(row).not.toHaveProperty('params'); }
    await post({ type: 'workflow-history', query: 'subject=second' });
    expect((await state()).runs).toEqual([runs[0]]);
    await post({ type: 'workflow-history', query: first.id });
    expect((await state()).runs).toEqual([runs[1]]);
    await post({ type: 'workflow-rerun', id: run.id }); await app.projectController!.idle();
    expect((await state()).run).toMatchObject({ rerunOf: run.id, inputMode: 'raw', args: input });
  });

  it('rejects stale resolver results, keeping drafts isolated per entrypoint and respecting the input mode', async () => {
    const { app, post, runtime: r } = await service();
    let finish!: (value: { params: Record<string, ParamState> }) => void;
    vi.mocked(r.resolveParams).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = post({ type: 'resolve', entrypointId: 'main', requestId: 1, params: { subject: 'Old' } });
    await vi.waitFor(() => expect(r.resolveParams).toHaveBeenCalledTimes(1));
    await post({ type: 'resolve', entrypointId: 'main', requestId: 2, params: { subject: 'New' } });
    finish({ params: { subject: { value: 'Stale' } } });
    expect((await first.then(response => response.json())).messages[0].error).toContain('changed');
    await post({ type: 'resolve', entrypointId: 'other', requestId: 3, params: { subject: 'Other' } });
    expect(app.projectController!.draft('main').values.subject).toBe('New'); expect(app.projectController!.draft('other').values.subject).toBe('Other');
    expect((await post({ type: 'workflow-run', entrypointId: 'other', inputMode: 'raw', rawArgs: '[1]', params: {} })).status).toBe(400);
    await post({ type: 'workflow-run', entrypointId: 'main', inputMode: 'raw', rawArgs: '["--subject","Raw"]', params: {} }); await app.projectController!.idle();
    expect(r.resolveParams).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ inputMode: 'raw', args: ['--subject', 'Raw'] }), 'main');
    expect(r.run).toHaveBeenLastCalledWith(expect.objectContaining({ args: ['--subject', 'Raw'] }), expect.any(Function));
  });

  it('uses only declared tool policies and cancels waiting input when host identity changes', async () => {
    const { app, post, runtime: r, state } = await service();
    await post({ type: 'tool-policy', policies: { read: { enabled: false, autoApprove: false }, injected: { enabled: true } } });
    expect(app.projectController!.draft('main').policies).toEqual({ read: { enabled: false, autoApprove: false } });
    vi.mocked(r.run).mockResolvedValueOnce({ status: 'waiting_for_input', pendingUserInput: request });
    await post({ type: 'workflow-run', params: { subject: 'Wait' } }); await app.projectController!.idle();
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, options) => String(url).startsWith('https://steamharness.test')
      ? Promise.resolve(new Response(JSON.stringify({ errCode: 0, data: { profile: { userId: 'host', email: 'host@example.com', displayName: 'Host' } } }))) : realFetch(url, options));
    await app.setHostConnection({ serverUrl: 'https://steamharness.test', accessToken: 'private-host-token' });
    expect(app.projectController!.runs[0].status).toBe('aborted');
    const next = await state(); expect(next.account.status).toBe('authenticated'); expect(JSON.stringify(next)).not.toContain('private-host-token');
  });
});

describe('Workflow graph layout', () => {
  const execution = (descriptor: Project, run: Pick<RunRecord, 'nodes'> & Partial<RunRecord>) =>
    layoutExecutionGraph(executionSteps(descriptor, { id: 'run', scopeId: 'scope', title: 'Test', status: 'running',
      args: [], params: {}, createdAt: 1, updatedAt: 2, items: [], events: [], logs: '', files: [], resolvedInputs: [], policies: {}, ...run }), 900);
  it('matches configured titles without assigning every standard input node to the first definition', () => {
    const descriptor: Project = { ...project, entrypoints: [], definitions: { nodes: {
      prepare: { configuredName: 'Prepare', standardName: 'input' }, iteration: { configuredName: 'Iteration', standardName: 'input' },
    } }, execution: { kind: 'sequence', children: [
      { kind: 'node', nodeId: 'prepare', callId: 'prepare-call', standardName: 'input' },
      { kind: 'loop', loopId: 'loop', children: [{ kind: 'node', nodeId: 'iteration', callId: 'iteration-call', standardName: 'input' }] },
    ] } };
    const graph = execution(descriptor, { nodes: [
      { name: 'input', metadata: { title: 'Prepare' }, executionId: 'prepare', status: 'success' },
      { name: 'input', metadata: { title: 'Iteration' }, executionId: 'iteration-1', status: 'success' },
      { name: 'input', metadata: { title: 'Iteration' }, executionId: 'iteration-2', status: 'running' },
    ] });
    expect(graph.nodes.filter(node => node.executionId).map(node => [node.label, node.executionId])).toEqual([
      ['Prepare', 'prepare'], ['Iteration #1', 'iteration-1'], ['Iteration #2', 'iteration-2'],
    ]);
    expect(graph.diagnostics).toEqual([]);
  });
  it('retains branches, loops, and distinct repeated execution IDs', () => {
    const descriptor: Project = { ...project, definitions: { nodes: { repeated: { configuredName: 'step' } } }, execution: { kind: 'sequence', children: [
      { kind: 'branch', branchId: 'b', branches: [{ kind: 'if', label: 'Yes', children: [{ kind: 'node', nodeId: 'repeated', callId: 'step-call' }] }, { kind: 'else', label: 'No', children: [] }] },
      { kind: 'loop', loopId: 'l', label: 'Loop', children: [{ kind: 'node', nodeId: 'other', callId: 'other-call' }] },
    ] } };
    const graph = layoutProjectGraph(descriptor);
    expect(graph.nodes.filter(node => node.label === 'step')).toHaveLength(1);
    const path = execution(descriptor, { nodes: [{ executionId: 'one', name: 'step', status: 'success' }, { executionId: 'two', name: 'step', status: 'running' }] });
    expect(path.nodes.filter(node => node.executionId).map(node => node.executionId)).toEqual(['one', 'two']);
    expect(path.nodes.some(node => node.label === 'No')).toBe(false);
    expect(graph.nodes.some(node => node.kind === 'branch')).toBe(true); expect(graph.edges.some(edge => edge.label === t('Loop'))).toBe(true);
    expect(graph.nodes.every(node => Number.isFinite(node.x) && Number.isFinite(node.y))).toBe(true);
    const fallback = execution(project, { entrypointId: 'main', nodes: [{ executionId: 'existing', name: 'Existing', status: 'success' }] });
    expect(fallback.nodes.map(step => step.kind)).toEqual(['input', 'node', 'result']);
    expect(fallback.nodes[1].executionId).toBe('existing');
    const settled = execution(descriptor, { status: 'aborted', nodes: [{ executionId: 'one', name: 'step', status: 'running' }] });
    const settledNode = settled.nodes.find(node => node.executionId === 'one');
    expect(settledNode?.status).toBe('aborted');
    expect((settledNode?.detail as Record<string, unknown>)?.status).toBe('aborted');
  });
});

it('inspects and executes a real offline workflow with its own Core, streaming, input replay and a managed export', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'workflow-runtime-')); folders.push(directory);
  await mkdir(path.join(directory, 'node_modules'));
  const harnessRoot = await resolveHarnessRoot();
  await symlink(harnessRoot, path.join(directory, 'node_modules/steamharness'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify({ id: project.id, name: 'Workflow fixture', type: 'module', version: "0.1.0",  defaultEntry: 'main', entries: [{entryId:'main',name:'Main',type:'workflow',root:'.',entry:'index.ts'}] }));
  await writeFile(path.join(directory, 'index.ts'), `
    const preview = steamharness.createOutputNode({ name: 'preview-node', async *stream() {
      yield steamharness.createOutputItemChunk({ type:'output_item_start', item:{id:'preview',title:'Preview',content:'Before input',contentType:'text'} });
    }, format: stream => steamharness.createOutputPayload({ items: stream.items }) });
    const approval = steamharness.createUserInputNode({name:'approval-node', title:'Approve', params:[{name:'approved',type:'boolean',required:true}]});
    const result = steamharness.createOutputNode({name:'result-node', async format(input, context) {
      const file = await context.files.createFile({name:'result.txt',mimeType:'text/plain',buffer:Buffer.from('Exported')});
      return steamharness.createOutputPayload({items:[...input.items,{id:'final',title:'Final',content:'After input',contentType:'text'}]});
    }});
    const flow = steamharness.defineProject({name:'fixture', async run(input, context) {
      const output = await steamharness.runStreamNode(preview,input,context);
      await steamharness.runNode(approval,input,context);
      return steamharness.runNode(result, output.output, context);
    }});
    export const executor = steamharness.defineExecutor({projectType:'workflow',defaultEntrypoint:'main',entrypoints:[steamharness.defineEntrypoint({id:'main',title:'Main',group:{id:'group',title:'Group'},workflow:flow,
      params:[{name:'subject',flag:'--subject',type:'string',defaultValue:'Subject'}],createInput: context => context.paramValues})]});
  `);
  const executor = createWebRuntime(directory, path.join(testDataDirectory(directory)), () => undefined);
  try {
    const inspected = await executor.inspect([directory]); expect(inspected.errors).toEqual([]);
    const descriptor = { ...inspected.projects[0], uri: 'file:///fixture' };
    expect(descriptor.entrypoints[0]).toMatchObject({ group: { id: 'group', title: 'Group' }, execution: { kind: 'sequence' } });
    expect(descriptor.definitions?.nodes).toBeTruthy();
    const events: Record<string, unknown>[] = [];
    const first = await executor.run({ project: descriptor, conversationId: 'scope', runId: 'run', entrypointId: 'main', args: [] }, event => events.push(event));
    expect(first.status).toBe('waiting_for_input'); expect(events.some(event => event.type === 'node_chunk')).toBe(true);
    const pending = first.pendingUserInput!;
    const resumed = await executor.run({ project: descriptor, conversationId: 'scope', runId: 'run', entrypointId: 'main', args: [],
      resumeAfterRequestId: pending.requestId, resolvedInputs: [{ requestId: pending.requestId, nodeName: pending.nodeName, values: { approved: true }, submittedAt: new Date().toISOString(), request: pending }] }, () => {});
    expect(resumed.status).toBe('success'); expect(resumed.output?.items?.map(item => item.id)).toEqual(['preview', 'final']);
    expect(resumed.files).toHaveLength(1); expect(await readFile((await executor.readFile(descriptor, resumed.files![0].id)).path, 'utf8')).toBe('Exported');
  } finally { executor.dispose(); }
}, 30_000);

it('persists nested conversation state on the Server while preserving authored files', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'workflow-database-override-')); folders.push(directory);
  vi.spyOn(os, 'homedir').mockReturnValue(directory);
  const id = randomUUID();
  await mkdir(path.join(directory, 'node_modules'));
  await symlink(await resolveHarnessRoot(), path.join(directory, 'node_modules/steamharness'), process.platform === 'win32' ? 'junction' : 'dir');
  await mkdir(path.join(directory, 'child'));
  await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name: 'npm-name', version: '9.9.9', type: 'module' }));
  await writeFile(path.join(directory, 'steamharness.json'), JSON.stringify({ id, name: 'Manifest name', version: '1.2.3', defaultEntry: 'child', entries: [{ entryId: 'child', root: 'child' }] }));
  await writeFile(path.join(directory, 'child/steamharness.json'), JSON.stringify({ type: 'bot', name: 'Child', entry: 'index.ts' }));
  const config = JSON.stringify({ version: 1 });
  await writeFile(path.join(directory, 'config.json'), config);
  await writeFile(path.join(directory, 'child/index.ts'), `
    const flow = steamharness.defineProject({name:'override', async run(input, context) {
      await context.conversation.setValue('marker', 'manifest-workflow');
      return steamharness.createOutputPayload({items:[{title:'Result',content:(await context.conversation.getValue()).values.marker,contentType:'text'}]});
    }});
    export const executor = steamharness.defineBot({ engine: "agent", async prepareInput(input, context) { const result = await flow.run(input, context); return { ...input, prompt: result.items[0].content }; } });
  `);
  const connection = await runtimeStorageService().start();
  const model = await offlineModel('manifest-workflow');
  const executor = createWebRuntime(directory, path.join(testDataDirectory(directory)), () => connection, { userSettings: () => model.settings });
  try {
    const inspected = await executor.inspect([directory]);
    expect(inspected.errors).toEqual([]);
    const descriptor = { ...inspected.projects[0]!, conversation: undefined, uri: pathToFileURL(directory).href };
    expect(descriptor).toMatchObject({ id, aggregateName: 'Manifest name', manifest: { version: '1.2.3' }, entryId: 'child' });
    const report = await executor.run({ project: descriptor, conversationId: 'scope', runId: randomUUID(), args: [] }, () => {});
    expect(report.status, JSON.stringify(report.error)).toBe('success');
    expect(report.output?.items?.find(item => item.id === 'agent-answer')?.content).toBe('manifest-workflow');
    expect(await readFile(path.join(directory, 'config.json'), 'utf8')).toBe(config);
  } finally { executor.dispose(); await connection.close(); await model.close(); }
}, 30_000);

it('runs a persistent createProcessNode workflow continuously, streams logs, reports live activity, and frees the port on stop', async () => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'workflow-persistent-process-'))); folders.push(directory);
  const dataDir = testDataDirectory(directory);
  await mkdir(path.join(directory, 'node_modules'));
  await symlink(await resolveHarnessRoot(), path.join(directory, 'node_modules/steamharness'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify({
    id: project.id, name: 'Persistent dev workflow', type: 'module', version: '0.1.0',
    devDependencies: { steamharness: await resolveHarnessVersion() },
    defaultEntry: 'main', entries: [{ entryId: 'main', name: 'Main', type: 'workflow', root: '.', entry: 'index.ts' }],
  }));
  const serverFile = path.join(directory, 'dev-server.mjs');
  await writeFile(serverFile, `
    import { createServer } from 'node:http';
    const server = createServer((_req, res) => res.end('dev-ok'));
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      console.log('VITE ready at http://127.0.0.1:' + port);
      setInterval(() => console.log('hmr-log-tick'), 100);
    });
  `);
  await writeFile(path.join(directory, 'index.ts'), `
    const dev = steamharness.createProcessNode({
      name: 'dev-server',
      title: 'Web Dev Server',
      command: process.execPath,
      args: [${JSON.stringify(serverFile)}],
      persistent: true,
      flushIntervalMs: 20,
      gracefulStopMs: 500,
    });
    const flow = steamharness.defineProject({
      name: 'web-dev',
      async run(input, context) {
        const result = await steamharness.runStreamNode(dev, input, context);
        return result.output!;
      },
    });
    export const executor = steamharness.defineExecutor({
      projectType: 'workflow',
      defaultEntrypoint: 'dev',
      entrypoints: [steamharness.defineEntrypoint({ id: 'dev', title: 'Start Dev Server', workflow: flow, params: [], createInput: () => ({}) })],
    });
  `);
  const app = await startDiskWebServer({ projectDir: directory, dataDir }); services.push(app);
  const token = new URL(app.url).hash.slice('#session='.length);
  const post = (message: object) => fetch(`${app.origin}/api/message`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(message),
  }).then(response => response.json());
  const readState = async () => (await post({ type: 'ready' })).messages[0];

  await post({ type: 'workflow-run', entrypointId: 'dev', params: {} });
  let serverUrl = '';
  let runId = '';
  await vi.waitFor(async () => {
    const current = await readState();
    expect(current.running).toBe(true);
    expect(current.runningCount).toBe(1);
    expect(current.runs[0]?.status).toBe('running');
    runId = current.run.id;
    const page = (await post({ type: 'workflow-output-page', runId, requestId: 1 })).messages[0];
    const item = page.items?.[0];
    expect(item?.metadata?.kind).toBe('process-log');
    const content = String(item?.content ?? '');
    const match = content.match(/http:\/\/127\.0\.0\.1:\d+/);
    expect(match).toBeTruthy();
    expect(content).toContain('hmr-log-tick');
    serverUrl = match![0];
  }, { timeout: 15_000, interval: 100 });

  expect(await (await fetch(serverUrl)).text()).toBe('dev-ok');

  const activityDir = path.join(dataDir, 'projects', project.id, 'entries', 'main', 'activity');
  await vi.waitFor(async () => {
    const files = (await readdir(activityDir)).filter(name => name.endsWith('.json'));
    expect(files.length).toBeGreaterThan(0);
    const leases = await Promise.all(files.map(async name => JSON.parse(await readFile(path.join(activityDir, name), 'utf8'))));
    expect(leases.some(lease => lease.runs?.some((run: { id: string; status: string }) => run.id === runId && run.status === 'running'))).toBe(true);
  }, { timeout: 5_000, interval: 50 });

  await post({ type: 'workflow-stop' });
  await app.projectController!.idle();

  const stopped = await readState();
  expect(stopped.running).toBe(false);
  expect(stopped.runningCount).toBe(0);
  expect(stopped.runs[0]?.status).toBe('aborted');
  const finalPage = (await post({ type: 'workflow-output-page', runId, requestId: 2 })).messages[0];
  expect(String(finalPage.items?.[0]?.content ?? '')).toContain('hmr-log-tick');

  await vi.waitFor(async () => {
    await expect(fetch(serverUrl)).rejects.toThrow();
  }, { timeout: 5_000, interval: 50 });
}, 30_000);

it('streams stdout logs from plain stdio:inherit spawn workflows and kills the full child process tree on stop', async () => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'workflow-persistent-spawn-'))); folders.push(directory);
  const dataDir = testDataDirectory(directory);
  await mkdir(path.join(directory, 'node_modules'));
  await symlink(await resolveHarnessRoot(), path.join(directory, 'node_modules/steamharness'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify({
    id: project.id, name: 'Plain spawn workflow', type: 'module', version: '0.1.0',
    devDependencies: { steamharness: await resolveHarnessVersion() },
    defaultEntry: 'main', entries: [{ entryId: 'main', name: 'Main', type: 'workflow', root: '.', entry: 'index.ts' }],
  }));
  const serverFile = path.join(directory, 'plain-server.mjs');
  await writeFile(serverFile, `
    import { createServer } from 'node:http';
    const server = createServer((_req, res) => res.end('plain-ok'));
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      process.stdout.write('PLAIN_READY http://127.0.0.1:' + port + '\\n');
      setInterval(() => process.stdout.write('plain-tick\\n'), 100);
    });
  `);
  await writeFile(path.join(directory, 'index.ts'), `
    import { spawn } from 'node:child_process';
    const flow = steamharness.defineProject({
      name: 'plain-dev',
      async run() {
        await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [${JSON.stringify(serverFile)}], { stdio: 'inherit' });
          child.on('error', reject);
          child.on('exit', () => resolve(undefined));
        });
        return steamharness.createOutputPayload({ items: [] });
      },
    });
    export const executor = steamharness.defineExecutor({
      projectType: 'workflow',
      defaultEntrypoint: 'dev',
      entrypoints: [steamharness.defineEntrypoint({ id: 'dev', title: 'Plain Dev Server', workflow: flow, params: [], createInput: () => ({}) })],
    });
  `);
  const app = await startDiskWebServer({ projectDir: directory, dataDir }); services.push(app);
  const token = new URL(app.url).hash.slice('#session='.length);
  const post = (message: object) => fetch(`${app.origin}/api/message`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(message),
  }).then(response => response.json());
  const readState = async () => (await post({ type: 'ready' })).messages[0];

  await post({ type: 'workflow-run', entrypointId: 'dev', params: {} });
  let serverUrl = '';
  await vi.waitFor(async () => {
    const current = await readState();
    expect(current.running).toBe(true);
    const logs = String(current.run?.logs ?? '');
    const match = logs.match(/http:\/\/127\.0\.0\.1:\d+/);
    expect(match).toBeTruthy();
    expect(logs).toContain('plain-tick');
    serverUrl = match![0];
  }, { timeout: 15_000, interval: 100 });

  expect(await (await fetch(serverUrl)).text()).toBe('plain-ok');

  await post({ type: 'workflow-stop' });
  await app.projectController!.idle();

  const stopped = await readState();
  expect(stopped.running).toBe(false);
  expect(stopped.runs[0]?.status).toBe('aborted');
  expect(stopped.run?.logs).toContain('plain-tick');

  await vi.waitFor(async () => {
    await expect(fetch(serverUrl)).rejects.toThrow();
  }, { timeout: 5_000, interval: 50 });
}, 30_000);

it('runs multiple persistent workflows concurrently across entrypoints and the same entrypoint, stopping each independently', async () => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'workflow-concurrent-persistent-'))); folders.push(directory);
  const dataDir = testDataDirectory(directory);
  await mkdir(path.join(directory, 'node_modules'));
  await symlink(await resolveHarnessRoot(), path.join(directory, 'node_modules/steamharness'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify({
    id: project.id, name: 'Concurrent dev runner', type: 'module', version: '0.1.0',
    devDependencies: { steamharness: await resolveHarnessVersion() },
    defaultEntry: 'main', entries: [{ entryId: 'main', name: 'Main', type: 'workflow', root: '.', entry: 'index.ts' }],
  }));
  const serverFile = path.join(directory, 'svc.mjs');
  await writeFile(serverFile, `
    import { createServer } from 'node:http';
    const label = process.argv[2] ?? 'svc';
    const server = createServer((_req, res) => res.end(label + '-ok'));
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      console.log(label + ' READY http://127.0.0.1:' + port);
    });
  `);
  await writeFile(path.join(directory, 'index.ts'), `
    const serverProc = steamharness.createProcessNode({
      name: 'run-server',
      title: 'server',
      command: process.execPath,
      args: [${JSON.stringify(serverFile)}, 'server'],
      persistent: true,
      flushIntervalMs: 20,
      gracefulStopMs: 500,
    });
    const studioProc = steamharness.createProcessNode({
      name: 'run-studio',
      title: 'studio',
      command: process.execPath,
      args: [${JSON.stringify(serverFile)}, 'studio'],
      persistent: true,
      flushIntervalMs: 20,
      gracefulStopMs: 500,
    });
    const serverFlow = steamharness.defineProject({
      name: 'server-flow',
      async run(input, context) {
        const result = await steamharness.runStreamNode(serverProc, input, context);
        return result.output!;
      },
    });
    const studioFlow = steamharness.defineProject({
      name: 'studio-flow',
      async run(input, context) {
        const result = await steamharness.runStreamNode(studioProc, input, context);
        return result.output!;
      },
    });
    export const executor = steamharness.defineExecutor({
      projectType: 'workflow',
      defaultEntrypoint: 'server',
      entrypoints: [
        steamharness.defineEntrypoint({ id: 'server', title: 'Server Dev', workflow: serverFlow, params: [], createInput: () => ({}) }),
        steamharness.defineEntrypoint({ id: 'studio', title: 'Studio Dev', workflow: studioFlow, params: [], createInput: () => ({}) }),
      ],
    });
  `);
  const app = await startDiskWebServer({ projectDir: directory, dataDir }); services.push(app);
  const token = new URL(app.url).hash.slice('#session='.length);
  const post = (message: object) => fetch(`${app.origin}/api/message`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(message),
  }).then(response => response.json());
  const readState = async () => (await post({ type: 'ready' })).messages[0];
  const waitForUrl = async (runId: string): Promise<string> => {
    let url = '';
    await vi.waitFor(async () => {
      const page = (await post({ type: 'workflow-output-page', runId, requestId: 1 })).messages[0];
      const match = String(page.items?.[0]?.content ?? '').match(/http:\/\/127\.0\.0\.1:\d+/);
      expect(match).toBeTruthy();
      url = match![0];
    }, { timeout: 15_000, interval: 80 });
    return url;
  };

  const serverAId = (await post({ type: 'workflow-run', entrypointId: 'server', params: {} })).messages.find((m: any) => m.type === 'workflow-started').id;
  const studioId = (await post({ type: 'workflow-run', entrypointId: 'studio', params: {} })).messages.find((m: any) => m.type === 'workflow-started').id;
  const serverBId = (await post({ type: 'workflow-run', entrypointId: 'server', params: {} })).messages.find((m: any) => m.type === 'workflow-started').id;

  const [urlA, urlStudio, urlB] = await Promise.all([waitForUrl(serverAId), waitForUrl(studioId), waitForUrl(serverBId)]);
  expect(new Set([urlA, urlStudio, urlB]).size).toBe(3);

  const runningState = await readState();
  expect(runningState.running).toBe(true);
  expect(runningState.runningCount).toBe(3);
  expect(runningState.occupiedIds).toEqual(expect.arrayContaining([serverAId, studioId, serverBId]));
  expect(await (await fetch(urlA)).text()).toBe('server-ok');
  expect(await (await fetch(urlStudio)).text()).toBe('studio-ok');
  expect(await (await fetch(urlB)).text()).toBe('server-ok');

  const activityDir = path.join(dataDir, 'projects', project.id, 'entries', 'main', 'activity');
  await vi.waitFor(async () => {
    const files = (await readdir(activityDir)).filter(name => name.endsWith('.json'));
    const leases = await Promise.all(files.map(async name => JSON.parse(await readFile(path.join(activityDir, name), 'utf8'))));
    expect(leases.some(lease =>
      [serverAId, studioId, serverBId].every(id => lease.runs?.some((run: { id: string; status: string }) => run.id === id && run.status === 'running')),
    )).toBe(true);
  }, { timeout: 5_000, interval: 50 });

  await post({ type: 'workflow-stop', id: studioId });
  await vi.waitFor(async () => {
    await expect(fetch(urlStudio)).rejects.toThrow();
  }, { timeout: 5_000, interval: 50 });

  const afterStopOne = await readState();
  expect(afterStopOne.running).toBe(true);
  expect(afterStopOne.runningCount).toBe(2);
  expect(afterStopOne.occupiedIds).toEqual(expect.arrayContaining([serverAId, serverBId]));
  expect(afterStopOne.occupiedIds).not.toContain(studioId);
  expect(await (await fetch(urlA)).text()).toBe('server-ok');
  expect(await (await fetch(urlB)).text()).toBe('server-ok');

  await post({ type: 'workflow-stop' });
  await app.projectController!.idle();

  const allStopped = await readState();
  expect(allStopped.running).toBe(false);
  expect(allStopped.runningCount).toBe(0);
  expect(allStopped.occupiedIds).toEqual([]);
  await vi.waitFor(async () => {
    await expect(fetch(urlA)).rejects.toThrow();
    await expect(fetch(urlB)).rejects.toThrow();
  }, { timeout: 5_000, interval: 50 });
}, 30_000);
