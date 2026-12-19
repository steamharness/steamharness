import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, realpath } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { buildProjectTemplateBundle } from '../scripts/project-template-bundle.mjs';
import { IMPORTED_PROJECTS_KEY } from '../extensions/studio-workstation/src/projects.ts';

const require = createRequire(import.meta.url);
const compile = async entry => (await build({ entryPoints: [`extensions/studio-workstation/src/${entry}.ts`], bundle: true,
  platform: 'node', format: 'cjs', external: ['vscode'], write: false })).outputFiles[0].text;
const [hostCode, bridgeCode] = await Promise.all([compile('studio-control'), compile('studio-control-bridge')]);
function load(code, vscode = {}) {
  const module = { exports: {} };
  runInNewContext(code, { module, exports: module.exports, require: name => name === 'vscode' ? vscode : require(name),
    process, Buffer, AbortController, AbortSignal, TextDecoder, URL, URLSearchParams, setTimeout, clearTimeout });
  return module.exports;
}

async function fixture(t, services) {
  const root = await mkdtemp(path.join(tmpdir(), 'studio-control-host-')); t.after(() => rm(root, { recursive: true, force: true }));
  const workdir = path.join(root, 'workspace'), linked = path.join(root, 'linked'), outside = path.join(root, 'outside');
  for (const directory of [workdir, linked, outside]) { await mkdir(directory); await writeFile(path.join(directory, 'index.ts'), 'first\nsecond\n'); }
  await symlink(path.join(outside, 'index.ts'), path.join(workdir, 'leak.ts'));
  const parseUri = value => { const url = new URL(value); return { scheme: url.protocol.slice(0, -1), fsPath: decodeURIComponent(url.pathname), path: url.pathname, toString: () => value }; };
  const uri = file => parseUri(pathToFileURL(file).href);
  const roots = [workdir, linked].map(folderPath => ({ folderPath, uri: pathToFileURL(folderPath).href, name: path.basename(folderPath) }));
  const events = [];
  const vscode = {
    version: '1.140.0', env: { appName: 'Studio', language: 'en' },
    Uri: { file: uri, parse: parseUri, joinPath: (root, ...parts) => {
      const url = new URL(root.toString()); url.pathname = path.posix.join(decodeURIComponent(url.pathname), ...parts); return parseUri(url.href);
    } },
    Position: class { constructor(line, character) { this.line = line; this.character = character; } },
    Range: class { constructor(start, end) { this.start = start; this.end = end; } },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    extensions: { all: [{ packageJSON: { contributes: { themes: [{ id: 'Dark' }, { label: 'Light' }] } } }] },
    workspace: {
      isTrusted: true, workspaceFolders: roots.map(root => ({ name: root.name, uri: uri(root.folderPath) })),
      fs: { readFile: target => readFile(target.fsPath) },
      getConfiguration: section => ({ get: () => section === 'workbench' ? 'Dark' : true, inspect: () => undefined,
        update: async (...args) => events.push(['theme', ...args]) }),
      openTextDocument: async documentUri => ({ uri: documentUri, validatePosition: position => position }),
    },
    window: {
      activeTextEditor: { document: { uri: uri(path.join(workdir, 'index.ts')), languageId: 'typescript', isDirty: true }, selection: { active: { line: 1, character: 2 } } },
      showTextDocument: async (document, options) => { events.push(['file', document.uri.fsPath]); return { selection: { active: options.selection?.start ?? { line: 0, character: 0 } } }; },
      createTerminal: options => ({ name: options.name, show: () => events.push(['terminal', options.cwd]), sendText: () => assert.fail('Control must not execute commands.') }),
    },
    languages: { getDiagnostics: () => [] }, commands: { executeCommand: async command => events.push(['view', command]) },
  };
  const controller = new AbortController();
  const state = new Map([[IMPORTED_PROJECTS_KEY, []]]);
  const execute = load(hostCode, vscode).createStudioControlHandler({ workdir, roots }, controller.signal, { globalState: { get: key => state.get(key), update: async (key, value) => state.set(key, value) } }, services);
  return { execute, vscode, events, controller, roots, workdir, linked, outside, uri, state };
}

const ids = ['294b1eec-23fa-42cf-9fd3-2417f71c0570', '615e6cf6-b40a-456a-8d19-b71c63454c7a', '4d8d3580-6356-42b1-a8f0-2a14b0a7b955'];
const manifest = id => ({ id, name: 'Notes', version: "0.1.0",  defaultEntry:'main',entries:[{entryId:'main',type:'workflow',name:'Main',root:'.',entry:'index.ts'}],projectInfo:{ localizedNames:{en:'English notes','zh-cn':'Chinese notes'} }  });
const saveManifest = (directory, value) => writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify(value));

