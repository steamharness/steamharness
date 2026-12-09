import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildStudioNode as build } from '../scripts/node-extension-build.mjs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createAssistantDependencyFixture } from './assistant-dependency-fixture.mjs';

const compiled = await build({ entryPoints: ['extensions/studio-workstation/src/workflow-runtime-node.ts'], bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false });
const require = createRequire(import.meta.url);

test('new projects and Workflow drafts register once with the connected project account, not offline', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-allocation-account-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const allocationRuntime = await build({ entryPoints: ['extensions/studio-workstation/src/workflow-runtime-node.ts'], bundle: true,
    platform: 'node', format: 'cjs', external: ['vscode'], write: false,
    plugins: [{ name: 'template-allocation-fixture', setup(build) {
      build.onLoad({ filter: /project-create-node\.ts$/ }, () => ({ contents: `
        export const defaultProjectParentDirectory = () => '/projects';
        export const installProjectDependencies = async () => {};
        export const installBundledProjectDependencies = async () => false;
        export const installedProjectFormat = async () => 'download';
        const create = async (input, signal, allocate) => {
          signal.throwIfAborted(); const project = { ...input, id: '', projectType: 'workflow', directory: input.parentDirectory };
          if (allocate) try { project.id = await allocate({ name: 'Created', entries:[{entryId:'main',type:'workflow',name:'Created',root:'.',entry:'index.ts'}],defaultEntry:'main',projectInfo:{platformSupport:{mode:'agnostic'}} }); }
          catch (error) { project.idAllocationError = error.message; }
          return project;
        }; export const projectTemplatesRuntime = () => ({ create, createRunDraft: create });` }));
    } }] });
  const assigned = '784af2d9-240a-45d1-a659-452a21867934', requests = []; let connection, afterPost;
  const account = { platform: true, getConnection: () => connection, onDidChange: () => ({ dispose() {} }), connect: () => assert.fail('Do not initiate login on creation') };
  const module = { exports: {} };
  const disposable = { dispose() {} };
  const vscode = { env: { language: 'en', uiKind: 1 }, UIKind: { Desktop: 1 },
    Uri: { joinPath: (base, part) => ({ fsPath: path.join(base.fsPath, part) }) }, window: { registerWebviewViewProvider: () => disposable },
    workspace: { onDidChangeConfiguration: () => disposable, isTrusted: true, getConfiguration: () => ({ get: () => '', inspect: () => ({ defaultValue: 'auto' }) }) } };
  runInNewContext(allocationRuntime.outputFiles[0].text, { module, exports: module.exports, require: name => name === 'vscode' ? vscode : require(name),
    process, AbortController, AbortSignal, URL, Buffer, setTimeout, clearTimeout, queueMicrotask,
    fetch: async (url, init) => { const body = JSON.parse(init.body); requests.push({ url, body, method: init.method }); afterPost?.();
      return Response.json({ errCode: 0, data: { projectId: assigned, defaultEntry: body.defaultEntry, entries: body.entries } }); },
  });
  const runtime = module.exports.createProjectRuntime({ extensionUri: { fsPath: directory }, globalStorageUri: { fsPath: directory }, subscriptions: [] }, account); t.after(() => runtime.dispose());
  const input = { name: 'Created', templateId: 'workflow-starter', parentDirectory: directory };
  assert.equal((await runtime.createProject(input)).id, '');
  assert.equal((await runtime.createRunDraft(input)).id, ''); assert.deepEqual(requests, []);
  connection = { serverUrl: 'http://127.0.0.1:7126', accessToken: 'test' };
  assert.equal((await runtime.createProject(input)).id, assigned); assert.equal((await runtime.createRunDraft(input)).id, assigned);
  assert.equal(requests.length, 2); assert.ok(requests.every(r => r.method === 'POST' && r.url.endsWith('/api/projects') && r.body.visibility === 'private' && !('projectId' in r.body)));
  afterPost = () => { connection = undefined; };
  const changed = await runtime.createProject(input); assert.equal(changed.id, ''); assert.match(changed.idAllocationError, /was not written/);
  assert.equal(requests.length, 3);
  const cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(runtime.createProject(input, cancelled.signal), /abort/i);
});

