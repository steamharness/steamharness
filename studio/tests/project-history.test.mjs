import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';

const compiled = await build({ stdin: { resolveDir: process.cwd(), contents: `
  export * from './extensions/studio-workstation/src/project-history';
  export { NodeAccountWorkspace } from './extensions/studio-workstation/src/account-workspace-data-node';` }, bundle: true,
  platform: 'node', format: 'cjs', external: ['vscode'], write: false });
const require = createRequire(import.meta.url);
const id = '294b1eec-23fa-42cf-9fd3-2417f71c0570';
const imported = uri => ({ id, uri, name: uri });
const recent = uri => ({ uri, label: uri, kind: 'folder', lastOpened: 1 });
function fixture() {
  const storage = new Map(), errors = new Map(), writes = [];
  const f = { storage, errors, writes };
  const vscode = { FileType: { Directory: 2 }, Uri: { parse: value => {
    const url = new URL(value);
    return { scheme: url.protocol.slice(0, -1), authority: url.host, path: url.pathname, fsPath: decodeURIComponent(url.pathname),
      query: url.search, fragment: url.hash, toString: () => value };
  } },
    workspace: { workspaceFolders: [], fs: { stat: async resource => {
      await f.stat?.(resource.toString());
      const code = errors.get(resource.toString());
      if (code) { throw { code }; }
      return { type: 2 };
    } } } };
  const module = { exports: {} };
  runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports, URL, process, require: name => name === 'vscode' ? vscode : require(name) });
  const context = { globalState: { get: key => storage.get(key), update: async (key, value) => {
    writes.push(key); await f.write?.(key); storage.set(key, JSON.parse(JSON.stringify(value)));
  } } };
  return Object.assign(f, { vscode, context, ...module.exports });
}