test('the managed launchpad creates importable starter projects outside account storage with no open editor folder', async t => {
  const f = await fixture(t);
  const { register } = await import('tsx/esm/api');
  t.after(register());
  const { projectTemplatesRuntime, defaultProjectParentDirectory } = await import('../extensions/studio-workstation/src/project-create-node.ts');
  const userHome = await realpath(f.outside);
  t.mock.method(os, 'homedir', () => userHome);
  const home = path.join(userHome, '.steamharness', 'accounts', 'one', 'projects', 'assistant');
  const workdir = path.join(home, 'builds', 'one');
  await mkdir(workdir, { recursive: true });
  const extension = f.workdir;
  await buildProjectTemplateBundle(path.resolve('vendor/project-templates'), path.join(extension, 'dist/project-templates.mjs'));
  await writeFile(path.join(extension, 'dist/project-template-versions.json'), JSON.stringify({ harness: '1.2.3', cli: '1.2.3' }));
  const projectCreation = { ...projectTemplatesRuntime(extension, 'en'), parentDirectory: defaultProjectParentDirectory() };
  const expected = path.join(userHome, 'Documents', 'steamharness-projects');
  assert.equal(projectCreation.parentDirectory, expected);
  f.vscode.workspace.workspaceFolders = [];
  const scope = { standalone: true, workdir, roots: [{ name: 'Assistant', uri: f.uri(workdir).toString(), folderPath: workdir }] };
  const context = { globalState: { get: key => f.state.get(key), update: async (key, value) => f.state.set(key, value) } };
  const { createStudioControlHandler } = load(hostCode, f.vscode);
  const execute = createStudioControlHandler(scope, f.controller.signal, context, { projectCreation }, home, true);
  const state = await execute('studio.state.get', {}, 'auto');
  assert.equal(state.workdir, home);
  assert.equal(state.projectCreation.parentDirectory, expected);
  const starters = Array.from(state.projectCreation.templates, template => template.id);
  assert.deepEqual(starters.sort(), ['bot-llm', 'bot-starter', 'kanban-starter', 'workflow-starter']);
  const input = { name: 'notes', templateId: 'kanban-starter' };
  const create = (extra = {}, policy = 'auto') => execute('studio.project.create', { ...input, ...extra }, policy);
  await assert.rejects(create({}, 'read-only'), /Read-only/);
  await assert.rejects(create({}, 'workspace'), /registered workspace/);
  await assert.rejects(create({ templateId: 'workflow-hello' }), /starter template/);
  await assert.rejects(create({ parentDirectory: '.' }), /existing parent folder/);
  await assert.rejects(create({ parentDirectory: home }), /private storage/);
  await assert.rejects(create({ parentDirectory: workdir }, 'workspace'), /private storage/);
  const alias = path.join(userHome, 'private-alias');
  await symlink(home, alias, 'junction');
  await assert.rejects(create({ parentDirectory: alias }), /private storage/);
  await assert.rejects(create({ name: '../escape' }), /valid as a folder/);
  await assert.rejects(readFile(path.join(expected, 'notes', 'steamharness.json')), { code: 'ENOENT' });
  for (const templateId of starters) {
    const project = await create({ templateId, name: templateId });
    assert.equal(project.created, true);
    assert.equal(project.projectDir, path.join(expected, templateId));
    const folder = project.projectDir;
    const entries = await execute('studio.entries.get', { projectDir: folder }, 'auto');
    assert.equal(entries.projectId, project.projectId);
    assert.equal(entries.entries[0].type, project.projectType);
    assert.equal(entries.entries[0].entry, project.entryFile);
    const pkg = JSON.parse(await readFile(path.join(folder, 'package.json'), 'utf8'));
    assert.equal(pkg.devDependencies.steamharness, '1.2.3');
    assert.equal(f.state.get(IMPORTED_PROJECTS_KEY).length, 0);
    await assert.rejects(create({ templateId, name: templateId }), /already exists/);
  }
  const { projectDir, projectId } = await create({ parentDirectory: f.linked });
  assert.equal(projectDir, path.join(await realpath(f.linked), 'notes'));
  assert.equal((await execute('studio.project.import', { projectDir, projectId }, 'auto')).imported, true);
  assert.equal(f.state.get(IMPORTED_PROJECTS_KEY).length, 1);
  f.vscode.workspace.workspaceFolders = [{ name: 'Other', uri: f.uri(f.workdir) }];
  await assert.rejects(create(), /workspace is no longer available/);
  f.vscode.workspace.workspaceFolders = [];
  f.vscode.workspace.isTrusted = false;
  await assert.rejects(create(), /Trust the current workspace/);
  f.controller.abort();
  await assert.rejects(create(), { name: 'AbortError' });
});