// The built-in projects live in the monorepo, so the extension resolves the
// assistant sources from the repository root rather than a vendored checkout.
test('an installed extension symlink uses monorepo dependencies with tools scoped to the opened folder', async t => {
  const source = await createAssistantDependencyFixture(); t.after(source.dispose);
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-assistant-runtime-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const studio = path.join(directory, 'studio');
  const extension = path.join(studio, 'extensions/studio-workstation');
  const template = path.join(extension, 'dist/developer-assistant');
  await mkdir(template, { recursive: true });
  const manifest = { id: 'a3aca697-b086-459b-84e4-d357ad2d9fb2', type: 'module', version: "0.1.0",  defaultEntry: 'main', entries: [
    { entryId: 'main', name: 'Assistant', type: 'bot', root: '.', entry: 'index.ts' },
    { entryId: 'studio-control', name: 'Studio Control', type: 'workflow', root: 'studio-control', entry: 'index.ts' },
  ]  };
  await writeProjectFixture(path.join(template, 'package.json'), JSON.stringify({ ...manifest, testInspectionError: 'Workflow "Project Assistant" script validation failed.' }));
  await writeFile(path.join(template, 'index.ts'), 'export const executor = steamharness.defineExecutor({});');
  const controlTemplate = path.join(template, 'studio-control');
  await mkdir(controlTemplate,{recursive:true});
  await writeFile(path.join(controlTemplate, 'index.ts'), 'export const executor = steamharness.defineExecutor({});');
  const linked = path.join(directory, 'vscode/extensions/studio-workstation');
  await mkdir(path.dirname(linked), { recursive: true });
  await symlink(extension, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const storage = path.join(directory, 'storage');
  const holder = { owner: 'local', runs: storage, prepare() {} };
  const workdir = path.join(directory, 'opened'); await mkdir(workdir);
  const target = { uri: pathToFileURL(workdir).href, folderPath: workdir, name: 'Opened folder' };
  const disposable = { dispose() {} };
  const vscode = {
    env: { language: 'en', appName: 'Studio', uiKind: 1 }, UIKind: { Desktop: 1 }, version: '1.140.0', extensions: { all: [] },
    Uri: { file: filename => ({ toString: () => pathToFileURL(filename).href }), joinPath: (base, part) => ({ fsPath: path.join(base.fsPath, part) }) },
    workspace: { onDidChangeConfiguration: () => disposable, isTrusted: true, workspaceFolders: [{ uri: { scheme: 'file', fsPath: workdir, toString: () => target.uri }, name: target.name }], getConfiguration: () => ({ get: () => '', inspect: () => ({ defaultValue: 'auto' }) }) },
    window: { activeColorTheme: { kind: 2 }, registerWebviewViewProvider: () => disposable }, ColorThemeKind: { Light: 1, HighContrastLight: 4 },
  };
  const module = { exports: {} };
  runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports,
    require: name => name === 'vscode' ? vscode : require(name),
    process: { ...process, env: { ...process.env, STUDIO_STEAMHARNESS_SOURCE: source.root } },
    AbortController, AbortSignal, URL, Buffer, setTimeout, clearTimeout, queueMicrotask,
  });
  const runtime = module.exports.createProjectRuntime({ extensionUri: { fsPath: linked }, globalStorageUri: { fsPath: storage }, subscriptions: [] },
    { workspace: () => holder, getConnection: () => undefined, onDidChange: () => disposable });
  t.after(() => runtime.dispose());
  const failed = await runtime.inspectAssistant(target, [target]);
  assert.equal(failed.projects.length, 0); assert.match(failed.errors[0], /script validation failed/);
  const apps = path.join(storage, 'projects', manifest.id, 'builds');
  const [failedApp] = await readdir(apps);
  await writeProjectFixture(path.join(template, 'package.json'), JSON.stringify({ ...manifest, testInspectionExit: true }));
  await assert.rejects(runtime.inspectAssistant(target, [target]), /Fixture inspection failed/);
  await writeProjectFixture(path.join(template, 'package.json'), JSON.stringify(manifest));
  const inspection = await runtime.inspectAssistant(target, [target]);
  assert.equal(inspection.projects.length, 2);
  const assistant = inspection.projects[0];
  assert.notEqual(assistant.folderPath, path.join(apps, failedApp), 'Retry must prepare the updated template after a failed inspection.');
  assert.equal(JSON.parse(await readFile(path.join(apps, failedApp, 'package.json'), 'utf8')).testInspectionError,
    'Workflow "Project Assistant" script validation failed.', 'Existing cached applications remain immutable.');
  assert.equal(assistant.id, 'a3aca697-b086-459b-84e4-d357ad2d9fb2');
  assert.equal(assistant.assistant.standalone, true);
  assert.equal(assistant.assistant.workdir, workdir);
  assert.notEqual(assistant.folderPath, workdir, 'The opened folder must never supply the assistant executor.');
  const session = await runtime.start(assistant, 'assistant');
  t.after(() => session.close());
  await assert.rejects(stat(path.join(workdir, 'node_modules')), { code: 'ENOENT' }, 'The Assistant must start before the new project has installed dependencies.');
  assert.equal(session.ready.project.id, assistant.id);
  const configuration = JSON.parse(await readFile(path.join(source.projectDir, 'assistant.json'), 'utf8'));
  assert.equal(configuration.assistant.workdir, workdir);
  assert.equal(configuration.assistant.storageScope, undefined, 'An actual workspace must keep its own history.');
  assert.equal(configuration.assistant.roots[0].uri, target.uri);
  assert.equal(configuration.studioControl.hasToken, true);
  assert.equal(configuration.studioControl.mcpServer.id, 'workflow-studio');
  assert.deepEqual(configuration.studioControl.mcpServer.inheritEnvironment,
    ['STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL', 'STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN']);
  const command = configuration.studioControl.mcpServer.command;
  assert.equal(command[2], 'mcp');
  assert.equal(command[3], assistant.folderPath);
  assert.deepEqual(command.slice(4, 6), ['--entry', 'studio-control']);
  assert.equal(JSON.parse(await readFile(path.join(command[3], 'steamharness.json'), 'utf8')).id, assistant.id);
  assert.equal(await readFile(path.join(command[3], 'studio-control/index.ts'), 'utf8'), await readFile(path.join(controlTemplate, 'index.ts'), 'utf8'));
  assert.equal((await readdir(storage)).includes('workflow'), false);
  const control = inspection.projects.find(project => project.entryId === 'studio-control');
  const controlSession = await runtime.start(control, 'assistant');
  assert.equal(new URL(controlSession.ready.url).origin, new URL(session.ready.url).origin);
  assert.equal(new URL(controlSession.ready.url).pathname, '/entries/studio-control/');
  await controlSession.close();
  const controlState = await fetch(new URL('/studio-control-state', session.ready.url));
  assert.equal(controlState.status, 200);
  assert.equal((await controlState.json()).value.workdir, workdir);
  await session.close();
  await assert.rejects(fetch(configuration.studioControl.bridgeUrl, { signal: AbortSignal.timeout(2_000) }));
  // Opening the default conversation first must still initialize control for the shared host.
  const imported = path.join(workdir, 'assistant');
  await cp(template, imported, { recursive: true });
  await symlink(path.join(source.projectDir, 'node_modules'), path.join(imported, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const ordinary = await runtime.start({ ...assistant, folderPath: imported, assistant: undefined }, 'editor');
  t.after(() => ordinary.close());
  const direct = await runtime.start({ ...control, folderPath: imported, assistant: undefined }, 'editor');
  assert.equal(new URL(direct.ready.url).origin, new URL(ordinary.ready.url).origin);
  await ordinary.close();
  t.after(() => direct.close());
  const directState = await fetch(new URL('/studio-control-state', direct.ready.url));
  assert.equal((await directState.json()).value.workdir, imported);
  const directConfiguration = JSON.parse(await readFile(path.join(source.projectDir, 'assistant.json'), 'utf8'));
  assert.equal(directConfiguration.studioControl.hasToken, true);
  assert.equal(directConfiguration.studioControl.mcpServer.command[3], imported);
  assert.deepEqual(directConfiguration.studioControl.mcpServer.command.slice(4, 6), ['--entry', 'studio-control']);
  await direct.close();
  await assert.rejects(fetch(directConfiguration.studioControl.bridgeUrl, { signal: AbortSignal.timeout(2_000) }));
  vscode.workspace.workspaceFolders = [];
  await assert.rejects(runtime.inspectAssistant(target, [target]), /workspace is no longer available/);
  await assert.rejects(runtime.start(assistant, 'assistant'), /workspace is no longer available/);
  vscode.workspace.isTrusted = false;
  await assert.rejects(runtime.inspectAssistant(target, [target]), /Trust the current workspace/);
});
