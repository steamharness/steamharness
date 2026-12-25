import { offlineModel } from "./offline-model";
import { testDataDirectory } from './test-data-directory';
import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import { runtimeStorageService } from './runtime-storage-service';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { inspectWebProject } from '../web/assistant-project';
import { parseHostConfiguration } from '../web/host-config';
import { createWebRuntime } from '../web/runtime';
import { runtimeDataDirectory } from '../web/project-data-directory';
import { startEntryWebServer as startWebServer } from './web-test-storage';
import type { Project, Runtime } from '../web/workflow-types';
import { resolveHarnessRoot } from './harness-source';

const temporary: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporary.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
  vi.unstubAllEnvs();
});

it('loads the dedicated assistant declaration instead of the workspace executor', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'web-assistant-')); temporary.push(directory);
  const workdir = path.join(directory, 'workspace');
  const assistantProjectDir = path.join(directory, 'assistant');
  await mkdir(workdir);
  await mkdir(assistantProjectDir);
  await writeProjectFixture(path.join(assistantProjectDir,'package.json'),JSON.stringify({id:'364764e9-ef0e-4e86-9e56-77d0410e1723',name:'Assistant',version: "0.1.0", defaultEntry:'main',entries:[{entryId:'main',name:'Main',type:'bot',root:'.',entry:'index.ts'}]}));
  await writeFile(path.join(assistantProjectDir,'index.ts'),'export {};');
  await writeFile(path.join(workdir, 'result.txt'), 'Independent workspace result');
  await writeFile(path.join(assistantProjectDir, 'result.txt'), 'Assistant installation file');
  const assistant = { standalone: true, workdir, roots: [{ uri: 'file:///workspace', folderPath: workdir, name: 'Assistant' }] };
  const host = parseHostConfiguration({ type: 'configure', surface: 'assistant', assistant, assistantProjectDir });
  const storeTools = ['search_store_projects', 'get_store_project', 'get_store_status', 'download_store_project', 'update_store_project', 'publish_store_project']
    .map(name => ({ name: `workflow-studio_${name}` }));
  const descriptor: Project = {entryId:"main",aggregateName:"Test aggregate",defaultEntry:"main",entryRoot:assistantProjectDir,entries:[{entryId:"main",name:"Main",type:'bot',root:".",entry:"index.ts"}], id: '364764e9-ef0e-4e86-9e56-77d0410e1723', uri: '', folderPath: assistantProjectDir, name: 'steamharness assistant', projectType: 'bot',
    fields: [{ name: 'permissionPolicy', type: 'string', defaultValue: 'auto' }], entrypoints: [],
    tools: [{ name: 'skill' }, { name: 'read' }, ...storeTools, { name: 'workflow-desktop_open_project' },
      { name: 'workflow-studio_studio_state' }, { name: 'workflow-studio_get_entries' }, { name: 'workflow-studio_create_local_project' }, { name: 'workflow-studio_import_local_project' }, { name: 'workflow-studio_get_diagnostics' }, { name: 'workflow-studio_get_kanban_diagnostics' }, { name: 'workflow-studio_open_file' },
      { name: 'workflow-studio_set_theme' }, { name: 'workflow-studio_open_terminal' }, { name: 'workflow-studio_show_view' }, { name: 'unregistered_control' }],
  };
  const runtime = { available: true, inspect: vi.fn(async () => ({ projects: [descriptor], errors: [] })), dispose: vi.fn() } as unknown as Runtime;
  const result = await inspectWebProject(runtime, workdir, host);
  expect(runtime.inspect).toHaveBeenCalledWith([assistantProjectDir]);
  expect(result.assistantProtocolVersion).toBe(1);
  expect(result.projects[0]).toMatchObject({ id: '364764e9-ef0e-4e86-9e56-77d0410e1723', folderPath: assistantProjectDir, assistant, requiresLogin: false,
    fields: [{ name: 'permissionPolicy', defaultValue: 'auto' }], tools: [{ name: 'skill' }, { name: 'read' }, ...storeTools,
      { name: 'workflow-studio_studio_state' }, { name: 'workflow-studio_get_entries' }, { name: 'workflow-studio_create_local_project' }, { name: 'workflow-studio_import_local_project' }, { name: 'workflow-studio_get_diagnostics' }, { name: 'workflow-studio_get_kanban_diagnostics' }, { name: 'workflow-studio_open_file' },
      { name: 'workflow-studio_set_theme' }, { name: 'workflow-studio_open_terminal' }, { name: 'workflow-studio_show_view' }],
  });
  expect(() => parseHostConfiguration({ type: 'configure', surface: 'assistant', assistant })).toThrow('dedicated assistant');
  expect(() => parseHostConfiguration({ type: 'configure', surface: 'editor', assistant, assistantProjectDir })).toThrow();
  expect(() => parseHostConfiguration({ type: 'configure', surface: 'assistant', assistant, assistantProjectDir: 'relative' })).toThrow();
  expect(() => parseHostConfiguration({ type: 'configure', surface: 'assistant', assistant: { ...assistant, standalone: 'true' }, assistantProjectDir })).toThrow('Invalid assistant workspace');

  vi.stubEnv('STEAMHARNESS_CLI_AUTH_DIR', path.join(directory, 'auth'));
  vi.stubEnv('STEAMHARNESS_SERVER_URL', ''); vi.stubEnv('STEAMHARNESS_SERVER_ADMIN_KEY', '');
  const dataDir = path.join(testDataDirectory(directory));
  const previousKey = createHash('sha256').update(`assistant:${workdir}`).digest('hex').slice(0, 24);
  await mkdir(path.join(dataDir, previousKey), { recursive: true });
  await writeFile(path.join(dataDir, previousKey, 'conversations.json'), JSON.stringify({ activeId: 'old-pi-session', sessions: [{ id: 'old-pi-session', title: 'Old project executor', messages: [], parameterValues: { apiKey: 'old-project-field' } }] }));
  const app = await startWebServer({ projectDir: assistantProjectDir, dataDir, runtime, host });
  try {
    expect(app.project.id).toBe('364764e9-ef0e-4e86-9e56-77d0410e1723');
    expect(app.controller!.activeId).not.toBe('old-pi-session');
    expect(app.controller!.current.parameterValues ?? {}).not.toHaveProperty('apiKey');
    app.controller!.current.messages.push({ id: 'assistant-file-message', role: 'assistant', content: '', items: [{
      metadata: { kind: 'agent-part', partType: 'tool' },
      content: { status: 'success', tool: 'workflow-ui_present_card', output: { action: 'upsert', cardId: 'assistant-file', kind: 'file', target: { source: 'current', filePath: 'result.txt' } } },
    }] });
    const preview = await fetch(new URL('/api/message', app.url), {
      method: 'POST', headers: { Authorization: `Bearer ${new URL(app.url).hash.slice('#session='.length)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'resource', messageId: 'assistant-file-message', cardId: 'assistant-file' }),
    });
    expect(preview.ok).toBe(true);
    const result = await preview.json();
    expect(result).toMatchObject({ messages: [{ type: 'resource-preview', card: { kind: 'file' } }] });
    const content = await fetch(new URL('/api/message', app.url), {
      method: 'POST', headers: { Authorization: `Bearer ${new URL(app.url).hash.slice('#session='.length)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'resource-data', id: result.messages[0].id }),
    });
    expect(await content.json()).toMatchObject({ messages: [{ data: { content: 'Independent workspace result' } }] });
  } finally { await app.close(); }
});