test('entry queries return the aggregate registrations and reject removed operations', async t => {
  const f=await fixture(t);await saveManifest(f.workdir,manifest(ids[0]));
  const result=await f.execute('studio.entries.get',{});
  assert.equal(result.projectId,ids[0]);assert.equal(result.defaultEntry,'main');assert.equal(result.entries[0].entryId,'main');
  await assert.rejects(f.execute('studio.relatedProjects.get',{}),/Unsupported/);
});

test('an explicit local import registers one verified source for the library without running it or opening a window', async t => {
  const f = await fixture(t);
  const directory = path.join(f.workdir, 'board');
  await mkdir(directory);
  await saveManifest(directory, manifest(ids[0]));
  const { projectDir, projectId } = await f.execute('studio.entries.get', { projectDir: 'board' });
  assert.equal(f.state.get(IMPORTED_PROJECTS_KEY).length, 0, 'reading entries is not an import');
  const input = { projectDir, projectId };
  await assert.rejects(f.execute('studio.project.import', input, 'read-only'), /Read-only/);
  await assert.rejects(f.execute('studio.project.import', { ...input, projectId: ids[1] }), /matching local/);
  await assert.rejects(f.execute('studio.project.import', { ...input, projectDir: f.outside }), /registered workspace/);
  assert.equal(f.state.get(IMPORTED_PROJECTS_KEY).length, 0);
  for (const policy of ['workspace', 'auto']) assert.equal((await f.execute('studio.project.import', input, policy)).imported, true);
  const imported = f.state.get(IMPORTED_PROJECTS_KEY);
  assert.equal(imported.length, 1);
  assert.equal(imported[0].id, projectId);
  assert.equal(imported[0].uri, pathToFileURL(projectDir).href);
  assert.equal(f.state.get('studio.recentProjects').length, 1);
  assert.deepEqual(f.events, [['view', 'studio.refreshProjects'], ['view', 'studio.refreshProjects']]);
});

test('Kanban runtime diagnostics enforce project paths and entry types under every permission policy', async t => {
  const calls = [];
  const f = await fixture(t, { configuration: async () => ({}), kanban: async input => { calls.push(input); return { available: true }; } });
  const project = { ...manifest(ids[0]), entries: [
    { entryId: 'map-2d', name: 'Map', type: 'kanban', root: '.', entry: 'index.html' },
    ...manifest(ids[0]).entries,
  ] };
  await writeFile(path.join(f.workdir, 'index.html'), '<html></html>');
  await saveManifest(f.workdir, project);
  await saveManifest(f.outside, project);
  const call = { instanceId: 'page', configurationId: 'config', method: 'map.getInfo', args: {} };
  for (const policy of ['read-only', 'workspace', 'auto']) {
    assert.equal((await f.execute('studio.kanban.diagnostics', { entryId: 'map-2d', call }, policy)).available, true);
    assert.equal(calls.at(-1).projectId, ids[0]); assert.equal(calls.at(-1).projectDir, await realpath(f.workdir));
    assert.deepEqual(calls.at(-1).call, call);
    await assert.rejects(f.execute('studio.kanban.diagnostics', { entryId: 'main' }, policy), /Kanban entry/);
    await assert.rejects(f.execute('studio.kanban.diagnostics', { entryId: 'map-2d', permissionPolicy: 'auto' }, policy), /Unsupported/);
  }
  await assert.rejects(f.execute('studio.kanban.diagnostics', { entryId: 'map-2d', projectDir: f.outside }), /registered workspace/);
  await f.execute('studio.kanban.diagnostics', { entryId: 'map-2d', projectDir: f.outside }, 'auto');
  f.controller.abort();
  await assert.rejects(f.execute('studio.kanban.diagnostics', { entryId: 'map-2d' }), { name: 'AbortError' });
});

test('state exposes registered scope and themes while hiding an editor outside the scope', async t => {
  const f = await fixture(t);
  const state = await f.execute('studio.state.get', {});
  assert.equal(state.activeEditor.filePath, await realpath(path.join(f.workdir, 'index.ts')));
  assert.equal(state.activeEditor.line, 2);
  assert.deepEqual(Array.from(state.themes), ['Dark', 'Light']);
  assert.equal(state.folders.length, 2);
  assert.equal(state.permissionPolicy, 'workspace'); assert.equal(state.pathAccess, 'workspace');
  f.vscode.window.activeTextEditor.document.uri = f.uri(path.join(f.outside, 'index.ts'));
  assert.equal((await f.execute('studio.state.get', {})).activeEditor, null);
});

