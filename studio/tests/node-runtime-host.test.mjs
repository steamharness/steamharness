import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url), execute = promisify(execFile);
const compiled = await build({ entryPoints: ['extensions/studio-workstation/src/node-runtime-host.ts'],
  bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false });

async function host(t, env = {}, bundled = false, launchpadCheck) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'studio-node-host-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const local = path.join(directory, process.platform === 'win32' ? 'node.exe' : 'node');
  await copyFile(process.execPath, local);
  if (bundled) {
    await writeFile(path.join(directory, 'npm.cjs'), '');
    await writeFile(path.join(directory, 'pnpm.cjs'), '');
    await writeFile(path.join(directory, 'default.npmrc'), 'registry=https://mirror.example.test/\n');
    const manifest = { schemaVersion: 1, nodeVersion: process.versions.node, node: path.basename(local), npm: 'npm.cjs',
      pnpm: 'pnpm.cjs', bin: '.', npmConfig: 'default.npmrc' };
    env = { ...env, STEAMHARNESS_STUDIO_NODE_RUNTIME: path.join(directory, 'runtime.json') };
    await writeFile(env.STEAMHARNESS_STUDIO_NODE_RUNTIME, JSON.stringify(manifest));
  }
  const configuration = { source: undefined, nodePath: '' }, commands = new Map(), providers = new Map(), listeners = [];
  const collection = { persistent: true, mutations: [], clear() { this.mutations = []; },
    prepend(...args) { this.mutations.push(args); }, replace(...args) { this.mutations.push(args); } };
  const errors = [], notices = [];
  const disposable = () => ({ dispose() {} });
  const vscode = {
    commands: { registerCommand: (name, callback) => { commands.set(name, callback); return disposable(); }, executeCommand: async () => {} },
    workspace: { getConfiguration: () => ({ inspect: () => ({ globalValue: configuration.source }), get: () => configuration.nodePath }),
      onDidChangeConfiguration: listener => { listeners.push(listener); return disposable(); } },
    debug: { registerDebugConfigurationProvider: (type, provider) => { providers.set(type, provider); return disposable(); } },
    window: { showErrorMessage: async message => { errors.push(message); }, showInformationMessage: message => { notices.push(message); } },
  };
  const module = { exports: {} };
  const load = name => {
    if (name === 'vscode') return vscode;
    if (name !== 'node:fs/promises' || !launchpadCheck) return require(name);
    const fs = require(name);
    return { ...fs, async readFile(file, ...args) {
      if (file === env.STEAMHARNESS_STUDIO_NODE_RUNTIME) await launchpadCheck();
      return fs.readFile(file, ...args);
    } };
  };
  runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports, require: load,
    process: { ...process, env }, setTimeout, clearTimeout, Buffer });
  const context = { subscriptions: [], globalStorageUri: { fsPath: directory }, environmentVariableCollection: collection };
  await module.exports.activateNodeRuntime(context, { launchpad: !!launchpadCheck });
  const dispose = () => { for (const subscription of context.subscriptions.splice(0)) subscription.dispose(); };
  t.after(dispose);
  const change = () => listeners.forEach(listener => listener({ affectsConfiguration: key => key === 'studio.project.nodePath' }));
  return { directory, local, configuration, commands, providers, collection, errors, notices, change, dispose };
}

