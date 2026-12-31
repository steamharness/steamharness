import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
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
const { ProjectGrants } = await import('../extensions/studio-workstation/src/project-grants.ts');
const { projectAccess } = await import('../extensions/studio-workstation/src/project-access-node.ts');

test('a staged Windows update retires only detached projects with fresh idle reports', { skip: process.platform !== 'win32', timeout: 30_000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-update-idle-')));
  const service = path.join(root, 'manager.cjs'), activity = path.join(root, 'activity');
  const manager = new ProjectProcessManager(root, service);
  const endpoint = path.join(root, '.studio-processes', 'endpoint.json');
  const signal = AbortSignal.timeout(18_000);
  const closed = async lifetime => {
    while (await stat(endpoint).then(() => true, error => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    })) await delay(50, undefined, { signal: lifetime });
  };
  let client;
  t.after(async () => {
    client?.kill();
    await manager.stop(AbortSignal.timeout(5000)).catch(() => undefined);
    await closed(AbortSignal.timeout(8000));
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(activity);
  await build({ entryPoints: [path.join(source, 'workflow-process-service.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: service,
    define: { 'process.versions.electron': '"fixture"', 'process.execPath': JSON.stringify(path.join(root, 'Studio.exe')) },
    banner: { js: 'const setInterval = (fn, ms) => globalThis.setInterval(fn, ms === 5000 ? 100 : ms);' } });
  const projectId = '00000000-0000-4000-8000-000000000001';
  const ready = { type: 'ready', project: { id: projectId, entries: [{ entryId: 'main' }] },
    url: 'http://127.0.0.1:1234/entries/main/#session=' + 'a'.repeat(64) };
  const cli = `require('node:readline').createInterface({ input: process.stdin }).on('line', text => {
    if (JSON.parse(text).type === 'configure') console.log(JSON.stringify(${JSON.stringify(ready)}));
    else if (JSON.parse(text).type === 'close') process.exit(0);
  });`;
  client = await manager.launch({ key: 'a'.repeat(64), command: process.execPath, args: ['-e', cli], env: {},
    directory: root, entryId: 'main', projectId, activityRoots: [activity], sources: [root] }, signal);
  const attached = once(client.stdout, 'data', { signal });
  client.stdin.write(JSON.stringify({ type: 'configure' }) + '\n');
  await attached;
  const [original] = await manager.activityOrigins(signal);
  const report = (value = {}) => writeFile(path.join(activity, 'main.json'), JSON.stringify({
    version: 1, pid: original.pid, projectId, entryId: 'main', updatedAt: Date.now(), runs: [], ...value,
  }));
  const alive = async () => {
    await delay(350, undefined, { signal });
    assert.deepEqual(await manager.activityOrigins(signal), [original]);
  };
  await report();
  await writeFile(path.join(root, 'updating_version'), 'staged');
  await alive(); // An attached window keeps its lease.
  const detached = once(client, 'close', { signal });
  client.kill();
  await detached;
  await alive(); // The previous report predates detachment.
  for (const value of [{ queued: 1 }, { runs: [{ status: 'running' }] }, { runs: [{ status: 'waiting_for_input' }] }]) {
    await report(value);
    await alive();
  }
  await rm(path.join(root, 'updating_version'));
  await report();
  await alive(); // Without setup, retain the ordinary reconnection window.
  await writeFile(path.join(root, 'updating_version'), 'staged');
  await closed(signal);
});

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
  const expandedSettings = settings('new-model', 'default-model', 'removed-model');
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
      assistantProtocolVersion: 1, traceModelRequestProtocolVersion: 1, studioBotGitVersion: 1,
      studioDetachProtocolVersion: process.env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL ? undefined : 1,
      url: 'http://127.0.0.1:' + server.address().port
      + '/entries/main/#session=' + 'a'.repeat(64), project: { id: ${JSON.stringify(id)}, entries: ${JSON.stringify(entries)} } }))));
    lines.on('line', line => { const msg = JSON.parse(line); if (msg.type === 'auth') auth = msg.connection?.accessToken;
      if (msg.type === 'studio-detached') detachments++;
      if (msg.type === 'configure' || msg.type === 'user-settings') userSettings = msg.userSettings;
      if (msg.type === 'studio-bot-git') console.log(JSON.stringify({ type: msg.type, requestId: msg.requestId, value: { entry: msg.entryId, ticket: msg.input.ticket } }));
      if (msg.type === 'trace-model-request') console.log(JSON.stringify({ type: msg.type, requestId: msg.requestId, request: userSettings }));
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

  resumed.updateUserSettings(expandedSettings);
  await waitForSettings(resumed.ready.url, expandedSettings);
  // The second window hears the default change before refreshing its own catalogue.
  // Use a reply on the same stdio stream to read settings after its update is processed.
  const ticket = 'test-preview';
  assert.deepEqual(await otherLease.gitCommand('other', { action: 'fetch', ticket }), { entry: 'other', ticket });
  const readSettingsAfterUpdate = () => otherLease.readModelRequest('other', { sessionId: 'fixture', messageId: 'fixture', executionId: 'fixture' });
  otherLease.updateUserSettings(originalSettings);
  assert.deepEqual(await readSettingsAfterUpdate(), expandedSettings);
  otherLease.updateUserSettings(settings('removed-model', 'default-model'));
  assert.deepEqual(await readSettingsAfterUpdate(), settings('removed-model', 'new-model', 'default-model'));

  resumed.updateUserSettings(refreshedSettings);
  await waitForSettings(resumed.ready.url, refreshedSettings);
  await otherLease.close();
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

test('shared managed CLI routes projectAccess prompts, credentials, and control to the focused window and survives first-window close', { timeout: 30_000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-process-multi-window-')));
  const service = path.join(root, 'service.cjs');
  const project = path.join(root, 'project'), cli = path.join(project, 'node_modules', '@steamharness', 'cli');
  const data = path.join(root, 'owner-a');
  const manager = new ProjectProcessManager(data, service);
  const signal = AbortSignal.timeout(25_000);
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await Promise.resolve(cleanup()).catch(() => undefined);
    await manager.stop(AbortSignal.timeout(10_000)).catch(() => undefined);
    const wait = AbortSignal.timeout(15_000);
    const endpoint = path.join(data, '.studio-processes', 'endpoint.json');
    while (await stat(endpoint).then(() => true, error => error.code !== 'ENOENT')) await delay(50, undefined, { signal: wait });
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await Promise.all([
    build({ entryPoints: [path.join(source, 'workflow-process-service.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: service }),
    mkdir(cli, { recursive: true }),
  ]);
  await writeFile(path.join(cli, 'package.json'), JSON.stringify({ name: '@steamharness/cli', version: '1.0.0', bin: './fixture.cjs' }));
  const id = '9b22f4d4-68d0-4f7c-8290-9f5c2d96c8d1', entries = [{ entryId: 'main', type: 'bot', name: 'Bot' }];
  await writeFile(path.join(cli, 'fixture.cjs'), `const { createServer } = require('node:http'), { randomUUID } = require('node:crypto');
    let auth, userSettings, authUpdates = 0, settingsUpdates = 0;
    const pendingCredentials = new Map();
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/state') return res.end(JSON.stringify({ pid: process.pid, auth, userSettings, authUpdates, settingsUpdates }));
      if (url.pathname === '/me') {
        const reply = await fetch(auth.connection.serverUrl + '/api/auth/me', { headers: { Authorization: 'Bearer ' + auth.connection.accessToken } });
        res.statusCode = reply.status;
        return res.end(await reply.text());
      }
      if (url.pathname === '/catalog') {
        const reply = await fetch(auth.systemAiConnection.serverUrl + '/api/ai/catalog', { headers: { Authorization: 'Bearer ' + auth.systemAiConnection.accessToken } });
        res.statusCode = reply.status;
        return res.end(await reply.text());
      }
      if (url.pathname === '/system-call') {
        const token = url.searchParams.get('token');
        const reply = await fetch(auth.systemAiConnection.serverUrl + '/system/v1/responses', {
          method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'deepseek-v4', stream: true }),
        });
        res.statusCode = reply.status;
        return res.end(await reply.text());
      }
      if (url.pathname === '/custom-call') {
        const model = userSettings.agent.models.find(m => m.source === 'third-party');
        const reply = await fetch(model.baseUrl + '/chat/completions', {
          method: 'POST', headers: { Authorization: 'Bearer ' + model.apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: model.model }),
        });
        res.statusCode = reply.status;
        return res.end(await reply.text());
      }
      if (url.pathname === '/control') {
        const reply = await fetch(process.env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL, {
          method: 'POST', headers: { Authorization: 'Bearer ' + process.env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN, 'Content-Type': 'application/json' },
          body: JSON.stringify({ operation: 'test', input: {} }),
        });
        return res.end(await reply.text());
      }
      if (url.pathname === '/bot-credential') {
        const cid = randomUUID();
        const result = await new Promise(resolve => {
          pendingCredentials.set(cid, resolve);
          console.log(JSON.stringify({ type: 'bot-credential-request', id: cid, entryId: 'main', action: 'manage' }));
        });
        return res.end(JSON.stringify({ result }));
      }
      res.statusCode = 404; res.end();
    });
    const lines = require('node:readline').createInterface({ input: process.stdin });
    lines.once('line', () => server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({
      type: 'ready', protocolVersion: 1, hostProtocolVersion: 1, localStorageVersion: 2, accountProtocolVersion: 1,
      entriesProtocolVersion: 1, userSettingsProtocolVersion: 1, systemAiConnectionProtocolVersion: 2,
      projectAuthorizationProtocolVersion: 1, botCredentialProtocolVersion: 1, studioDetachProtocolVersion: 1,
      url: 'http://127.0.0.1:' + server.address().port + '/entries/main/#session=' + 'a'.repeat(64),
      project: { id: ${JSON.stringify(id)}, name: 'Tech Lead', entries: ${JSON.stringify(entries)} },
    }))));
    lines.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.type === 'auth') { auth = msg; authUpdates++; }
      if (msg.type === 'user-settings') { userSettings = msg.userSettings; settingsUpdates++; }
      if (msg.type === 'bot-credential-result') { const resolve = pendingCredentials.get(msg.id); pendingCredentials.delete(msg.id); resolve?.(msg.status ?? msg.result); }
      if (msg.type === 'close') { server.close(); lines.close(); process.stdin.pause(); }
    });`);

  const target = { id, directory: project, name: 'Tech Lead', source: 'local' };
  const serverConnection = { serverUrl: 'https://server.invalid', accessToken: 'server-secret' };
  const customModel = { id: 'custom-1', source: 'third-party', name: 'Custom', apiKind: 'openai-completions', model: 'custom-v1', baseUrl: 'https://custom.invalid/v1', apiKey: 'custom-secret' };
  const rawSettings = { agent: { permissionPolicy: 'auto', models: [customModel] } };
  const digest = value => createHash('sha256').update(value).digest('hex');

  const createWindow = async (label, initiallyFocused) => {
    let focused = initiallyFocused;
    const focusListeners = new Set();
    let savedGrants;
    const prompts = [];
    const credentialPrompts = [];
    const life = new AbortController();
    const grants = new ProjectGrants(
      { onDidChange: () => ({ dispose() {} }), get: async () => savedGrants, store: async (_k, value) => { savedGrants = value; } },
      () => 'owner-a', digest,
      { showWarningMessage: async message => { prompts.push(message); return 'Allow once'; } },
      () => {},
    );
    const bridge = await startStudioControlBridge(async () => label, signal);
    const session = await startProjectCli({
      projectDir: project, dataDir: data, nodePath: process.execPath, theme: 'dark', surface: 'editor',
      expectedProjectId: id, entryId: 'main', signal, studioControl: bridge,
      botCredentials: async () => { credentialPrompts.push(label); return 'managed'; },
      windowFocus: {
        focused: () => focused,
        onDidFocus: listener => { focusListeners.add(listener); return () => focusListeners.delete(listener); },
      },
      managed: { manager, key: 'multi-window/editor', sources: [project], release: false, entries },
    });
    const relay = await projectAccess({
      target, grants, trustedBuiltin: false, background: false, signal: life.signal,
      current: async () => true,
      onRotation: (_capability, connections) => { session.updateAuth(...connections); },
      fetcher: async (url, init) => {
        if (url.pathname === '/api/auth/me') return Response.json({ errCode: 0, data: { profile: { userId: 'u1', email: null, displayName: label } } });
        if (url.pathname === '/api/ai/catalog') {
          if (holdCatalog && label === 'dev-window') {
            catalogStarted.resolve();
            await resumeCatalog.promise;
          }
          return Response.json({ errCode: 0, data: { credentials: [{
            id: 'sys', name: 'System', models: ['deepseek-v4'], modelDetails: [], platform: 'steamharness',
            providerType: 'openai-responses', proxyPath: '/api/ai/proxy/v1', credentialToken: `upstream-${label}`, expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          }] } });
        }
        if (url.pathname === '/api/ai/proxy/v1/responses') {
          return new Response(`data: {"window":"${label}","auth":"${init.headers.Authorization}"}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
        }
        return Response.json({ window: label });
      },
    });
    const [projectAuth, aiAuth] = relay.auth(serverConnection, serverConnection);
    session.updateAuth(projectAuth, aiAuth);
    session.updateUserSettings(relay.settings(rawSettings));
    const close = async () => {
      life.abort(); grants.dispose(); relay.close(); await session.close(); await bridge.close();
    };
    cleanups.push(close);
    return {
      label, session, relay, grants, prompts, credentialPrompts, close,
      focus: () => { focused = true; for (const listener of focusListeners) listener(); },
      blur: () => { focused = false; },
    };
  };

  const catalogStarted = Promise.withResolvers(), resumeCatalog = Promise.withResolvers();
  let holdCatalog = false;
  const dev = await createWindow('dev-window', true);
  const until = async read => {
    for (;;) {
      signal.throwIfAborted();
      const value = await read();
      if (value) return value;
      await delay(25, undefined, { signal });
    }
  };
  const api = async route => {
    const response = await fetch(new URL(route, dev.session.ready.url), { signal });
    return { status: response.status, text: await response.text() };
  };
  const state0 = await until(async () => {
    const s = JSON.parse((await api('/state')).text);
    return s.auth?.systemAiConnection && s.userSettings?.agent?.models?.length ? s : undefined;
  });

  // Workbench opens second while focused — shares the exact same CLI process without churning CLI auth/settings.
  dev.blur();
  const workbench = await createWindow('workbench-window', true);
  assert.equal(new URL(workbench.session.ready.url).origin, new URL(dev.session.ready.url).origin);
  await delay(80, undefined, { signal });
  const state1 = JSON.parse((await api('/state')).text);
  assert.equal(state1.pid, state0.pid);
  assert.equal(state1.authUpdates, state0.authUpdates);
  assert.equal(state1.settingsUpdates, state0.settingsUpdates);

  // System AI catalog + streaming model call prompt ONLY the focused workbench window, never the background dev window.
  const catalog1 = await api('/catalog');
  assert.equal(catalog1.status, 200);
  assert.equal(dev.prompts.length, 0);
  assert.equal(workbench.prompts.length, 1);
  const cred1 = JSON.parse(catalog1.text).data.credentials[0].credentialToken;
  const stream1 = await api(`/system-call?token=${cred1}`);
  assert.equal(stream1.status, 200);
  assert.match(stream1.text, /"window":"workbench-window"/);
  assert.equal(dev.prompts.length, 0);

  // Bot credential prompts and Studio Control also follow the focused workbench window.
  assert.equal(JSON.parse((await api('/control')).text).value, 'workbench-window');
  assert.equal(JSON.parse((await api('/bot-credential')).text).result, 'managed');
  assert.deepEqual(dev.credentialPrompts, []);
  assert.deepEqual(workbench.credentialPrompts, ['workbench-window']);

  // Custom model requests also prompt ONLY the focused workbench window.
  const custom1 = await api('/custom-call');
  assert.equal(custom1.status, 200);
  assert.deepEqual(JSON.parse(custom1.text), { window: 'workbench-window' });
  assert.equal(dev.prompts.length, 0);
  assert.equal(workbench.prompts.length, 2);

  // Focusing the dev window redirects subsequent prompts without churning CLI auth/settings.
  workbench.blur();
  dev.focus();
  await delay(50, undefined, { signal });
  const catalog2 = await api('/catalog');
  assert.equal(catalog2.status, 200);
  assert.equal(dev.prompts.length, 1);
  assert.equal(JSON.parse((await api('/state')).text).authUpdates, state0.authUpdates);
  assert.equal(JSON.parse((await api('/control')).text).value, 'dev-window');

  // Closing the first-attached dev window leaves workbench fully functional (never hitting dev's closed relay port).
  holdCatalog = true;
  const interrupted = api('/catalog');
  await catalogStarted.promise;
  await dev.close();
  resumeCatalog.resolve();
  assert.ok([403,502].includes((await interrupted).status), 'detaching an owner must settle a pending lookup');
  await delay(50, undefined, { signal });
  const catalogAfterClose = await api('/catalog');
  assert.equal(catalogAfterClose.status, 200);
  const credAfterClose = JSON.parse(catalogAfterClose.text).data.credentials[0].credentialToken;
  const streamAfterClose = await api(`/system-call?token=${credAfterClose}`);
  assert.equal(streamAfterClose.status, 200);
  assert.match(streamAfterClose.text, /"window":"workbench-window"/);
  const customAfterClose = await api('/custom-call');
  assert.equal(customAfterClose.status, 200);
  assert.deepEqual(JSON.parse(customAfterClose.text), { window: 'workbench-window' });
  // Project account lookup requires explicit account grant on workbench (Allow once does not leak from dev).
  assert.equal((await api('/me')).status, 403);
  assert.equal(await workbench.relay.allowed('account', true), true);
  const meAfterGrant = await api('/me');
  assert.equal(meAfterGrant.status, 200);
  assert.equal(JSON.parse(meAfterGrant.text).data.profile.displayName, 'workbench-window');

  // Revoking System AI in workbench rotates the relay and immediately rejects the previously minted credential token.
  const systemGrant = (await workbench.grants.list()).find(row => row.capability === 'system');
  assert.ok(systemGrant);
  await workbench.grants.revoke(systemGrant.id);
  await delay(50, undefined, { signal });
  assert.equal((await api(`/system-call?token=${credAfterClose}`)).status, 403);
});

test('shared managed CLI forwards Gemini protocol negotiation, cache bypass, and x-goog-api-key streaming through ProjectAccessProxy', { timeout: 30_000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-process-gemini-')));
  const service = path.join(root, 'service.cjs');
  const project = path.join(root, 'project'), cli = path.join(project, 'node_modules', '@steamharness', 'cli');
  const data = path.join(root, 'owner-gemini');
  const manager = new ProjectProcessManager(data, service);
  const signal = AbortSignal.timeout(25_000);
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await Promise.resolve(cleanup()).catch(() => undefined);
    await manager.stop(AbortSignal.timeout(10_000)).catch(() => undefined);
    const wait = AbortSignal.timeout(15_000);
    const endpoint = path.join(data, '.studio-processes', 'endpoint.json');
    while (await stat(endpoint).then(() => true, error => error.code !== 'ENOENT')) await delay(50, undefined, { signal: wait });
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await Promise.all([
    build({ entryPoints: [path.join(source, 'workflow-process-service.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: service }),
    mkdir(cli, { recursive: true }),
  ]);
  await writeFile(path.join(cli, 'package.json'), JSON.stringify({ name: '@steamharness/cli', version: '1.0.0', bin: './fixture.cjs' }));
  const id = '9b22f4d4-68d0-4f7c-8290-9f5c2d96c8d2', entries = [{ entryId: 'main', type: 'bot', name: 'Bot' }];
  await writeFile(path.join(cli, 'fixture.cjs'), `const { createServer } = require('node:http');
    let auth;
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/state') return res.end(JSON.stringify({ auth }));
      if (url.pathname === '/catalog') {
        const headers = { Authorization: 'Bearer ' + auth.systemAiConnection.accessToken };
        const proto = url.searchParams.get('protocol');
        if (proto) headers['X-SteamHarness-AI-Protocol'] = proto;
        if (url.searchParams.get('fresh') === '1') headers['Cache-Control'] = 'no-cache';
        const reply = await fetch(auth.systemAiConnection.serverUrl + '/api/ai/catalog', { headers });
        res.statusCode = reply.status;
        return res.end(await reply.text());
      }
      if (url.pathname === '/gemini-call') {
        const token = url.searchParams.get('token');
        const model = url.searchParams.get('model') || 'gemini-4-neon';
        const reply = await fetch(auth.systemAiConnection.serverUrl + '/system/v1beta/models/' + model + ':streamGenerateContent?alt=sse', {
          method: 'POST',
          headers: { 'x-goog-api-key': token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }),
        });
        res.statusCode = reply.status;
        return res.end(await reply.text());
      }
      res.statusCode = 404; res.end();
    });
    const lines = require('node:readline').createInterface({ input: process.stdin });
    lines.once('line', () => server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({
      type: 'ready', protocolVersion: 1, hostProtocolVersion: 1, localStorageVersion: 2, accountProtocolVersion: 1,
      entriesProtocolVersion: 1, userSettingsProtocolVersion: 1, systemAiConnectionProtocolVersion: 2,
      projectAuthorizationProtocolVersion: 1, studioDetachProtocolVersion: 1,
      url: 'http://127.0.0.1:' + server.address().port + '/entries/main/#session=' + 'a'.repeat(64),
      project: { id: ${JSON.stringify(id)}, name: 'Gemini Bot', entries: ${JSON.stringify(entries)} },
    }))));
    lines.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.type === 'auth') auth = msg;
      if (msg.type === 'close') { server.close(); lines.close(); process.stdin.pause(); }
    });`);

  const target = { id, directory: project, name: 'Gemini Bot', source: 'local' };
  const serverConnection = { serverUrl: 'https://server.invalid', accessToken: 'server-secret' };
  const digest = value => createHash('sha256').update(value).digest('hex');
  const life = new AbortController();
  let savedGrants;
  const grants = new ProjectGrants(
    { onDidChange: () => ({ dispose() {} }), get: async () => savedGrants, store: async (_k, value) => { savedGrants = value; } },
    () => 'owner-gemini', digest,
    { showWarningMessage: async () => 'Always allow' },
    () => {},
  );
  const session = await startProjectCli({
    projectDir: project, dataDir: data, nodePath: process.execPath, theme: 'dark', surface: 'editor',
    expectedProjectId: id, entryId: 'main', signal,
    managed: { manager, key: 'gemini/editor', sources: [project], release: false, entries },
  });
  let includeCarbon = false;
  let upstreamCatalogReads = 0;
  let upstreamGeminiPosts = 0;
  const relay = await projectAccess({
    target, grants, trustedBuiltin: true, background: false, signal: life.signal,
    current: async () => true,
    onRotation: (_capability, connections) => { session.updateAuth(...connections); },
    fetcher: async (url, init) => {
      const headers = new Headers(init?.headers);
      if (url.pathname === '/api/ai/catalog') {
        upstreamCatalogReads++;
        assert.equal(headers.get('x-steamharness-ai-protocol'), 'google-generative-ai');
        const credentials = [{
          id: 'model:gemini-4-neon', name: 'Gemini 4 Neon', models: ['gemini-4-neon'], modelDetails: [], platform: 'gemini',
          providerType: 'google-generative-ai', protocols: ['google-generative-ai'],
          proxyPath: '/api/auth/sub2api/llm-proxy/v1beta', credentialToken: 'upstream-gemini-key',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(), revalidateOnUse: true,
        }];
        if (includeCarbon) {
          credentials.push({
            id: 'model:gemini-4-carbon', name: 'Gemini 4 Carbon', models: ['gemini-4-carbon'], modelDetails: [], platform: 'gemini',
            providerType: 'google-generative-ai', protocols: ['google-generative-ai'],
            proxyPath: '/api/auth/sub2api/llm-proxy/v1beta', credentialToken: 'upstream-gemini-carbon-key',
            expiresAt: new Date(Date.now() + 3600_000).toISOString(), revalidateOnUse: true,
          });
        }
        return Response.json({ errCode: 0, data: { credentials } });
      }
      if (url.pathname === '/api/auth/sub2api/llm-proxy/v1beta/models/gemini-4-neon:streamGenerateContent' && url.search === '?alt=sse') {
        upstreamGeminiPosts++;
        assert.equal(headers.get('x-goog-api-key'), 'upstream-gemini-key');
        return new Response('data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return new Response('unexpected', { status: 404 });
    },
  });
  cleanups.push(async () => { life.abort(); grants.dispose(); relay.close(); await session.close(); });
  const [projectAuth, aiAuth] = relay.auth(serverConnection, serverConnection);
  session.updateAuth(projectAuth, aiAuth);

  const api = async route => {
    const response = await fetch(new URL(route, session.ready.url), { signal });
    return { status: response.status, text: await response.text() };
  };
  for (;;) {
    signal.throwIfAborted();
    if (JSON.parse((await api('/state')).text).auth?.systemAiConnection) break;
    await delay(25, undefined, { signal });
  }

  // Older clients that omit X-SteamHarness-AI-Protocol do not receive native Gemini credentials.
  const withoutHeader = await api('/catalog');
  assert.equal(withoutHeader.status, 200);
  assert.deepEqual(JSON.parse(withoutHeader.text).data.credentials, []);

  // Native Gemini clients receive the credential with /system/v1beta and can stream via x-goog-api-key.
  const withHeader = await api('/catalog?protocol=google-generative-ai');
  assert.equal(withHeader.status, 200);
  assert.doesNotMatch(withHeader.text, /upstream-gemini-key|server-secret/);
  const creds1 = JSON.parse(withHeader.text).data.credentials;
  assert.equal(creds1.length, 1);
  assert.equal(creds1[0].id, 'model:gemini-4-neon');
  assert.equal(creds1[0].proxyPath, '/system/v1beta');

  // Cache-Control: no-cache bypasses the warm reusable catalog so newly enabled models show up immediately.
  includeCarbon = true;
  const cachedRead = await api('/catalog?protocol=google-generative-ai');
  assert.equal(JSON.parse(cachedRead.text).data.credentials.length, 1);
  const freshRead = await api('/catalog?protocol=google-generative-ai&fresh=1');
  assert.equal(freshRead.status, 200);
  assert.deepEqual(JSON.parse(freshRead.text).data.credentials.map(item => item.id), ['model:gemini-4-neon', 'model:gemini-4-carbon']);
  assert.equal(upstreamCatalogReads, 2);

  // Streaming POST with x-goog-api-key succeeds and forwards the scoped Gemini request.
  const stream = await api(`/gemini-call?token=${creds1[0].credentialToken}&model=gemini-4-neon`);
  assert.equal(stream.status, 200);
  assert.match(stream.text, /"text":"hi"/);
  assert.equal(upstreamGeminiPosts, 1);

  // Rotating AI auth immediately invalidates previously minted Gemini credential tokens.
  relay.auth(serverConnection, undefined);
  await delay(50, undefined, { signal });
  assert.equal((await api(`/gemini-call?token=${creds1[0].credentialToken}&model=gemini-4-neon`)).status, 403);
});