it('only accepts the project-stable assistant scope for a dedicated managed build', () => {
  const home = path.resolve('projects/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  const folderPath = path.join(home, 'builds', 'a'.repeat(24), 'project');
  const workdir = path.resolve('a-real-workspace');
  const root = (folderPath: string) => ({ uri: `file:///${path.basename(folderPath)}`, folderPath, name: 'Workspace' });
  const host = { type: 'configure', surface: 'assistant', assistantProjectDir: folderPath,
    assistant: { standalone: true, workdir: home, roots: [root(home)], storageScope: 'managed-project' } };
  expect(parseHostConfiguration(host).assistant?.storageScope).toBe('managed-project');
  expect(() => parseHostConfiguration({ ...host, assistant: { ...host.assistant, workdir, roots: [root(workdir)] } })).toThrow('Invalid managed project storage scope');
  expect(() => parseHostConfiguration({ ...host, assistant: { ...host.assistant, roots: [root(home), root(workdir)] } })).toThrow('Invalid managed project storage scope');
});

it('runs assistant skills locally, isolates workspaces and preserves independent AI authentication', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'web-assistant-runtime-')); temporary.push(directory);
  const workdir = path.join(directory, 'workspace');
  const runtimeProjectDir = path.join(directory, 'assistant-runtime');
  const assistantProjectDir = path.join(directory, 'assistant');
  await mkdir(workdir);
  await mkdir(path.join(runtimeProjectDir, 'node_modules'), { recursive: true });
  await mkdir(path.join(assistantProjectDir, 'skills', 'fixture-skill'), { recursive: true });
  const harnessRoot = await resolveHarnessRoot();
  const harnessVersion = JSON.parse(await readFile(path.join(harnessRoot, 'package.json'), 'utf8')).version;
  await symlink(harnessRoot, path.join(runtimeProjectDir, 'node_modules/steamharness'), process.platform === 'win32' ? 'junction' : 'dir');
  vi.spyOn(os,'homedir').mockReturnValue(directory);
  const manifest = { name:'runtime-fixture', id: '364764e9-ef0e-4e86-9e56-77d0410e1723', type: 'module', devDependencies: { 'steamharness': harnessVersion }, version: "0.1.0",  defaultEntry: 'main', entries: [{entryId:'main',name:'Main',type:'bot',root:'.',entry:'index.ts'}] };
  await writeProjectFixture(path.join(runtimeProjectDir, 'package.json'), JSON.stringify({ ...manifest, name: 'Assistant runtime' }));
  await writeProjectFixture(path.join(assistantProjectDir, 'package.json'), JSON.stringify({ ...manifest, name: 'Dedicated assistant' }));
  await writeFile(path.join(workdir, 'index.ts'), 'throw new Error("The workspace executor must not run.");');
  await writeFile(path.join(workdir, 'user.txt'), 'Independent workspace contents');
  await writeFile(path.join(assistantProjectDir, 'skills/fixture-skill/SKILL.md'), '---\nname: fixture-skill\ndescription: Assistant skill fixture\n---\nRead the independent workspace.\n');
  await writeFile(path.join(assistantProjectDir, 'index.ts'), `
    import path from 'node:path';
    import { readFile } from 'node:fs/promises';
    const flow = steamharness.defineProject({ name: 'assistant-tools', async run(_input, context) {
      const tools = await steamharness.createSkillTools({ directories: [path.join(import.meta.dirname, 'skills')] });
      const skill = tools.find(tool => tool.name === 'skill');
      const listed = await skill.execute('list', { action: 'list' });
      const read = await skill.execute('read', { action: 'read', skill: 'fixture-skill' });
      const workdir = process.env.STEAMHARNESS_DEVELOPER_ASSISTANT_WORKDIR;
      const manifestPath = process.env.STEAMHARNESS_DEVELOPER_ASSISTANT_WORKSPACE_MANIFEST;
      const workspace = JSON.parse(await readFile(manifestPath, 'utf8'));
      const text = await readFile(path.join(workdir, 'user.txt'), 'utf8');
      return { errCode: 0, errMessage: '', host: process.env.STEAMHARNESS_DEVELOPER_ASSISTANT_HOST,
        listed: JSON.parse(listed.content[0].text), read: JSON.parse(read.content[0].text),
        text, workspace, manifestPath, workdir, cwd: process.cwd(), inputWorkdir: _input.workdir,
        projectAccount: process.env.STEAMHARNESS_SERVER_ADMIN_KEY === 'assistant-project-fixture',
        aiAccount: process.env.STEAMHARNESS_AI_API_KEY === 'assistant-ai-fixture' };
    } });
    export const executor = steamharness.defineBot({ engine: "agent", agent: { tools: [] }, tools: [{ name: 'skill', enabled: true, autoApprove: true }], async prepareInput(input, context) { return { ...input, prompt: JSON.stringify(await flow.run(input, context)) }; } });
  `);
  const storageService = runtimeStorageService();
  const server = createServer(async (request, response) => {
    if (await storageService.handle(request, response)) return;
    request.resume(); response.writeHead(404); response.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const connection = { serverUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, accessToken: 'assistant-project-fixture',
    aiServerUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, aiAccessToken: 'assistant-ai-fixture' };
  const model = await offlineModel(body => String(body.messages.filter((message: any) => message.role === "user").at(-1)?.content ?? ""));
  const account = 'a'.repeat(64);
  const storageDir = path.join(directory, '.steamharness', 'accounts', account);
  vi.stubEnv('HOME', directory); vi.stubEnv('USERPROFILE', directory);
  const runtime = createWebRuntime(runtimeProjectDir, storageDir, () => connection, { accountKey: account, userSettings: () => model.settings });
  try {
    const inspection = await runtime.inspect([assistantProjectDir]);
    expect(inspection.errors).toEqual([]);
    expect((inspection.projects[0] as unknown as { runtime: { harnessPath: string } }).runtime.harnessPath).toBe(path.join(harnessRoot, 'dist', 'index.js'));
    const project: Project = { ...inspection.projects[0], conversation: undefined, uri: '', assistant: { standalone: true, workdir, roots: [{ uri: 'file:///workspace', folderPath: workdir, name: 'Assistant' }] } };
    const report = await runtime.run({ project, conversationId: 'assistant-test', runId: 'assistant-test', args: [] }, () => {});
    expect(report.status, JSON.stringify(report)).toBe('success');
    const answer = JSON.parse(String(report.output?.items?.find(item => item.id === 'agent-answer')?.content));
    expect(path.dirname(path.dirname(answer.manifestPath))).toBe(runtimeDataDirectory(storageDir, project));
    await expect(readFile(answer.manifestPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(answer).toMatchObject({ host: 'vscode', text: 'Independent workspace contents',
      projectAccount: true, aiAccount: true,
      listed: { skills: [expect.objectContaining({ name: 'fixture-skill' })] },
      read: { skill: 'fixture-skill', content: expect.stringContaining('Read the independent workspace.') },
      workspace: { primaryTarget: { kind: 'folder', folderId: 'file:///workspace' }, roots: [expect.objectContaining({ rootPath: workdir, role: 'primary' })] },
    });
    const secondWorkdir = path.join(directory, 'second-workspace'); await mkdir(secondWorkdir);
    await writeFile(path.join(secondWorkdir, 'user.txt'), 'Second workspace preference');
    const second: Project = { ...project, assistant: { workdir: secondWorkdir, roots: [{ uri: 'file:///second-workspace', folderPath: secondWorkdir, name: 'Second workspace' }] } };
    const secondReport = await runtime.run({ project: second, conversationId: 'assistant-test', runId: 'second-workspace', args: [] }, () => {});
    expect(secondReport.status).toBe('success');
    expect(JSON.parse(String(secondReport.output?.items?.find(item => item.id === 'agent-answer')?.content))).toMatchObject({ text: 'Second workspace preference' });
    const resumed = await runtime.run({ project, conversationId: 'assistant-test', runId: 'first-workspace-again', args: [] }, () => {});
    expect(resumed.status).toBe('success');
    expect(JSON.parse(String(resumed.output?.items?.find(item => item.id === 'agent-answer')?.content))).toMatchObject({ text: 'Independent workspace contents' });

    const selectedFolder = path.join(directory, 'selected-folder'); await mkdir(selectedFolder);
    await writeFile(path.join(selectedFolder, 'user.txt'), 'Selected folder contents');
    const selectedReport = await runtime.run({ project, conversationId: 'assistant-selected-folder', runId: 'assistant-selected-folder', args: [], workdir: selectedFolder }, () => {});
    expect(selectedReport.status, JSON.stringify(selectedReport)).toBe('success');
    const selectedAnswer = JSON.parse(String(selectedReport.output?.items?.find(item => item.id === 'agent-answer')?.content));
    expect(selectedAnswer).toMatchObject({
      text: 'Selected folder contents',
      workdir: selectedFolder,
      inputWorkdir: selectedFolder,
      workspace: {
        primaryTarget: { kind: 'folder' },
        roots: [{ name: 'selected-folder', rootPath: selectedFolder, role: 'primary', depth: 0 }],
      },
    });
    expect(await realpath(selectedAnswer.cwd)).toBe(await realpath(selectedFolder));
  } finally {
    runtime.dispose(); await model.close();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  }
}, 45_000);