test('launchpad registration does not wait for a disk check, but tasks still share and await it', { timeout: 10_000 }, async t => {
  const gate = Promise.withResolvers();
  let checks = 0;
  const h = await host(t, {}, true, () => { checks++; return gate.promise; });
  const task = h.commands.get('studio.internalResolveNodeTask')('npm');
  let finished = false;
  void task.then(() => { finished = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checks, 1);
  assert.equal(finished, false);
  assert.deepEqual(h.collection.mutations, []);
  gate.resolve();
  assert.equal((await task).nodePath, h.local);
  assert.equal(h.collection.mutations[0][0], 'PATH');
  assert.equal(checks, 1);
});

test('a disposed launchpad cannot publish a late failed runtime check', async t => {
  const gate = Promise.withResolvers();
  const h = await host(t, {}, true, () => gate.promise);
  const result = h.commands.get('studio.internalGetNodeRuntime')();
  h.dispose();
  gate.reject(new Error('runtime is unreadable'));
  assert.match((await result).error, /missing or damaged/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.errors.length, 0);
  assert.deepEqual(h.collection.mutations, []);
});

test('public runtime does not override terminal, task or debug defaults', async t => {
  const h = await host(t);
  assert.equal(h.collection.mutations.length, 0);
  assert.equal(await h.commands.get('studio.internalResolveNodeTask')(), undefined);
  const config = { request: 'launch', program: 'index.js' };
  assert.equal(await h.providers.get('node').resolveDebugConfigurationWithSubstitutedVariables(undefined, config), config);
});

test('bundled package managers share the default npm config in new tasks and terminals', async t => {
  const h = await host(t, {}, true);
  const config = path.join(h.directory, 'default.npmrc');
  assert.equal(h.collection.mutations.find(([key]) => key === 'NPM_CONFIG_GLOBALCONFIG')?.[1], config);
  for (const manager of ['npm', 'npx', 'pnpm']) {
    const task = await h.commands.get('studio.internalResolveNodeTask')(manager);
    assert.equal(task.env.NPM_CONFIG_GLOBALCONFIG, config);
  }
  h.configuration.nodePath = h.local;
  h.change();
  const task = await h.commands.get('studio.internalResolveNodeTask')('npm');
  assert.equal(task.env.NPM_CONFIG_GLOBALCONFIG, undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.collection.mutations.some(([key]) => key === 'NPM_CONFIG_GLOBALCONFIG'), false);
});

test('local changes update new terminal/task/debug environments and preserve explicit debug runtimes', async t => {
  const h = await host(t);
  h.configuration.nodePath = h.local; h.change();
  const status = await h.commands.get('studio.internalGetNodeRuntime')();
  assert.equal(status.source, 'local'); assert.equal(status.path, h.local); assert.equal(status.version, process.version);
  // The status command and terminal update share the same cached resolution.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.collection.persistent, false);
  assert.equal(h.collection.mutations[0][0], 'PATH');
  assert.equal(h.collection.mutations[0][2].applyAtShellIntegration, true);
  assert.equal(h.notices.length, 1);
  const task = await h.commands.get('studio.internalResolveNodeTask')();
  assert.equal(task.nodePath, h.local);
  await assert.rejects(h.commands.get('studio.internalResolveNodeTask')('npm'), /has no package manager/);
  for (const provider of h.providers.values()) {
    const config = await provider.resolveDebugConfigurationWithSubstitutedVariables(undefined, { request: 'launch', program: 'index.js', env: { CUSTOM: 'retained' } });
    const result = await execute(config.runtimeExecutable, ['-p', 'JSON.stringify({node:process.execPath,custom:process.env.CUSTOM})'], { env: config.env });
    assert.deepEqual(JSON.parse(result.stdout), { node: h.local, custom: 'retained' });
    for (const explicit of [{ request: 'launch', runtimeExecutable: '/custom/node' }, { request: 'launch', runtimeVersion: '20' }, { request: 'attach' }]) {
      assert.equal(await provider.resolveDebugConfigurationWithSubstitutedVariables(undefined, explicit), explicit);
    }
  }
  h.configuration.nodePath = path.join(h.directory, 'missing'); h.change();
  assert.match((await h.commands.get('studio.internalGetNodeRuntime')()).error, /Cannot run Node/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.collection.mutations.length, 0); assert.equal(h.errors.length, 1);
});

test('new runtime requests revalidate an executable removed after a successful resolution', async t => {
  const h = await host(t);
  h.configuration.nodePath = h.local; h.change();
  assert.equal((await h.commands.get('studio.internalGetNodeRuntime')()).path, h.local);
  await rm(h.local);
  assert.match((await h.commands.get('studio.internalGetNodeRuntime')()).error, /Cannot run Node/);
  await assert.rejects(h.commands.get('studio.internalResolveNodeTask')(), /Cannot run Node/);
});

test('zsh shell integration restores the selected Node after an nvm-style startup override', { skip: process.platform !== 'darwin' }, async t => {
  const h = await host(t), other = path.join(h.directory, 'nvm-bin'), user = path.join(h.directory, 'user');
  await mkdir(other); await mkdir(user);
  await writeFile(path.join(other, 'node'), '#!/bin/sh\necho wrong-nvm-node\n', { mode: 0o755 });
  await writeFile(path.join(user, '.zshrc'), 'export PATH="$NVM_TEST_BIN:/usr/bin:/bin"\n');
  const script = path.resolve('upstream/vscode/src/vs/workbench/contrib/terminal/common/scripts/shellIntegration-rc.zsh');
  const result = await execute('/bin/zsh', ['-f', '-c', 'setopt RCS; source "$INTEGRATION_SCRIPT" >/dev/null; node -p process.execPath'], {
    env: { PATH: '/usr/bin:/bin', USER_ZDOTDIR: user, ZDOTDIR: user, NVM_TEST_BIN: other, VSCODE_INJECTION: '1',
      INTEGRATION_SCRIPT: script, VSCODE_ENV_PREPEND: `PATH=${path.dirname(h.local)}\\x3a` },
  });
  assert.equal(result.stdout.trim(), h.local);
});
