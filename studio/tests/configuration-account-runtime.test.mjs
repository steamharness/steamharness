import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildStudioNode as build } from '../scripts/node-extension-build.mjs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const compiled = await build({ entryPoints: ['extensions/studio-workstation/src/workflow-runtime-node.ts'],
  bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false });
const first = { serverUrl: 'https://account.invalid', accessToken: 'first-test-token' };
const second = { serverUrl: 'https://other-account.invalid', accessToken: 'second-test-token' };
const separateAi = { serverUrl: 'https://ai.invalid', accessToken: 'ai-test-token' };
const entries = ['main', 'chat'].map(entryId => ({ entryId, name: entryId, type: 'bot', root: '.', entry: 'index.ts' }));

async function until(read, accept) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    assert.ok(Date.now() < deadline, 'The current account must reach CLI Web');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function scoped(message, expectAi = true) {
  assert.equal(message.type, 'auth');
  assert.doesNotMatch(JSON.stringify(message), /first-test-token|second-test-token|ai-test-token|account\.invalid/);
  assert.match(message.connection.serverUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(message.connection.accessToken, /^[a-f0-9]{64}$/);
  if (expectAi) {
    assert.equal(message.systemAiConnection.serverUrl, message.connection.serverUrl);
    assert.match(message.systemAiConnection.accessToken, /^[a-f0-9]{64}$/);
    assert.notEqual(message.systemAiConnection.accessToken, message.connection.accessToken);
  } else assert.equal(message.systemAiConnection, undefined);
}

async function fixture(t, { restricted, platform = true, connection = first, ai, aiProtocol = 2, authProtocol = 1, restore, hosted = false, trusted = true, embedded = true } = {}) {
  const projectEntries = hosted ? [...entries,
    { entryId: 'app', name: 'Hosted app', type: 'kanban', root: '.', entry: 'index.html', webApp: { service: 'sample.app' } },
  ] : entries;
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-configuration-account-'));
  const sessions = [];
  let disposeRuntime;
  t.after(async () => {
    try { await Promise.all(sessions.map(session => session.close())); }
    finally {
      disposeRuntime?.();
      await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const cli = path.join(directory, 'node_modules/@steamharness/cli');
  await mkdir(cli, { recursive: true });
  await writeFile(path.join(directory, 'package.json'), '{}');
  await writeFile(path.join(cli, 'package.json'), JSON.stringify({ name: '@steamharness/cli', version: '1.0.0', bin: { steamharness: 'cli.cjs' } }));
  await writeFile(path.join(cli, 'cli.cjs'), `
    const messages=[], args=process.argv.slice(2), input=require('readline').createInterface({input:process.stdin});
    const server=require('http').createServer((request,response)=>{
      response.end(JSON.stringify({pid:process.pid,messages}));
      if(request.url==='/crash')setImmediate(()=>process.exit(23));
    });
    input.on('line',line=>{const message=JSON.parse(line);messages.push(message);
      if(message.type==='close'){server.close();input.close();process.stdin.pause();}
      if(message.type==='configure')server.listen(Number(args[args.indexOf('--port')+1]||0),'127.0.0.1',()=>console.log(JSON.stringify({
        type:'ready',protocolVersion:1,localStorageVersion:2,hostProtocolVersion:1,accountProtocolVersion:1,entriesProtocolVersion:1,userSettingsProtocolVersion:1,
        systemAiConnectionProtocolVersion:${aiProtocol},projectAuthorizationProtocolVersion:${authProtocol},
        restrictedConfigurationEntries:${JSON.stringify(restricted) ?? 'undefined'},
        url:'http://127.0.0.1:'+server.address().port+'/entries/main/#session='+'a'.repeat(64),
        project:{id:'configuration-project',name:'Configurations',entries:${JSON.stringify(projectEntries)},defaultEntry:'main'}
      })));
    });
  `);
  const listeners = new Set(), errors = [], commands = [];
  let connects = 0, aiConnects = 0;
  let status = connection ? 'authenticated' : 'signed-out';
  const emit = () => { for (const callback of listeners) callback({ status }); };
  const change = (value, next = value ? 'authenticated' : 'signed-out') => {
    connection = value; status = next; emit();
  };
  const changeAi = value => { ai = value; emit(); };
  const getAiConnection = () => ai ?? (status === 'authenticated' ? connection : undefined);
  const account = {
    grants: { watch: () => () => {}, decide: async () => 'allowed' },
    getUserAgentModels: () => [{source:'third-party',id:'custom',name:'Sample',model:'sample',apiKind:'openai-responses',baseUrl:'https://provider.invalid/v1',apiKey:'raw-custom-secret'}],
    platform, getConnection: () => connection ?? undefined, getAiConnection, getUserAgentModelAttributes: () => undefined,
    onDidChange: callback => { listeners.add(callback); return { dispose: () => listeners.delete(callback) }; },
    connect: async () => { connects++; if (restore) change(await restore()); return connection; },
    connectAi: async () => { aiConnects++; return getAiConnection(); },
  };
  const vscode = { env: { language: 'en' }, ColorThemeKind: { Light: 1, HighContrastLight: 4 },
    workspace: { isTrusted: trusted, onDidChangeConfiguration: () => ({ dispose() {} }),
      getConfiguration: () => ({ get: () => '', inspect: () => ({ defaultValue: 'auto' }) }) },
    window: { activeColorTheme: { kind: 1 }, showErrorMessage: async message => { errors.push(message); } },
    commands: { executeCommand: async command => { commands.push(command); } },
  };
  const module = { exports: {} };
  runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports,
    require: name => name === 'vscode' ? vscode : require(name), process, structuredClone, AbortController, AbortSignal, URL, Buffer, fetch, setTimeout, clearTimeout, queueMicrotask });
  const runtime = module.exports.createProjectRuntime({ extensionUri: { fsPath: directory }, globalStorageUri: { fsPath: path.join(directory, 'storage') } }, account);
  disposeRuntime = () => runtime.dispose();
  const start = async (embed = embedded) => {
    const session = await runtime.start({ id: 'configuration-project', folderPath: directory, uri: '', projectType: 'bot', entryId: 'main', entries: projectEntries }, 'editor', undefined, embed ? { embedded: true } : undefined);
    sessions.push(session);
    const read = () => fetch(session.ready.url).then(response => response.json());
    const auth = () => read().then(value => value.messages.filter(message => message.type === 'auth'));
    return { session, read, auth };
  };
  if (!trusted) {
    await assert.rejects(start(), /Trust the current workspace/);
    return { get connects() { return connects; } };
  }
  return { ...await start(), start, commands, errors, change, changeAi, get connects() { return connects; }, get aiConnects() { return aiConnects; } };
}

test('a restricted sibling entry receives the signed-in project account without interactive login', async t => {
  const f = await fixture(t, { restricted: ['chat'], hosted: true });
  scoped((await until(f.auth, items => items.length === 1))[0], false);
  assert.equal(f.connects, 0); assert.deepEqual(f.commands, []);
});

test('an embedded CLI Web session receives only scoped account and model access', async t => {
  const f = await fixture(t);
  const updates = await until(f.auth, items => items.length === 1);
  scoped(updates[0]);
  assert.doesNotMatch(JSON.stringify(await f.read()), /raw-custom-secret|provider\.invalid|first-test-token/);
  const [configure] = (await f.read()).messages;
  assert.equal(configure.connection, null, 'The initial process still starts locally');
  assert.equal(configure.systemAiConnection, undefined);
  assert.equal(f.connects, 0); assert.equal(f.aiConnects, 0); assert.deepEqual(f.commands, []); assert.deepEqual(f.errors, []);
});

test('a legacy embedded CLI runs locally but receives no Studio credentials', async t => {
  const f = await fixture(t, { authProtocol: 0 });
  assert.deepEqual(await f.auth(), []);
  assert.deepEqual((await f.read()).messages[0].userSettings.agent.models, []);
  await assert.rejects(f.session.connectPlatform('ai','main'), /Update the project CLI/);
  assert.equal(f.connects, 0); assert.equal(f.aiConnects, 0);
});

test('a separate AI credential is only passed to a project that explicitly connects it', async t => {
  const f = await fixture(t, { ai: separateAi });
  scoped((await until(f.auth, items => items.length === 1))[0], false);
  assert.equal(f.aiConnects, 0);
  await f.session.connectPlatform('ai', 'main');
  const authorized = await until(f.auth, items => items.length === 2);
  scoped(authorized.at(-1));
  f.changeAi(undefined);
  const fallback = await until(f.auth, items => items.length === 3);
  scoped(fallback.at(-1));
  assert.notEqual(fallback.at(-1).systemAiConnection.accessToken, authorized.at(-1).systemAiConnection.accessToken);
  assert.equal(f.aiConnects, 1);
});

test('CLI Web updates project and System AI authentication together without restarting', async t => {
  const f = await fixture(t);
  const initial = await until(f.read, value => value.messages.some(message => message.type === 'auth'));
  f.change(undefined, 'checking');
  assert.equal((await f.auth()).length, 1);
  f.change(first);
  assert.equal((await f.auth()).length, 1);
  f.change(undefined);
  const signedOut = await until(f.auth, items => items.length === 2);
  assert.deepEqual(signedOut.at(-1), { type: 'auth', connection: null });
  f.change(second);
  const replacement = await until(f.auth, items => items.length === 3);
  scoped(replacement.at(-1));
  f.change(first);
  const switched = await until(f.auth, items => items.length === 4);
  scoped(switched.at(-1));
  assert.notEqual(switched.at(-1).connection.accessToken, replacement.at(-1).connection.accessToken);
  assert.equal((await f.read()).pid, initial.pid);
  assert.equal(f.connects, 0); assert.deepEqual(f.commands, []);
});

test('a signed-out CLI Web session stays a guest and receives a later verified login', async t => {
  const f = await fixture(t, { connection: null });
  assert.deepEqual(await f.auth(), []);
  assert.equal(f.connects, 1); assert.deepEqual(f.commands, []);
  f.change(first);
  scoped((await until(f.auth, items => items.length === 1))[0]);
});

test('restoring a saved Studio account does not block opening the CLI Web session', async t => {
  let restored;
  const pending = new Promise(resolve => { restored = resolve; });
  const f = await fixture(t, { connection: null, restore: () => pending });
  assert.deepEqual(await f.auth(), []);
  restored(first);
  scoped((await until(f.auth, items => items.length === 1))[0]);
  assert.equal(f.connects, 1); assert.deepEqual(f.commands, []);
});

for (const options of [{ platform: false }, { hosted: true }, { hosted: true, restricted: ['missing-entry'] }]) {
  test(`offline or hosted-app runtimes do not inherit the Studio account: ${JSON.stringify(options)}`, async t => {
    const f = await fixture(t, options);
    f.change(second);
    assert.deepEqual(await f.auth(), []);
    assert.equal(f.connects, 0); assert.deepEqual(f.commands, []);
  });
}

test('an untrusted workspace cannot start a CLI Web session or restore an account', async t => {
  const f = await fixture(t, { trusted: false, connection: null });
  assert.equal(f.connects, 0);
});

test('a headless runtime cannot inherit the account through an embedded lease of the same project', async t => {
  const f = await fixture(t, { embedded: false });
  const embedded = await f.start(true);
  scoped((await until(embedded.auth, items => items.length === 1))[0]);
  assert.notEqual((await embedded.read()).pid, (await f.read()).pid);
  f.change(second);
  scoped((await until(embedded.auth, items => items.length === 2)).at(-1));
  assert.deepEqual(await f.auth(), []);
  assert.equal(f.connects, 0);
});

test('recovering the aggregate uses the current account', async t => {
  const f = await fixture(t);
  const initial = await until(f.read, value => value.messages.some(message => message.type === 'auth'));
  const exited = new Promise(resolve => f.session.onExit(resolve));
  await fetch(new URL('/crash', f.session.ready.url)); await exited;
  f.change(second);
  assert.equal(await f.session.reconnect(), true);
  const restored = await until(f.read, value => value.messages.some(message => message.type === 'auth'));
  assert.notEqual(restored.pid, initial.pid);
  scoped(restored.messages.filter(message => message.type === 'auth').at(-1));
  assert.doesNotMatch(JSON.stringify(restored.messages), /raw-custom-secret|second-test-token|first-test-token/);
  assert.equal(f.connects, 0);
});