test('a nested control project uses its own directory while retaining the opened workspace scope', async t => {
  const f = await fixture(t);
  const project = path.join(f.workdir, 'build-in', 'studio-control');
  await mkdir(project, { recursive: true });
  await saveManifest(project, manifest(ids[0]));
  await writeFile(path.join(project, 'control.txt'), 'control\n');
  const execute = load(hostCode, f.vscode).createStudioControlHandler({ workdir: project, roots: f.roots }, f.controller.signal,
    { globalState: { get: key => f.state.get(key) } });
  assert.equal((await execute('studio.state.get', {})).workdir, project);
  assert.equal((await execute('studio.entries.get', {})).projectDir, await realpath(project));
  assert.equal((await execute('studio.file.open', { filePath: 'control.txt' })).filePath, await realpath(path.join(project, 'control.txt')));
  await execute('studio.terminal.open', {});
  assert.deepEqual(f.events.at(-1), ['terminal', await realpath(project)]);
  await assert.rejects(execute('studio.file.open', { filePath: path.join(f.outside, 'index.ts') }), /only access/);
  f.vscode.workspace.workspaceFolders = [];
  await assert.rejects(execute('studio.state.get', {}), /workspace is no longer available/);
});

test('a control project outside the opened workspace cannot register a scope', async t => {
  const f = await fixture(t);
  const execute = load(hostCode, f.vscode).createStudioControlHandler({ workdir: `${f.workdir}-other`, roots: f.roots }, f.controller.signal,
    { globalState: { get: key => f.state.get(key) } });
  await assert.rejects(execute('studio.state.get', {}), /workspace is no longer available/);
});

test('managed assistant files and terminals use the project home while the open build authorizes control', async t => {
  const f = await fixture(t);
  const home = path.join(await realpath(f.workdir), 'project'), buildDir = path.join(home, 'builds', 'one');
  await mkdir(buildDir, { recursive: true });
  await saveManifest(buildDir, manifest(ids[0]));
  await writeFile(path.join(home, 'plan.md'), 'durable plan');
  const folder = { name: 'Assistant', uri: f.uri(buildDir) };
  f.vscode.workspace.workspaceFolders = [folder];
  const registration = { workdir: buildDir, roots: [{ name: folder.name, uri: folder.uri.toString(), folderPath: buildDir }] };
  const execute = load(hostCode, f.vscode).createStudioControlHandler(registration, f.controller.signal, {}, undefined, home);
  assert.equal((await execute('studio.state.get', {})).workdir, home);
  assert.equal((await execute('studio.terminal.open', {})).cwd, home);
  assert.equal((await execute('studio.file.open', { filePath: 'plan.md' })).filePath, path.join(home, 'plan.md'));
  assert.equal((await execute('studio.entries.get', {})).projectDir, buildDir);
  const child = path.join(home, 'video');
  await mkdir(child);
  await saveManifest(child, manifest(ids[1]));
  assert.equal((await execute('studio.entries.get', { projectDir: 'video' })).projectDir, child);
  await assert.rejects(execute('studio.project.import', { projectDir: buildDir, projectId: ids[0] }), /matching local/);
  await assert.rejects(execute('studio.file.open', { filePath: path.join(f.outside, 'index.ts') }), /only access/);
  f.vscode.workspace.workspaceFolders = [];
  await assert.rejects(execute('studio.terminal.open', {}), /workspace is no longer available/);
});

test('auto permits external files, diagnostics, terminals and project queries while other policies keep their scope', async t => {
  const f = await fixture(t);
  const outsideFile = path.join(f.outside, 'index.ts');
  await saveManifest(f.outside, manifest(ids[1]));
  for (const policy of ['workspace', 'read-only']) {
    await assert.rejects(f.execute('studio.file.open', { filePath: outsideFile }, policy), /only access/);
    await assert.rejects(f.execute('studio.entries.get', { projectDir: f.outside }, policy), /only access/);
  }
  f.vscode.window.activeTextEditor.document.uri = f.uri(outsideFile);
  const state = await f.execute('studio.state.get', {}, 'auto');
  assert.equal(state.permissionPolicy, 'auto'); assert.equal(state.pathAccess, 'all');
  assert.equal(state.activeEditor.filePath, await realpath(outsideFile));
  await f.execute('studio.file.open', { filePath: outsideFile }, 'auto');
  await f.execute('studio.file.open', { filePath: 'leak.ts' }, 'auto');
  await f.execute('studio.terminal.open', { cwd: f.outside }, 'auto');
  const project = await f.execute('studio.entries.get', { projectDir: f.outside }, 'auto');
  assert.equal(project.projectId, ids[1]); assert.equal(project.projectDir, await realpath(f.outside));
  const diagnostic = { message: 'External error', severity: 0, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } };
  f.vscode.languages.getDiagnostics = () => [[f.uri(outsideFile), [diagnostic]]];
  assert.equal((await f.execute('studio.diagnostics.get', {}, 'auto')).diagnostics[0].filePath, await realpath(outsideFile));
  assert.equal((await f.execute('studio.diagnostics.get', {}, 'workspace')).diagnostics.length, 0);
  await assert.rejects(f.execute('studio.file.open', { filePath: outsideFile }, 'workspace'), /only access/);
  assert.equal((await f.execute('studio.state.get', {}, 'workspace')).activeEditor, null);
});