async function signInFixture(t) {
  const f = fixture(), root = await mkdtemp(path.join(os.tmpdir(), 'studio-sign-in-folder-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = owner => new f.NodeAccountWorkspace(owner, root);
  const guest = store('local'), account = store('a'.repeat(64)), other = store('b'.repeat(64));
  f.current = account;
  f.bindProjectHistory(f.context, () => f.current);
  const resume = (uri, inspect = async () => ({}), from = guest) =>
    f.continueSignInFolder(f.context, from, uri, directory => directory === '/builtin', inspect);
  return Object.assign(f, { account, guest, other, store, resume });
}

test('sign-in adds one local path without copying guest pins, project metadata or unrelated history', async t => {
  const { guest, account, other, store, resume } = await signInFixture(t);
  const uri = 'file:///My%20Folder', pin = { ...recent('file:///account'), pinnedAt: 42 };
  guest.updateHistory(() => ({ recent: [{ ...recent(uri), pinnedAt: 11, artwork: { files: ['guest.txt'] } }, recent('file:///other')],
    imported: [imported('file:///installed')] }));
  const before = guest.readHistory();
  account.updateHistory(() => ({ recent: [pin], imported: [imported(pin.uri)] }));
  assert.equal(await resume(uri), true);
  const first = store(account.owner).readHistory();
  assert.ok(first.recent[0].lastOpened > 1);
  assert.deepEqual(JSON.parse(JSON.stringify(first)), {
    recent: [{ ...recent(uri), label: 'My Folder', lastOpened: first.recent[0].lastOpened }, pin], imported: [imported(pin.uri)],
  });
  account.updateHistory(history => ({ ...history, recent: [{ ...history.recent[0], label: 'My label', pinnedAt: 12 }, pin] }));
  const saved = account.readHistory();
  assert.equal(await resume(uri), true);
  assert.deepEqual(account.readHistory(), saved);
  assert.deepEqual(guest.readHistory(), before);
  assert.equal(other.readHistory().recent.length, 0);
});

test('sign-in refuses missing, non-local, managed, installed, builtin and changed projects', async t => {
  const f = await signInFixture(t);
  const disallowed = [
    ...['file:///missing', 'file://host/share', 'file:///builtin', 'vscode-remote://host/path', 'file:///query?x=1', 'file:///fragment#x', 'file:///registered'].map(recent),
    { ...recent('file:///managed'), managed: true }, { ...recent('file:///workspace'), kind: 'workspace' },
    { ...recent('file:///release'), distribution: 'release' }, { ...recent('file:///source'), projectType: 'bot' },
  ];
  const uri = 'file:///ordinary';
  f.guest.updateHistory(() => ({ recent: [...disallowed, recent(uri)], imported: [imported('file:///registered')] }));
  f.errors.set('file:///missing', 'FileNotFound');
  for (const row of [...disallowed, recent('file:///never-imported')]) assert.equal(await f.resume(row.uri), false, row.uri);
  assert.equal(await f.resume(uri, async () => ({ projectId: id, distribution: 'source' })), false);
  assert.equal(await f.resume(uri, undefined, f.other), false);
  f.current = f.guest;
  assert.equal(await f.resume(uri), false);
  assert.equal(f.account.readHistory().recent.length, 0);
});

test('removal or account change during folder inspection cancels the sign-in write', async t => {
  const f = await signInFixture(t), uri = 'file:///ordinary';
  f.guest.updateHistory(() => ({ recent: [recent(uri)], imported: [] }));
  assert.equal(await f.resume(uri, async () => { f.current = f.other; return {}; }), false);
  f.current = f.account;
  assert.equal(await f.resume(uri, async () => { f.guest.updateHistory(() => ({ recent: [], imported: [] })); return {}; }), false);
  assert.deepEqual([f.account, f.other].map(store => store.readHistory().recent.length), [0, 0]);
});

test('deleted local history is removed from recent and imported records while current, remote and unreadable locations remain', async () => {
  const f = fixture();
  const uris = ['file:///deleted', 'file:///catalog-only', 'file:///current', 'file:///denied', 'vscode-remote://ssh-remote+host/missing', 'file:///available'];
  f.storage.set('studio.recentProjects', uris.filter(uri => !uri.includes('catalog-only')).map(recent));
  f.storage.set('studio.importedProjects', uris.map(imported));
  f.errors.set(uris[0], 'FileNotFound'); f.errors.set(uris[1], 'ENOENT');
  f.errors.set(uris[2], 'FileNotFound'); f.errors.set(uris[3], 'NoPermissions');
  f.vscode.workspace.workspaceFolders = [{ uri: { toString: () => uris[2] } }];
  await f.pruneMissingProjectHistory(f.context);
  const retained = uris.slice(2);
  assert.deepEqual({ recent: f.storage.get('studio.recentProjects').map(project => project.uri),
    imported: f.storage.get('studio.importedProjects').map(project => project.uri) }, { recent: retained, imported: retained });
  f.writes.length = 0;
  assert.equal(await f.pruneMissingProjectHistory(f.context), false);
  assert.deepEqual(f.writes, []);
});

test('a delayed filesystem check does not overwrite concurrent imports or reopened history', async () => {
  const f = fixture(), uri = 'file:///old';
  f.storage.set('studio.recentProjects', [recent(uri)]);
  f.storage.set('studio.importedProjects', [imported(uri)]);
  f.errors.set(uri, 'FileNotFound');
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  f.stat = () => new Promise(resolve => { started(); release = resolve; });
  const pruning = f.pruneMissingProjectHistory(f.context); await ready;
  const reopened = { ...recent(uri), lastOpened: 2 }, added = imported('file:///new');
  await f.updateProjectHistory(f.context, history => ({ recent: [reopened], imported: [...history.imported, added] }));
  release(); await pruning;
  assert.deepEqual({ recent: f.storage.get('studio.recentProjects'), imported: f.storage.get('studio.importedProjects') },
    { recent: [reopened], imported: [imported(uri), added] });
});

test('history updates serialize and a failed save does not block later updates', async () => {
  const f = fixture(); let release;
  const blocked = new Promise(resolve => { release = resolve; });
  f.write = async () => { await blocked; f.write = undefined; };
  const first = f.updateProjectHistory(f.context, history => ({ ...history, imported: [imported('file:///first')] }));
  const second = f.updateProjectHistory(f.context, history => ({ ...history, imported: [...history.imported, imported('file:///second')] }));
  release(); await Promise.all([first, second]);
  f.write = () => { throw new Error('storage unavailable'); };
  await assert.rejects(f.updateProjectHistory(f.context, history => ({ ...history, recent: [recent('file:///failed')] })), /storage unavailable/);
  f.write = undefined;
  await f.updateProjectHistory(f.context, history => ({ ...history, recent: [recent('file:///saved')] }));
  assert.deepEqual({ recent: f.storage.get('studio.recentProjects'), imported: f.storage.get('studio.importedProjects') },
    { recent: [recent('file:///saved')], imported: [imported('file:///first'), imported('file:///second')] });
});

test('an account switch fences queued history writes and keeps unowned history out of the shared account', async () => {
  const f = fixture(); const original = recent('file:///legacy'), importedA = imported('file:///account-A');
  f.storage.set('studio.recentProjects', [original]);
  const holder = () => {
    let history = { recent: [], imported: [] };
    return { readHistory: () => history, updateHistory: edit => { history = edit(history); return true; } };
  };
  const a = holder(), b = holder(); let current = a;
  f.bindProjectHistory(f.context, () => current);
  assert.deepEqual(f.readProjectHistory(f.context), { recent: [], imported: [] });
  const old = f.updateProjectHistory(f.context, history => ({ ...history, imported: [importedA] }));
  current = b;
  assert.equal(await old, false);
  assert.deepEqual(a.readHistory(), b.readHistory());
  await f.updateProjectHistory(f.context, history => ({ ...history, recent: [recent('file:///account-B')] }));
  assert.deepEqual(a.readHistory(), { recent: [], imported: [] });
  current = undefined;
  assert.equal(f.readProjectHistory(f.context).recent.map(item => item.uri).join(','), original.uri);
});
