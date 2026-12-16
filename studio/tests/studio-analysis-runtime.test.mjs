import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildStudioNode as build } from '../scripts/node-extension-build.mjs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { constants, runInNewContext } from 'node:vm';
import { createAssistantDependencyFixture } from './assistant-dependency-fixture.mjs';

const compiled = await build({ entryPoints: ['extensions/studio-workstation/src/workflow-runtime-node.ts'], bundle: true,
  platform: 'node', format: 'cjs', external: ['vscode'], write: false });
const require = createRequire(import.meta.url);

test('the built-in analysis prepares a runnable Kanban and connects its own CLI to the Studio project scope', async t => {
  const source = await createAssistantDependencyFixture(); t.after(source.dispose);
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-analysis-runtime-'));
  let runtime, session;
  t.after(async () => {
    try {
      await session?.close();
      await session?.closed;
    } finally {
      runtime?.dispose();
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
  const extension = path.join(directory, 'studio/extensions/studio-workstation'), storage = path.join(directory, 'storage');
  const assistant = path.join(extension, 'dist/developer-assistant'); await mkdir(assistant, { recursive: true });
  await writeFile(path.join(assistant, 'package.json'), JSON.stringify({name:'assistant',type:'module'}));
  await writeFile(path.join(assistant, 'steamharness.json'), JSON.stringify({ id: 'a3aca697-b086-459b-84e4-d357ad2d9fb2', type: 'module' }));
  const template = path.join(extension, 'dist/analysis');
  execFileSync(process.execPath, [fileURLToPath(new URL('../build-in/build-in-analysis/scripts/build.mjs', import.meta.url))]);
  for (const name of ['package.json', 'steamharness.json', 'configuration.json', 'dist/steamharness/build/main']) {
    await cp(new URL(`../build-in/build-in-analysis/${name}`, import.meta.url), path.join(template, name), { recursive: true });
  }
  const cli = path.join(source.projectDir, 'node_modules/@steamharness/cli/dist'); await mkdir(path.join(cli, 'web'));
  await writeFile(path.join(cli, 'web/local-analysis.mjs'), `
    let deferred;
    export function holdNextRead() {
      let started, release;
      const ready = new Promise(resolve => { started = resolve; });
      const wait = new Promise(resolve => { release = resolve; });
      deferred = { started, wait }; return { ready, release };
    }
    export async function readLocalStudioAnalysis(options) {
      const hold = deferred; deferred = undefined;
      if (hold) { hold.started(); await hold.wait; }
      return { version: 1, projects: options.projects, storageDir: options.storageDir, locale: options.locale, userId: options.userId };
    }
  `);
  await writeFile(path.join(cli, 'index.js'), `
    import { readFileSync } from 'node:fs';
    import { createServer } from 'node:http';
    import { createInterface } from 'node:readline';
    import path from 'node:path';
    const args = process.argv.slice(2), folderPath = args[args.indexOf('web') + 1];
    const manifest = JSON.parse(readFileSync(path.join(folderPath, 'steamharness.json'), 'utf8'));
    const project = { id: manifest.id, name: manifest.name, folderPath, projectType: 'kanban',entryId:'main',defaultEntry:'main',entries:[{entryId:'main',name:'Main',type:'bot',root:'.',entry:'index.ts'}], fields: [], entrypoints: [] };
    if (args.includes('--inspect')) console.log(JSON.stringify({ projects: [project], errors: [] }));
    else {
      const input = createInterface({ input: process.stdin }); let server;
      input.on('line', line => {
        const message = JSON.parse(line);
        if (message.type === 'configure') {
          server = createServer(async (request, response) => {
            if (request.url === '/connection') { response.end(JSON.stringify({ url: process.env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL, assistant: message.assistant, mcp: process.env.STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER })); return; }
            const reply = await fetch(process.env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL, { method: 'POST',
              headers: { Authorization: 'Bearer ' + process.env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN, 'Content-Type': 'application/json' },
              body: JSON.stringify({ operation: request.url === '/mutate' ? 'studio.theme.set' : 'studio.analysis.get', input: {}, permissionPolicy: 'read-only' }) });
            response.writeHead(reply.status, { 'Content-Type': 'application/json' }); response.end(await reply.text());
          });
          server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ type: 'ready', protocolVersion: 1, localStorageVersion:2,hostProtocolVersion: 1, accountProtocolVersion: 1, entriesProtocolVersion:1,
            url: 'http://127.0.0.1:' + server.address().port + '/entries/main/#session=' + 'a'.repeat(64), project, runtime: { harnessVersion: '2.3.4', harnessPath: 'fixture' } })));
        } else if (message.type === 'close') { input.close(); process.stdin.pause(); server?.close(); }
      });
      input.on('close', () => { process.stdin.pause(); server?.close(); });
    }
  `);
  const current = { id: '8f6a6240-4860-4efc-bd07-932868be2b98', name: 'Current', uri: pathToFileURL(path.join(directory, 'current')).href, projectType: 'workflow' };
  const builtin = { id: '6cbe3c24-2707-4f31-a553-94edbe866eb1', name: 'Built-in', projectType: 'kanban',
    uri: pathToFileURL(path.join(storage, 'projects', '6cbe3c24-2707-4f31-a553-94edbe866eb1', 'builds', 'a'.repeat(24))).href };
  let imports = [{ id: current.id, name: 'Imported', uri: current.uri }, builtin];
  const vscode = {
    env: { language: 'zh-cn', uiKind: 1 }, UIKind: { Desktop: 1 },
    commands: { registerCommand: () => ({ dispose() {} }) },
    window: { activeColorTheme: { kind: 2 }, registerWebviewViewProvider: () => ({ dispose() {} }) }, ColorThemeKind: { Light: 1, HighContrastLight: 4 },
    Uri: { file: filename => ({ fsPath: filename, toString: () => pathToFileURL(filename).href }),
      joinPath: (base, ...parts) => ({ fsPath: path.join(base.fsPath, ...parts) }),
      parse: value => ({ scheme: new URL(value).protocol.slice(0, -1), fsPath: fileURLToPath(value) }) },
    workspace: { onDidChangeConfiguration: () => ({ dispose() {} }), isTrusted: true, workspaceFolders: [], getConfiguration: () => ({ get: () => '', inspect: () => ({ defaultValue: 'auto' }) }) },
  };
  const module = { exports: {} };
  runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports, require: name => name === 'vscode' ? vscode : require(name),
    process: { ...process, env: { ...process.env, STUDIO_STEAMHARNESS_SOURCE: source.root } }, structuredClone, fetch, AbortController, AbortSignal, URL, Buffer, setTimeout, clearTimeout, queueMicrotask,
  }, { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
  let userId = 'analysis-user';
  const holder = { owner: 'local', runs: storage, prepare() {} };
  runtime = module.exports.createProjectRuntime({ subscriptions: [], extensionUri: { fsPath: extension }, globalStorageUri: { fsPath: storage },
    globalState: { get: () => imports } }, { workspace: () => holder, getConnection: () => undefined, getUserAgentModelAttributes: () => undefined, getState: () => ({ user: { userId } }), onDidChange: () => ({ dispose() {} }) });
  runtime.updateAnalysisProjects([current, builtin]);
  const project = await runtime.inspectAnalysis(); assert.equal(project.builtin, 'analysis'); assert.equal(project.projectType, 'kanban');
  assert.notEqual(project.folderPath, template); assert.equal(await readFile(path.join(project.folderPath, 'dist/steamharness/build/main/index.html'), 'utf8'), await readFile(path.join(template, 'dist/steamharness/build/main/index.html'), 'utf8'));
  assert.ok((await readFile(path.join(project.folderPath, 'dist/steamharness/build/main/assets/analysis.js'))).length > 1000);
  session = await runtime.start(project, 'editor');
  const origin = new URL(session.ready.url).origin;
  const connection = await fetch(`${origin}/connection`).then(response => response.json()); assert.equal(connection.assistant, undefined); assert.equal(connection.mcp, undefined);
  const copied = path.join(directory,'copied-analysis');
  await cp(project.folderPath,copied,{recursive:true,verbatimSymlinks:true});
  const duplicate = await runtime.start({...project,folderPath:copied,uri:pathToFileURL(copied).href},'editor');
  try {
    const info = await fetch(new URL('/connection',duplicate.ready.url)).then(response=>response.json());
    assert.equal(info.url,undefined,'An identical project ID must not grant the analysis bridge to a copy');
  } finally { await duplicate.close(); }
  let result = await fetch(`${origin}/analysis`).then(response => response.json());
  assert.equal(result.ok, true); assert.equal(result.value.projects.length, 1); assert.equal(result.value.projects[0].name, 'Current');
  assert.equal(result.value.storageDir, storage); assert.equal(result.value.locale, 'zh-cn');
  assert.equal((await fetch(`${origin}/mutate`)).status, 400);
  const reader = await import(pathToFileURL(path.join(cli, 'web/local-analysis.mjs')).href);
  const heldAccount = reader.holdNextRead(), accountQuery = fetch(`${origin}/analysis`).then(response => response.json());
  await heldAccount.ready; userId = 'another-analysis-user'; heldAccount.release();
  assert.equal((await accountQuery).value.userId, undefined, 'Local history must not use a platform account namespace.');
  const heldWorkspace = reader.holdNextRead(), workspaceQuery = fetch(`${origin}/analysis`).then(response => response.json());
  await heldWorkspace.ready;
  runtime.updateAnalysisProjects([]); imports = [];
  heldWorkspace.release();
  assert.deepEqual((await workspaceQuery).value.projects, [], 'A pending read must not publish the previous workspace scope.');
  imports = [current];
  const heldImports = reader.holdNextRead(), importQuery = fetch(`${origin}/analysis`).then(response => response.json());
  await heldImports.ready; imports = []; heldImports.release();
  assert.deepEqual((await importQuery).value.projects, [], 'Removing an imported project must also invalidate a pending snapshot.');
  result = await fetch(`${origin}/analysis`).then(response => response.json()); assert.deepEqual(result.value.projects, []);
  vscode.workspace.isTrusted = false; assert.equal((await fetch(`${origin}/analysis`)).status, 400);
  await session.close(); await session.closed;
  await assert.rejects(fetch(connection.url, { signal: AbortSignal.timeout(2000) }));
});
