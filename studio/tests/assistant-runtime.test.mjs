import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildStudioNode as build } from '../scripts/node-extension-build.mjs';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createAssistantDependencyFixture } from './assistant-dependency-fixture.mjs';

const compiled = await build({ entryPoints: ['extensions/studio-workstation/src/workflow-runtime-node.ts'], bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false });
const require = createRequire(import.meta.url);

test('a packaged host recovers all built-ins after the shared runtime is temporarily unavailable', async t => {
  const source = await createAssistantDependencyFixture();
  let runtime;
  t.after(async () => { runtime?.dispose(); await source.dispose(); });
  const app = path.join(source.root, 'installed', 'resources', 'app');
  const extension = path.join(app, 'extensions', 'studio-workstation');
  const storage = path.join(source.root, 'account');
  const holder = { owner: 'local', runs: storage, prepare() {} };
  const im = path.join(extension, 'dist/builtin-im');
  const ids = ['a3aca697-b086-459b-84e4-d357ad2d9fb2', '6cbe3c24-2707-4f31-a553-94edbe866eb1', '0eb4ee58-ca05-40ba-9442-e6cc25afaf71'];
  const bundle = await build({ stdin: { contents: `
    export { createProjectRuntime } from './extensions/studio-workstation/src/workflow-runtime-node';
    export { sealProjectRelease } from '../shared/project-manifest/release-node';`, resolveDir: process.cwd() },
    define: { __STEAMHARNESS_STUDIO_PACKAGED__: 'true' }, bundle: true, format: 'cjs', external: ['vscode'], write: false });
  let registered = true;
  const disposable = { dispose() {} }, module = { exports: {} };
  const vscode = {
    env: { language: 'en', uiKind: 1 }, UIKind: { Desktop: 1 },
    Uri: { joinPath: (base, part) => ({ fsPath: path.join(base.fsPath, part) }) },
    workspace: { onDidChangeConfiguration: () => disposable, isTrusted: true, getConfiguration: () => ({ get: () => '' }) },
    commands: { registerCommand: () => disposable, async executeCommand(id) {
      if (id !== 'studio.internalListAdditionalBuiltinProjects') return;
      if (!registered) throw new Error('Still activating');
      return [{ directory: im, projectId: ids[2] }];
    } },
    window: { registerWebviewViewProvider: () => disposable },
  };
  runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, require: name => name === 'vscode' ? vscode : require(name),
    process: { ...process, env: { ...process.env, STUDIO_STEAMHARNESS_SOURCE: source.root } },
    structuredClone, fetch, AbortController, AbortSignal, URL, Buffer, TextDecoder, setTimeout, clearTimeout, queueMicrotask });
  const entry = { entryId: 'main', root: 'entries/main', entry: 'index.mjs', structure: 'entries/main/structure.json' };
  for (const [i, folder] of ['developer-assistant/project', 'analysis', 'builtin-im'].entries()) {
    const dir = path.join(extension, 'dist', folder), id = ids[i];
    await mkdir(path.join(dir, entry.root), { recursive: true });
    for (const [file, value] of Object.entries({
      'steamharness.json': { id, name: 'Builtin', version: '1.0.0', defaultEntry: 'main', entries: [{ entryId: 'main', root: entry.root }] },
      'package.json': { name: 'builtin', devDependencies: { steamharness: '2.3.4', '@steamharness/cli': '1.2.3' } },
      'entries/main/steamharness.json': { name: 'Main', type: 'workflow', entry: entry.entry },
      [entry.structure]: { version: 1, report: { projectId: id, entryId: 'main', entryName: 'Main', projectType: 'workflow', diagnostics: { violations: [] } }, scripts: { definedNodes: [], violations: [] } },
    })) await writeFile(path.join(dir, file), JSON.stringify(value));
    await writeFile(path.join(dir, entry.root, entry.entry), 'export {};');
    module.exports.sealProjectRelease(dir, { kind: 'steamharness.project.release', version: 1, projectId: id, projectVersion: '1.0.0',
      buildId: '1'.repeat(64), inputHash: '2'.repeat(64), entries: [entry] });
  }
  runtime = module.exports.createProjectRuntime({ extensionUri: { fsPath: extension }, globalStorageUri: { fsPath: storage }, subscriptions: [] },
    { platform: true, workspace: () => holder, getConnection: () => undefined, onDidChange: () => disposable });
  const first = await runtime.listBuiltinProjectDirectories();
  assert.equal(first.directories.length, 0, 'the packaged app must not borrow source dependencies');
  assert.equal(first.incomplete, true);
  await cp(source.projectDir, path.join(app, 'vendor/developer-assistant'), { recursive: true });
  registered = false;
  const partial = await runtime.listBuiltinProjectDirectories();
  assert.equal(partial.directories.length, 2);
  assert.equal(partial.incomplete, true, 'the additional provider is not registered yet');
  registered = true;
  const ready = await runtime.listBuiltinProjectDirectories();
  assert.equal(ready.incomplete, false);
  assert.equal(ready.pending, false);
  assert.deepEqual(await Promise.all(ready.directories.map(async dir => JSON.parse(await readFile(path.join(dir, 'steamharness.json'))).id)), ids);
});