test('file diagnostics match canonical paths while retaining diagnostics registered through aliases', async t => {
  const f = await fixture(t);
  const target = path.join(f.workdir, 'index.ts'), alias = path.join(f.workdir, 'alias.ts');
  await symlink(target, alias);
  const entry = { message: 'Aliased file error', severity: 0, range: { start: { line: 1, character: 2 }, end: { line: 1, character: 4 } } };
  f.vscode.languages.getDiagnostics = uri => uri ? [] : [[f.uri(alias), [entry]], [f.uri(path.join(f.linked, 'index.ts')), [entry]]];
  for (const filePath of [target, alias]) {
    const result = await f.execute('studio.diagnostics.get', { filePath });
    assert.equal(result.total, 1); assert.equal(result.diagnostics.length, 1);
    assert.equal(result.diagnostics[0].filePath, await realpath(target));
    assert.equal(result.diagnostics[0].line, 2); assert.equal(result.diagnostics[0].column, 3);
  }
});

for (const revoke of ['trust', 'workspace', 'session']) {
test(`file opening rechecks ${revoke} after the document resolves`, async t => {
  const f = await fixture(t);
  f.vscode.workspace.openTextDocument = async uri => {
    if (revoke === 'trust') f.vscode.workspace.isTrusted = false;
    else if (revoke === 'workspace') f.vscode.workspace.workspaceFolders = [];
    else f.controller.abort();
    return { uri, validatePosition: position => position };
  };
  await assert.rejects(f.execute('studio.file.open', { filePath: 'index.ts' }, 'auto'));
  assert.equal(f.events.length, 0);
});
}

test('file navigation, themes, terminals and views use the VS Code APIs without sending commands', async t => {
  const f = await fixture(t);
  const file = await f.execute('studio.file.open', { filePath: 'index.ts', line: 2, column: 3 });
  assert.equal(file.line, 2); assert.equal(file.column, 3);
  await f.execute('studio.file.open', { filePath: path.join(f.linked, 'index.ts') });
  await f.execute('studio.theme.set', { theme: 'Light' });
  await f.execute('studio.terminal.open', {});
  await f.execute('studio.view.show', { view: 'assistant' });
  assert.deepEqual(f.events.slice(2), [['theme', 'colorTheme', 'Light', 1], ['theme', 'autoDetectColorScheme', false, 1],
    ['theme', 'autoDetectHighContrast', false, 1], ['terminal', await realpath(f.workdir)], ['view', 'studio.openAssistant']]);
});

test('explicit theme selection respects workspace overrides and switches automatic themes to manual', async t => {
  const f = await fixture(t);
  const settings = { colorTheme: { globalValue: 'Light', workspaceValue: 'Dark' },
    autoDetectColorScheme: { globalValue: true, workspaceValue: true }, autoDetectHighContrast: { globalValue: true } };
  f.vscode.workspace.getConfiguration = () => ({
    inspect: key => settings[key], get: key => settings[key].workspaceValue ?? settings[key].globalValue,
    update: async (key, value, target) => { settings[key][target === 2 ? 'workspaceValue' : 'globalValue'] = value; },
  });
  assert.equal((await f.execute('studio.theme.set', { theme: 'Light' })).mode, 'manual');
  assert.equal(settings.colorTheme.workspaceValue, 'Light');
  assert.equal(settings.colorTheme.globalValue, 'Light');
  assert.equal(settings.autoDetectColorScheme.workspaceValue, false);
  assert.equal(settings.autoDetectColorScheme.globalValue, true);
  assert.equal(settings.autoDetectHighContrast.globalValue, false);
});

