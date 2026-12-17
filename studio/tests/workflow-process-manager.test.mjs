import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { register } from 'tsx/esm/api';
import { optionalNativeExternals } from '../scripts/node-extension-build.mjs';

register();
const source = fileURLToPath(new URL('../extensions/studio-workstation/src/', import.meta.url));
const { ProjectProcessManager } = await import('../extensions/studio-workstation/src/workflow-process-client.ts');
const { processDirectory, processProtocol, proof, readFrames, send } = await import('../extensions/studio-workstation/src/workflow-process-ipc.ts');
const { startProjectCli } = await import('../extensions/studio-workstation/src/workflow-cli-process.ts');
const { startStudioControlBridge } = await import('../extensions/studio-workstation/src/studio-control-bridge.ts');

test('a detached project survives a host exit, shares compatible leases, and refreshes user models on reattach', { timeout: 30_000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-process-manager-')));
  const service = path.join(root, 'service.cjs'), client = path.join(root, 'client.cjs');
  const project = path.join(root, 'project'), cli = path.join(project, 'node_modules', '@steamharness', 'cli');
  const data = path.join(root, 'owner-a'), otherData = path.join(root, 'owner-b');
  const manager = new ProjectProcessManager(data, service), other = new ProjectProcessManager(otherData, service);
  const signal = AbortSignal.timeout(25_000), clients = [];
  let window;
  t.after(async () => {
    if (window && window.exitCode === null && window.signalCode === null) { const exited = once(window, 'exit'); window.kill('SIGKILL'); await exited; }
    await Promise.all(clients.map(session => session.close()));
    await Promise.all([manager, other].map(owner => owner.stop(AbortSignal.timeout(10_000))));
    const cleanup = AbortSignal.timeout(15_000);
    // A detached manager can still hold its working directory until the idle sweep.
    for (const owner of [data, otherData]) {
      const endpoint = path.join(owner, '.studio-processes', 'endpoint.json');
      while (await stat(endpoint).then(() => true, error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      })) await delay(50, undefined, { signal: cleanup });
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const transientEndpointLock = process.platform === 'win32' ? { js: `
    const auditFs = require('node:fs/promises');
    const renameEndpoint = auditFs.rename;
    let endpointLocked = true;
    auditFs.rename = async (from, to) => {
      if (endpointLocked && require('node:path').basename(to) === 'endpoint.json') {
        endpointLocked = false;
        throw Object.assign(new Error('Endpoint is temporarily locked'), { code: 'EPERM' });
      }
      return renameEndpoint(from, to);
    };
  ` } : undefined;
  await Promise.all([
    build({ entryPoints: [path.join(source, 'workflow-process-service.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: service, banner: transientEndpointLock }),
    build({ stdin: { resolveDir: source, contents: `export { startProjectCli } from './workflow-cli-process'; export { ProjectProcessManager } from './workflow-process-client';` },
      bundle: true, platform: 'node', external: optionalNativeExternals, format: 'cjs', outfile: client }),
    mkdir(cli, { recursive: true }),
  ]);
  const invalidEndpoint = async (owner, content) => {
    const directory = path.join(owner, '.studio-processes');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(path.join(directory, 'endpoint.json'), content, { mode: 0o600 });
  };
  await invalidEndpoint(data, '{');
  await invalidEndpoint(otherData, JSON.stringify({ version: 0, port: 1, secret: 'a'.repeat(64) }));
  await writeFile(path.join(cli, 'package.json'), JSON.stringify({ name: '@steamharness/cli', version: '1.0.0', bin: './fixture.cjs' }));
  const id = 'f31ce55e-efd1-4d89-8b7a-bab252c0338d', entries = [{ entryId: 'main' }, { entryId: 'other' }];
  const completed = path.join(root, 'finished.txt'), gate = path.join(root, 'release.txt');
  const settings = (...models) => ({ agent: { permissionPolicy: 'auto', models: models.map(model => ({
    id: model, name: model, model, source: 'system', credentialId: 'system-provider',
  })) } });
  const originalSettings = settings('default-model', 'removed-model');
  const refreshedSettings = settings('default-model', 'new-model');
  await writeFile(path.join(cli, 'fixture.cjs'), `const { createServer } = require('node:http'), { existsSync, appendFileSync } = require('node:fs');
    let auth, work, userSettings, status = 'idle', detachments = 0;
    const server = createServer(async (req, res) => {
      if (req.url === '/user-settings') return res.end(JSON.stringify(userSettings));
      if (req.url === '/detachments') return res.end(JSON.stringify(detachments));
      if (req.url === '/start' && status === 'idle') {
        status = 'running';
        work = setInterval(() => {
          if (!existsSync(${JSON.stringify(gate)})) return;
          clearInterval(work); status = 'done'; appendFileSync(${JSON.stringify(completed)}, process.pid + '\\n');
        }, 50);
      }
      if (req.url === '/control') {
        const reply = await fetch(process.env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL, { method: 'POST', headers: {
          Authorization: 'Bearer ' + process.env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN, 'Content-Type': 'application/json'
        }, body: JSON.stringify({ operation: 'test', input: {} }) });
        return res.end(await reply.text());
      }
      res.end(JSON.stringify({ pid: process.pid, status, auth }));
    });
    const lines = require('node:readline').createInterface({ input: process.stdin });
    lines.once('line', () => server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ type: 'ready', protocolVersion: 1,
      hostProtocolVersion: 1, localStorageVersion: 2, accountProtocolVersion: 1, entriesProtocolVersion: 1, userSettingsProtocolVersion: 1,
      assistantProtocolVersion: 1,
      studioDetachProtocolVersion: process.env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL ? undefined : 1,
      url: 'http://127.0.0.1:' + server.address().port
      + '/entries/main/#session=' + 'a'.repeat(64), project: { id: ${JSON.stringify(id)}, entries: ${JSON.stringify(entries)} } }))));
    lines.on('line', line => { const msg = JSON.parse(line); if (msg.type === 'auth') auth = msg.connection?.accessToken;
      if (msg.type === 'studio-detached') detachments++;
      if (msg.type === 'configure' || msg.type === 'user-settings') userSettings = msg.userSettings;
      if (msg.type === 'close') { clearInterval(work); server.close(); lines.close(); process.stdin.pause(); } });`);
  const options = { projectDir: project, dataDir: data, nodePath: process.execPath, theme: 'dark', surface: 'editor', expectedProjectId: id, entryId: 'main' };
  const managed = { key: 'project/editor', sources: [project], release: false, entries };
  const request = async (url, route = '/') => (await fetch(new URL(route, url), { signal })).json();
  const until = async (read, lifetime = signal) => {
    for (;;) {
      lifetime.throwIfAborted();
      const value = await read();
      if (value) return value;
      await delay(50, undefined, { signal: lifetime });
    }
  };
  const waitForSettings = async (url, expected) => {
    const expectedIds = expected.agent.models.map(({ id }) => id);
    const published = await until(async () => {
      const current = await request(url, '/user-settings');
      return JSON.stringify(current.agent.models.map(({ id }) => id)) === JSON.stringify(expectedIds) ? current : undefined;
    }, AbortSignal.any([signal, AbortSignal.timeout(3_000)]));
    assert.deepEqual(published, expected);
  };
  // A separate process stands in for the native UI's Node extension host. Its
  // socket (including stdio to the test) disappears on a real abrupt exit.
  window = spawn(process.execPath, ['-e', `const { startProjectCli, ProjectProcessManager } = require(${JSON.stringify(client)});
    startProjectCli({ ...${JSON.stringify({ ...options, userSettings: originalSettings })}, managed: { ...${JSON.stringify(managed)}, manager: new ProjectProcessManager(${JSON.stringify(data)}, ${JSON.stringify(service)}) } })
      .then(session => process.send(session.ready.url)).catch(error => { console.error(error); process.exitCode = 1; });`],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const [url] = await once(window, 'message', { signal });
  const connect = async (manager, entryId = 'main', studioControl, userSettings) => {
    const session = await startProjectCli({ ...options, entryId, studioControl, userSettings, dataDir: manager === other ? otherData : data, signal,
      managed: { ...managed, key: studioControl ? 'project/control' : managed.key, manager } });
    clients.push(session);
    // A workbench sends its current snapshot after each lease is ready.
    if (userSettings) session.updateUserSettings(userSettings);
    return session;
  };
  const attached = await connect(manager, 'other');
  assert.equal(new URL(attached.ready.url).pathname, '/entries/other/');
  const original = await request(attached.ready.url, '/start');
  assert.equal(original.pid, (await request(url)).pid);
  assert.deepEqual(await manager.activityOrigins(signal), [{ pid: original.pid, projectId: id, directory: project }]);
  attached.updateAuth({ serverUrl: 'https://test.invalid', accessToken: 'first-host' });
  await until(async () => (await request(url)).auth === 'first-host');
  await attached.close();
  assert.equal(await request(url, '/detachments'), 0);
  const exited = once(window, 'exit', { signal }); window.kill('SIGKILL'); await exited;
  assert.equal(await until(() => request(url, '/detachments')), 1);
  assert.deepEqual(await request(url, '/user-settings'), originalSettings);
  const resumed = await connect(manager, 'main', undefined, refreshedSettings);
  await waitForSettings(resumed.ready.url, refreshedSettings);
  const otherLease = await connect(manager, 'other', undefined, originalSettings);
  await waitForSettings(resumed.ready.url, originalSettings);
  await otherLease.close();
  resumed.updateUserSettings(refreshedSettings);
  await waitForSettings(resumed.ready.url, refreshedSettings);
  assert.deepEqual(await request(resumed.ready.url), { pid: original.pid, status: 'running', auth: 'first-host' });
  resumed.updateAuth({ serverUrl: 'https://test.invalid', accessToken: 'same-account-new-session' });
  await resumed.close();
  await writeFile(gate, 'go');
  assert.equal(await until(() => readFile(completed, 'utf8').catch(() => '')), `${original.pid}\n`);
  const isolated = await connect(other);
  const isolatedPid = (await request(isolated.ready.url)).pid;
  assert.notEqual(isolatedPid, original.pid);
  assert.deepEqual(await other.activityOrigins(signal), [{ pid: isolatedPid, projectId: id, directory: project }]);
  assert.equal((await request(isolated.ready.url)).auth, undefined);
  const retained = await connect(manager);
  assert.equal((await request(retained.ready.url)).status, 'done');
  // The Assistant has its own CLI, with the target in both its resource list and workspace roots.
  const assistantDirectory = path.join(root, 'assistant');
  await cp(cli, path.join(assistantDirectory, 'node_modules', '@steamharness', 'cli'), { recursive: true });
  const connectAssistant = async (key = 'assistant') => {
    const session = await startProjectCli({ ...options, projectDir: assistantDirectory, surface: 'assistant', signal,
      assistant: { roots: [{ uri: 'file:///workspace', folderPath: project, name: 'Workspace' }], workdir: project }, resourceProjects: [project],
      managed: { ...managed, manager, key, sources: [assistantDirectory, project] } });
    clients.push(session);
    return session;
  };
  const assistant = await connectAssistant();
  await rm(gate);
  const { pid: assistantPid } = await request(assistant.ready.url, '/start');
  const hold = await manager.hold(project, signal, 'runtime');
  try {
    await retained.retired;
    await retained.closed;
    await assert.rejects(connect(manager), /being upgraded/);
    assert.deepEqual(await request(assistant.ready.url), { pid: assistantPid, status: 'running' });
    const attachedAssistant = await connectAssistant();
    assert.equal((await request(attachedAssistant.ready.url)).pid, assistantPid);
    await attachedAssistant.close();
    const newAssistant = await connectAssistant('assistant/new');
    assert.notEqual((await request(newAssistant.ready.url)).pid, assistantPid);
    await newAssistant.close();
    await writeFile(gate, 'go');
    await until(async () => (await request(assistant.ready.url)).status === 'done');
    assert.equal((await request(isolated.ready.url)).status, 'idle');
  } finally { hold.dispose(); }

  const installation = await connect(manager);
  const storeHold = await manager.hold(project, signal, { keepAssistant: assistantDirectory });
  try {
    await installation.closed;
    await assert.rejects(connect(manager), /being upgraded/);
    assert.deepEqual(await request(assistant.ready.url), { pid: assistantPid, status: 'done' });
  } finally { storeHold.dispose(); }

  const projectHold = await manager.hold(project, signal);
  try {
    await assistant.retired;
    await assistant.closed;
    await assert.rejects(connectAssistant(), /being upgraded/);
  } finally { projectHold.dispose(); }

  // UI-only calls get a new host handler on attach without changing the CLI.
  const bridge = await startStudioControlBridge(async () => 'first window', signal);
  const first = await connect(manager, 'main', bridge);
  assert.deepEqual(await request(first.ready.url, '/control'), { ok: true, value: 'first window' });
  await first.close(); await bridge.close();
  const unavailable = await request(first.ready.url, '/control');
  assert.equal(unavailable.error?.code, 'STUDIO_CONTROL_UNAVAILABLE');
  const secondBridge = await startStudioControlBridge(async () => 'reopened window', signal);
  const second = await connect(manager, 'main', secondBridge);
  assert.equal(new URL(first.ready.url).origin, new URL(second.ready.url).origin);
  assert.equal(await request(second.ready.url, '/detachments'), 0);
  assert.deepEqual(await request(second.ready.url, '/control'), { ok: true, value: 'reopened window' });
  await manager.stop(signal); await second.closed; await secondBridge.close();
  assert.equal((await request(isolated.ready.url)).status, 'idle');
});

test('a manager from an older Studio build never receives a broad hold for a runtime upgrade', async t => {
  const data = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-process-legacy-')));
  const secret = 'b'.repeat(64), nonce = 'c'.repeat(64), operations = [], sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    readFrames(socket, frame => {
      if (frame.type === 'hello') send(socket, { type: 'hello', nonce, proof: proof(secret, 'server', frame.nonce) });
      else if (frame.type !== 'authenticate') { operations.push(frame.type); send(socket, { type: 'ok' }); }
    });
  });
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    await rm(data, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const directory = await processDirectory(data, true);
  await writeFile(path.join(directory, 'endpoint.json'), JSON.stringify({ version: processProtocol, port: server.address().port, secret }), { mode: 0o600 });
  const manager = new ProjectProcessManager(data, path.join(data, 'unused.cjs'));
  const signal = AbortSignal.timeout(3_000);
  await assert.rejects(manager.hold(data, signal, 'runtime'), /older Studio project manager/);
  await assert.rejects(manager.hold(data, signal, { keepAssistant: data }), /older Studio project manager/);
  const hold = await manager.hold(data, signal);
  hold.dispose();
  assert.deepEqual(operations, ['hold']);
});