test('new projects are local with or without a platform account', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-allocation-account-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const allocationRuntime = await build({ entryPoints: ['extensions/studio-workstation/src/workflow-runtime-node.ts'], bundle: true,
    platform: 'node', format: 'cjs', external: ['vscode'], write: false,
    plugins: [{ name: 'template-allocation-fixture', setup(build) {
      build.onLoad({ filter: /project-create-node\.ts$/ }, () => ({ contents: `
        export const defaultProjectParentDirectory = () => '/projects';
        export const installProjectDependencies = async () => {};
        export const installBundledProjectDependencies = async () => false;
        export const reidentifyInstalledProject = async () => {};
        export const installedProjectFormat = async () => 'download';
        const create = async (input, signal, allocate) => {
          signal.throwIfAborted();
          if (allocate) throw new Error('unexpected network allocator');
          return { ...input, id: require('node:crypto').randomUUID(), projectType: 'workflow', directory: input.parentDirectory };
        }; export const projectTemplatesRuntime = () => ({ create });` }));
    } }] });
  const requests = []; let connection;
  const account = { platform: true, getConnection: () => connection, onDidChange: () => ({ dispose() {} }), connect: () => assert.fail('Do not initiate login on creation') };
  const module = { exports: {} };
  const disposable = { dispose() {} };
  const vscode = { env: { language: 'en', uiKind: 1 }, UIKind: { Desktop: 1 },
    commands: { registerCommand: () => disposable },
    Uri: { joinPath: (base, part) => ({ fsPath: path.join(base.fsPath, part) }) }, window: { registerWebviewViewProvider: () => disposable },
    workspace: { onDidChangeConfiguration: () => disposable, isTrusted: true, getConfiguration: () => ({ get: () => '', inspect: () => ({ defaultValue: 'auto' }) }) } };
  runInNewContext(allocationRuntime.outputFiles[0].text, { module, exports: module.exports, require: name => name === 'vscode' ? vscode : require(name),
    process, AbortController, AbortSignal, URL, Buffer, setTimeout, clearTimeout, queueMicrotask,
    fetch: async (url) => { requests.push(url); throw new Error('Unexpected network request'); },
  });
  const runtime = module.exports.createProjectRuntime({ extensionUri: { fsPath: directory }, globalStorageUri: { fsPath: directory }, subscriptions: [] }, account); t.after(() => runtime.dispose());
  const input = { name: 'Created', templateId: 'workflow-starter', parentDirectory: directory };
  const offline = (await runtime.createProject(input)).id;
  connection = { serverUrl: 'http://127.0.0.1:7126', accessToken: 'test' };
  const online = (await runtime.createProject(input)).id;
  assert.notEqual(offline, online);
  for (const id of [offline, online]) assert.match(id, /^[a-f0-9-]{36}$/);
  assert.deepEqual(requests, []);
  const cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(runtime.createProject(input, cancelled.signal), /abort/i);
});