test('canonical paths reject traversal, symlink escapes, wrong path kinds and malformed arguments', async t => {
  const f = await fixture(t);
  for (const [operation, input] of [
    ['studio.file.open', { filePath: '../outside/index.ts' }], ['studio.file.open', { filePath: 'leak.ts' }],
    ['studio.file.open', { filePath: f.workdir }], ['studio.terminal.open', { cwd: 'index.ts' }],
    ['studio.file.open', { filePath: 'index.ts', line: 0 }], ['studio.file.open', { filePath: 'index.ts', column: '1' }],
    ['studio.file.open', { filePath: 'index.ts', command: 'arbitrary' }], ['studio.theme.set', { theme: 'missing' }],
    ['studio.view.show', { view: 'workbench.action.quit' }], ['studio.unknown', {}],
  ]) { await assert.rejects(f.execute(operation, input)); }
  assert.equal(f.events.length, 0);
});

test('diagnostics are scoped, bounded and use one-based positions', async t => {
  const f = await fixture(t);
  const diagnostic = { message: 'Type error', severity: 0, source: 'ts', range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } } };
  const records = [[f.uri(path.join(f.workdir, 'index.ts')), Array(201).fill(diagnostic)], [f.uri(path.join(f.outside, 'index.ts')), [diagnostic]]];
  f.vscode.languages.getDiagnostics = uri => uri ? records[0][1] : records;
  const result = await f.execute('studio.diagnostics.get', {});
  assert.equal(result.total, 201); assert.equal(result.diagnostics.length, 200); assert.equal(result.truncated, true);
  assert.equal(result.diagnostics[0].line, 2); assert.equal(result.diagnostics[0].column, 3);
  assert.equal(result.diagnostics[0].severity, 'error');
  const single = await f.execute('studio.diagnostics.get', { filePath: 'index.ts' });
  assert.equal(single.total, 201);
  await assert.rejects(f.execute('studio.diagnostics.get', { filePath: '../outside/index.ts' }));
});

test('trust revocation, removed roots and cancellation block subsequent actions', async t => {
  const f = await fixture(t);
  f.vscode.workspace.isTrusted = false;
  await assert.rejects(f.execute('studio.view.show', { view: 'explorer' }), /Trust/);
  await assert.rejects(f.execute('studio.entries.get', {}), /Trust/);
  await assert.rejects(f.execute('studio.file.open', { filePath: path.join(f.outside, 'index.ts') }, 'auto'), /Trust/);
  f.vscode.workspace.isTrusted = true; f.vscode.workspace.workspaceFolders.pop();
  await assert.rejects(f.execute('studio.view.show', { view: 'explorer' }), /no longer available/);
  await assert.rejects(f.execute('studio.entries.get', {}), /no longer available/);
  await assert.rejects(f.execute('studio.file.open', { filePath: path.join(f.outside, 'index.ts') }, 'auto'), /no longer available/);
  f.controller.abort();
  await assert.rejects(f.execute('studio.state.get', {}));
  await assert.rejects(f.execute('studio.entries.get', {}));
  assert.equal(f.events.length, 0);
});

test('the loopback service authenticates calls, rejects browser requests and malformed bodies, and closes with the session', async t => {
  let count = 0;
  const policies = [];
  const controller = new AbortController();
  const bridge = await load(bridgeCode).startStudioControlBridge(async (operation, input, policy) => { count++; policies.push(policy); return { operation }; }, controller.signal);
  t.after(() => bridge.close());
  const body = JSON.stringify({ operation: 'studio.state.get', input: {} });
  const headers = { Authorization: `Bearer ${bridge.token}`, 'Content-Type': 'application/json' };
  assert.equal((await fetch(bridge.url, { method: 'POST', body })).status, 403);
  assert.equal((await fetch(bridge.url, { method: 'POST', headers: { ...headers, Origin: 'http://untrusted.test' }, body })).status, 403);
  assert.equal((await fetch(bridge.url, { method: 'GET', headers })).status, 403);
  for (const invalid of ['invalid', JSON.stringify({ operation: 'studio.state.get', input: [] }), JSON.stringify({ operation: 'studio.state.get', input: {}, extra: true }),
    ...['unknown', null, [], true].map(permissionPolicy => JSON.stringify({ operation: 'studio.state.get', input: {}, permissionPolicy })),
    JSON.stringify({ operation: 'studio.state.get', input: { text: 'x'.repeat(1024 * 1024 + 1) } })]) {
    assert.equal((await fetch(bridge.url, { method: 'POST', headers, body: invalid })).status, 400);
  }
  assert.equal(count, 0);
  const response = await fetch(bridge.url, { method: 'POST', headers, body });
  assert.deepEqual(await response.json(), { ok: true, value: { operation: 'studio.state.get' } });
  assert.equal(count, 1);
  assert.deepEqual(policies, ['workspace']);
  const auto = await fetch(bridge.url, { method: 'POST', headers, body: JSON.stringify({ operation: 'studio.state.get', input: {}, permissionPolicy: 'auto' }) });
  assert.equal(auto.status, 200); assert.deepEqual(policies, ['workspace', 'auto']);
  controller.abort(); await bridge.close();
  await assert.rejects(fetch(bridge.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(2_000) }));
});

test('an already canceled session cannot create a control endpoint', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(load(bridgeCode).startStudioControlBridge(async () => null, controller.signal));
});

test('configuration operations work with the panel closed and keep explicit targets and versions',async t=>{
  const calls=[];
  const f=await fixture(t,{configuration:async(input,signal)=>{calls.push(input);assert.equal(signal,f.controller.signal);return {revision:3};}});
  await saveManifest(f.workdir,manifest(ids[0]));
  assert.equal((await f.execute('studio.configurations.get',{entryId:'main',storage:'local',projectDir:f.workdir})).revision,3);
  await f.execute('studio.configurations.manage',{entryId:'main',storage:'local',projectDir:f.workdir,call:{action:'field.save',revision:3,field:{name:'custom',type:'json'}}});
  await f.execute('studio.configurations.get',{entryId:'main',storage:'local',projectDir:f.workdir,id:'profile',export:true},'read-only');
  assert.equal(calls[0].projectDir,await realpath(f.workdir));
  assert.equal(calls[1].call.revision,3);assert.equal(calls[2].call.action,'export');
  assert.equal(f.events.length,0);
  await assert.rejects(f.execute('studio.configurations.manage',{entryId:'main',storage:'local',projectDir:f.workdir,call:{action:'delete',revision:3,id:'profile'}},'read-only'),/Read-only/);
  await assert.rejects(f.execute('studio.configurations.manage',{entryId:'main',storage:'local',projectDir:f.workdir,call:{action:'save'}},'auto'),/Invalid configuration/);
  await saveManifest(f.outside,manifest(ids[1]));
  await saveManifest(f.linked,manifest(ids[2]));
  await assert.rejects(f.execute('studio.configurations.get',{entryId:'main',storage:'local',projectDir:f.outside}),/registered workspace/);
  await f.execute('studio.configurations.get',{entryId:'main',storage:'local',projectDir:f.outside},'auto');
  await assert.rejects(f.execute('studio.configurations.get',{entryId:'main',storage:'server',projectId:ids[1],target:'latest'}),/registered workspace/);
  await f.execute('studio.configurations.get',{entryId:'main',storage:'server',projectId:ids[0],target:'latest'});
  await f.execute('studio.configurations.open',{entryId:'main',storage:'local',projectDir:f.workdir});
  assert.equal(calls.at(-1).open,true);
});

test('project model setup reads safe catalogue references and saves the chosen profile without opening a panel', async t => {
  const key = 'STEAMHARNESS_AGENT_MODELS';
  const fields = [{ name: key, control: 'ai-models', allowThirdParty: false }];
  let profile = { id: 'profile', values: { [key]: [], unrelated: true } };
  let revision = 0, catalogueReads = 0;
  const f = await fixture(t, {
    configuration: async ({ call }) => {
      if (call.action === 'save') {
        assert.equal(call.id, profile.id);
        assert.equal(call.revision, revision++);
        profile = { ...profile, values: { ...profile.values, ...call.values } };
      } else assert.equal(call.action, 'get');
      return { fields, revision, activeConfigurationId: profile.id, configurations: [profile] };
    },
    systemModelCatalog: async signal => {
      assert.equal(signal, f.controller.signal);
      catalogueReads++;
      return { entries: [{ id: 'plan', name: 'Subscription', apiKey: 'not-for-tools', models: [{ id: 'vision', name: 'Vision', token: 'not-for-tools' }] }],
        defaultModel: { credentialId: 'plan', model: 'vision', apiKey: 'not-for-tools' }, accessToken: 'not-for-tools' };
    },
  });
  await saveManifest(f.workdir, manifest(ids[0]));
  await saveManifest(f.outside, manifest(ids[1]));
  const target = { entryId: 'main', storage: 'local', projectDir: f.workdir };
  const query = { ...target, includeModelCatalog: true };
  assert.equal((await f.execute('studio.configurations.get', target)).systemModelCatalog, undefined);
  await assert.rejects(f.execute('studio.configurations.get', { ...query, projectDir: f.outside }), /registered workspace/);
  await assert.rejects(f.execute('studio.configurations.get', { ...query, export: true }), /Invalid configuration/);
  assert.equal(catalogueReads, 0);

  const state = await f.execute('studio.configurations.get', query, 'read-only');
  assert.deepEqual(structuredClone(state.systemModelCatalog), {
    entries: [{ id: 'plan', name: 'Subscription', models: [{ id: 'vision', name: 'Vision' }] }],
    unavailable: false, defaultModel: { credentialId: 'plan', model: 'vision' },
  });
  const { id: credentialId, models: [model] } = state.systemModelCatalog.entries[0];
  const selected = { id: 'project-model', name: model.name, source: 'system', credentialId, model: model.id };
  const save = { ...target, call: { action: 'save', revision: state.revision, id: state.activeConfigurationId, values: { [key]: [selected] } } };
  await assert.rejects(f.execute('studio.configurations.manage', save, 'read-only'), /Read-only/);
  await f.execute('studio.configurations.manage', save);
  const updated = await f.execute('studio.configurations.get', target);
  assert.equal(updated.revision, 1);
  assert.deepEqual(updated.configurations[0].values, { [key]: [selected], unrelated: true });
  assert.equal(catalogueReads, 1);
  assert.equal(f.events.length, 0);
});