// The built-in projects live in the monorepo, so the extension resolves the
// assistant sources from the repository root rather than a vendored checkout.
test('an installed extension symlink uses monorepo dependencies with tools scoped to the opened folder', async t => {
  const source = await createAssistantDependencyFixture();
  let directory, disposeRuntime, closeSession;
  t.after(async () => {
    try { await closeSession?.(); }
    finally {
      disposeRuntime?.();
      try { if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 5 }); }
      finally { await source.dispose(); }
    }
  });
  directory = await mkdtemp(path.join(tmpdir(), 'studio-assistant-runtime-'));
  const studio = path.join(directory, 'studio');
  const extension = path.join(studio, 'extensions/studio-workstation');
  const template = path.join(extension, 'dist/developer-assistant');
  await mkdir(template, { recursive: true });
  const manifest = { id: 'a3aca697-b086-459b-84e4-d357ad2d9fb2', type: 'module', version: "0.1.0",  defaultEntry: 'main', entries: [
    { entryId: 'main', name: 'Assistant', type: 'bot', root: '.', entry: 'index.ts' },
    { entryId: 'studio-control', name: 'Studio Control', type: 'workflow', root: 'studio-control', entry: 'index.ts' },
  ]  };
  await writeProjectFixture(path.join(template, 'package.json'), JSON.stringify({ ...manifest, testInspectionError: 'Workflow "steamharness assistant" script validation failed.' }));
  await writeFile(path.join(template, 'index.ts'), 'export const executor = steamharness.defineExecutor({});');
  const controlTemplate = path.join(template, 'studio-control');
  await mkdir(controlTemplate,{recursive:true});
  await writeFile(path.join(controlTemplate, 'index.ts'), 'export const executor = steamharness.defineExecutor({});');
  const linked = path.join(directory, 'vscode/extensions/studio-workstation');
  await mkdir(path.dirname(linked), { recursive: true });
  await symlink(extension, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const storage = path.join(directory, '.steamharness', 'accounts', 'local');
  const holder = { owner: 'local', runs: storage, prepare() {} };
  const workdir = path.join(directory, 'opened'); await mkdir(workdir);
  const target = { uri: pathToFileURL(workdir).href, folderPath: workdir, name: 'Opened folder' };
  const disposable = { dispose() {} };
  const vscode = {
    env: { language: 'en', appName: 'Studio', uiKind: 1 }, UIKind: { Desktop: 1 }, version: '1.140.0', extensions: { all: [] },
    Uri: { file: filename => ({ toString: () => pathToFileURL(filename).href }), joinPath: (base, part) => ({ fsPath: path.join(base.fsPath, part) }) },
    workspace: { onDidChangeConfiguration: () => disposable, isTrusted: true, workspaceFolders: [{ uri: { scheme: 'file', fsPath: workdir, toString: () => target.uri }, name: target.name }], getConfiguration: () => ({ get: () => '', inspect: () => ({ defaultValue: 'auto' }) }) },
    commands: { registerCommand: () => disposable },
    window: { activeColorTheme: { kind: 2 }, registerWebviewViewProvider: () => disposable }, ColorThemeKind: { Light: 1, HighContrastLight: 4 },
  };
  const module = { exports: {} };
  runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports,
    require: name => name === 'vscode' ? vscode : name === 'node:os' ? { ...require(name), homedir: () => directory } : require(name),
    process: { ...process, env: { ...process.env, STUDIO_STEAMHARNESS_SOURCE: source.root } },
    structuredClone, fetch, AbortController, AbortSignal, URL, Buffer, setTimeout, clearTimeout, queueMicrotask,
  });
  const runtime = module.exports.createProjectRuntime({ extensionUri: { fsPath: linked }, globalStorageUri: { fsPath: storage }, subscriptions: [] },
    { workspace: () => holder, getConnection: () => undefined, getUserAgentModelAttributes: () => undefined, onDidChange: () => disposable });
  disposeRuntime = () => runtime.dispose();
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
    'Workflow "steamharness assistant" script validation failed.', 'Existing cached applications remain immutable.');
  assert.equal(assistant.id, 'a3aca697-b086-459b-84e4-d357ad2d9fb2');
  assert.equal(assistant.assistant.standalone, true);
  assert.equal(assistant.assistant.workdir, workdir);
  assert.notEqual(assistant.folderPath, workdir, 'The opened folder must never supply the assistant executor.');
  const session = await runtime.start(assistant, 'assistant');
  closeSession = () => session.close();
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
  // A copy with the exact same ID is not a verified built-in.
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
  assert.doesNotMatch(await directState.text(), /"workdir"/);
  const directConfiguration = JSON.parse(await readFile(path.join(source.projectDir, 'assistant.json'), 'utf8'));
  assert.equal(directConfiguration.studioControl, undefined);
  await direct.close();
  vscode.workspace.workspaceFolders = [];
  await assert.rejects(runtime.inspectAssistant(target, [target]), /workspace is no longer available/);
  await assert.rejects(runtime.start(assistant, 'assistant'), /workspace is no longer available/);

  const canonical = await realpath(workdir);
  let trusted = false;
  const checks = [];
  vscode.commands.executeCommand = async (command, uri, interactive) => {
    assert.equal(command, 'studio.internalSidebarProjectTrust');
    assert.equal(uri, pathToFileURL(canonical).href);
    checks.push(interactive);
    return trusted;
  };
  const inspectTool = () => runtime.inspectAssistant(target, [target], undefined, 'workbench');
  await assert.rejects(inspectTool(), /Trust this project folder/);
  assert.deepEqual(checks, [true]);
  trusted = true;
  await assert.rejects(runtime.inspectAssistant(target, [target, { ...target, uri: 'file:///other' }], undefined, 'workbench'), /no longer available/);
  const tool = (await inspectTool()).projects[0];
  assert.equal(tool.assistant.workdir, canonical);
  assert.equal(tool.assistant.workspaceBound, true);
  assert.equal(tool.assistant.roots.length, 1);
  assert.equal(tool.folderPath, assistant.folderPath);
  await assert.rejects(runtime.start(structuredClone(tool), 'assistant'), /workspace is no longer available/);
  const side = await runtime.start(tool, 'assistant');
  closeSession = () => side.close();
  const toolConfig = JSON.parse(await readFile(path.join(source.projectDir, 'assistant.json'), 'utf8'));
  assert.equal(toolConfig.assistant.workdir, canonical);
  assert.equal(toolConfig.assistant.workspaceBound, true);
  const stateUrl = new URL('/studio-control-state', side.ready.url);
  assert.equal((await (await fetch(stateUrl)).json()).value.workdir, canonical);
  await assert.rejects(runtime.start(structuredClone(tool), 'assistant'), /workspace is no longer available/);
  trusted = false;
  assert.notEqual((await fetch(stateUrl)).status, 200);
  await assert.rejects(runtime.start(tool, 'assistant'), /Trust this project folder/);
  assert.equal(checks.filter(Boolean).length, 2, 'Rechecks never prompt for trust');
  runtime.recheckWorkbenchAssistants();
  await side.closed;

  const unbound = (await runtime.inspectAssistant(undefined, [], undefined, 'workbench')).projects[0];
  const independent = await runtime.start({ ...unbound, distribution: 'release' }, 'assistant');
  closeSession = () => independent.close();
  const home = path.join(storage, 'projects', manifest.id);
  const unboundConfig = JSON.parse(await readFile(path.join(source.projectDir, 'assistant.json'), 'utf8'));
  assert.equal(unboundConfig.assistant.workspaceBound, undefined);
  assert.equal(unboundConfig.assistant.storageScope, 'managed-project');
  assert.equal(unboundConfig.assistant.workdir, home);
  assert.equal((await (await fetch(new URL('/studio-control-state', independent.ready.url))).json()).value.workdir, await realpath(home));
  await independent.close();
  vscode.workspace.isTrusted = false;
  await assert.rejects(inspectTool(), /Trust the current workspace/);
  await assert.rejects(runtime.inspectAssistant(target, [target]), /Trust the current workspace/);
});