test('model catalogue failures preserve the configuration and entries without an AI field never load the catalogue', async t => {
  let fields = [], catalogueReads = 0;
  const f = await fixture(t, {
    configuration: async () => ({ revision: 3, fields }),
    systemModelCatalog: async () => { catalogueReads++; throw new Error('Private connection diagnostics'); },
  });
  await saveManifest(f.workdir, manifest(ids[0]));
  const query = { entryId: 'main', storage: 'local', projectDir: f.workdir, includeModelCatalog: true };
  assert.equal((await f.execute('studio.configurations.get', query)).systemModelCatalog, undefined);
  assert.equal(catalogueReads, 0);
  fields = [{ name: 'STEAMHARNESS_AGENT_MODELS', control: 'ai-models' }];
  const result = await f.execute('studio.configurations.get', query);
  assert.equal(result.revision, 3);
  assert.deepEqual(structuredClone(result.systemModelCatalog), { entries: [], unavailable: true });
  assert.equal(catalogueReads, 1);
});

test('configuration errors preserve the underlying conflict code',async t=>{
  const f=await fixture(t,{configuration:async()=>{throw Object.assign(new Error('Configuration changed'),{code:'CONFIGURATION_CONFLICT'});}});
  await saveManifest(f.workdir,manifest(ids[0]));
  await assert.rejects(f.execute('studio.configurations.manage',{entryId:'main',storage:'local',projectDir:f.workdir,call:{action:'rename',revision:0,id:'profile',name:'new'}}),{code:'CONFIGURATION_CONFLICT'});
});
test('configuration declarations respect the registered workspace boundary',async t=>{
  const f=await fixture(t,{configuration:async()=>({revision:0})});
  await saveManifest(f.workdir,manifest(ids[0]));
  await writeFile(path.join(f.outside,'configuration.json'),JSON.stringify({version:1,fields:[]}));
  await symlink(path.join(f.outside,'configuration.json'),path.join(f.workdir,'configuration.json'));
  await assert.rejects(f.execute('studio.configurations.get',{entryId:'main',storage:'local',projectDir:f.workdir}),/registered workspace/);
  assert.equal((await f.execute('studio.configurations.get',{entryId:'main',storage:'local',projectDir:f.workdir},'auto')).revision,0);
});

test('publication preview is available read-only while draft mutations require write permission',async t=>{
 const calls=[];const f=await fixture(t,{configuration:async input=>{calls.push(input);return {canManagePublication:false,fieldCapabilities:{fixed:{editable:false,reason:'Locked'}}};}});
 await saveManifest(f.workdir,manifest(ids[0]));
 const state=await f.execute('studio.configurations.get',{entryId:'main',storage:'local',projectDir:f.workdir,preview:true},'read-only');
 assert.equal(calls[0].call.action,'publication.preview');assert.equal(state.fieldCapabilities.fixed.editable,false);
 await assert.rejects(f.execute('studio.configurations.get',{entryId:'main',storage:'local',projectDir:f.workdir,preview:true,export:true},'read-only'),/preview|export|Invalid/i);
 await assert.rejects(f.execute('studio.configurations.manage',{entryId:'main',storage:'local',projectDir:f.workdir,call:{action:'publication.save',revision:0}},'read-only'),/Read-only/);
 assert.equal(calls.length,1);
});
