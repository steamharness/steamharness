import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const bundle = await build({
  stdin: {
    contents: "export * from './notification-hub'; export * from './notification-store';",
    resolveDir: path.resolve('extensions/studio-workstation/src'),
    loader: 'ts',
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
});
const module = { exports: {} };
runInNewContext(bundle.outputFiles[0].text, {
  module,
  exports: module.exports,
  require: createRequire(import.meta.url),
  process,
  URL,
  console,
});
const { LocalNotifications, recordRun, runProjectNoticeId, mergePage, snapshot, conversations } = module.exports;
const dir = async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'studio-inbox-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

test('two windows share typed local notifications, never another account, including read-all races', async (t) => {
  const root = await dir(t);
  const desktop = new LocalNotifications(path.join(root, 'a')),
    web = new LocalNotifications(path.join(root, 'a'), true);
  const separate = new LocalNotifications(path.join(root, 'b'));
  const record = { key: 'version1', kind: 'update', detail: 'Notebook' };
  const id = desktop.add(record);
  assert.equal(web.add(record), undefined);
  assert.equal(web.get(id).title, '有可用的项目更新');
  const head = web.summary().version;
  web.add({ ...record, key: 'version2' });
  assert.equal(desktop.change({ action: 'read', through: head }), 1);
  assert.equal(web.summary().unread, 1);
  assert.equal(web.change({ action: 'archive', through: web.summary().version }), 1);
  assert.equal(desktop.page({ filter: 'archived' }).items[0].id, id);
  assert.equal(separate.get(id), undefined);
  assert.equal(web.page({ q: 'note' }).items.length, 1);
  assert.equal(desktop.claim().length, 1);
  assert.equal(web.claim().length, 0);
});

test('foreground runs are recorded silently across processes and other projects still alert', async (t) => {
  const root = await dir(t);
  const store = new LocalNotifications(root);
  const window = new LocalNotifications(root);
  const group = runProjectNoticeId('p', pathToFileURL(root).href);
  const send = (id, status, projectId = 'p') => recordRun(root, projectId, root, { id, projectId, status, entryId: 'main', args: 'private' });
  window.setForeground(group, 'window-a', true);
  window.setForeground(group, 'window-b', true);
  window.setForeground(group, 'window-a', false);
  send('first', 'success');
  send('wait', 'waiting_for_input');
  send('wait', 'waiting_for_input');
  assert.equal(store.summary().unread, 0);
  assert.equal(store.claim().length, 0);
  assert.equal(store.history(group).items.length, 2);
  assert.equal(store.page({ filter: 'pending' }).items.length, 1);
  assert.equal(store.change({ action: 'archive', ids: [group] }), 0);
  const wait = store.history(group).items.find(item => item.task === 'open');
  send('wait', 'running');
  send('wait', 'waiting_for_input');
  assert.equal(store.get(wait.id).task, 'done');
  send('wait', 'failed');
  send('wait', 'failed');
  send('other', 'failed', 'another-project');
  assert.equal(store.summary().unread, 1);
  assert.equal(store.claim()[0].target.ref, 'another-project');
  assert.equal(store.history(group).items.filter(item => item.kind === 'failed').length, 1);
  assert.equal(store.page({ filter: 'pending' }).items.length, 0);
  window.setForeground(group, 'window-b', false);
  send('second', 'success');
  window.setForeground(group, 'window-c', true);
  send('third', 'failed');
  assert.equal(store.history(group).items.find(item => item.target.id === 'third').read, true);
  assert.equal(store.get(group).read, false, 'a silent run leaves earlier background work unread');
  assert.equal(store.summary().unread, 2);
  assert.doesNotMatch(JSON.stringify(store.history(group)), /private/);
});
test('merged cursors preserve interleaved and same-time records across online, local and IM pages', async (t) => {
  const root = await dir(t);
  const local = new LocalNotifications(path.join(root, 'a')),
    cloud = new LocalNotifications(path.join(root, 'b'));
  for (let n = 0; n < 24; n++)
    (n % 2 ? local : cloud).add({ key: 'e' + n, kind: 'download', detail: String(n) }, 100 + (n % 4));
  const chats = conversations([{ id: 'chat', title: 'Room', detail: 'Hello', time: 121, count: 9 }]);
  const online = async (q) => {
    const data = cloud.page(q);
    for (const row of data.items) row.origin = 'online';
    return data;
  };
  const seen = new Set();
  let before;
  for (let n = 0; n < 10; n++) {
    const page = await mergePage({ limit: 4, before }, async () => chats, (q) => local.page(q), online);
    for (const row of page.items) {
      assert.ok(!seen.has(row.id));
      seen.add(row.id);
    }
    before = page.next;
    if (!before) break;
  }
  assert.equal(seen.size, 25);
  const state = snapshot(cloud.summary(), local.summary(), chats, [], false);
  assert.equal(state.unread, 33);
  assert.equal(state.chatUnread, 9);
  assert.equal(state.byOrigin.local.library, 12);
  assert.equal(state.byOrigin.online.library, 12);
  assert.equal(state.byOrigin.online.collaboration, undefined);
  assert.equal(state.counts.collaboration, 9);
  assert.equal(state.latest.title, 'Room');
  assert.equal(
    (await mergePage({ origin: 'local', filter: 'pending' }, async () => chats, (q) => local.page(q), online)).items.length,
    0,
  );
});

test('process termination only reports the still executing run of its original project', async (t) => {
  const root = await dir(t),
    store = new LocalNotifications(root);
  const runs = new module.exports.ActiveRuns(root, 'p', root);
  for (const id of ['active', 'settled', 'waiting'])
    runs.observe({ projectId: 'p', entryId: 'main', id, status: 'running' });
  runs.observe({ projectId: 'p', entryId: 'main', id: 'settled', status: 'success' });
  runs.observe({ projectId: 'p', entryId: 'main', id: 'waiting', status: 'waiting_for_input' });
  runs.observe({ projectId: 'other', entryId: 'main', id: 'foreign', status: 'running' });
  runs.interrupted();
  runs.interrupted();
  assert.equal(store.summary().unread, 1);
  assert.equal(store.summary().latest.target.id, 'active');
});
test('incremental reconciliation drops withdrawn and read rows without skipping later arrivals', async () => {
  const calls = [];
  const api = async (path) => {
    calls.push(path);
    return path.includes('after=2')
      ? { next: 3, items: [{ id: 'old', read: true }], withdrawn: ['revoked'] }
      : { next: 4, items: [{ id: 'new', read: false }], withdrawn: [] };
  };
  const result = await module.exports.refreshOnline(api, { version: 2 }, [{ id: 'old' }, { id: 'revoked' }], {
    version: 4,
    unread: 1,
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].id, 'new');
  assert.deepEqual(calls, ['/changes?after=2&through=4', '/changes?after=3&through=4']);
});

test('local bursts refresh one unread summary while preserving individual actions and version fences', async (t) => {
  const root = await dir(t);
  const store = new LocalNotifications(root, true),
    second = new LocalNotifications(root);
  const update = (n) => ({
    kind: 'update',
    key: 'update-' + n,
    group: 'available',
    detail: 'Package ' + n,
    uri: 'file:///project-' + n,
    target: { type: 'update', id: 'project-' + n },
  });
  const first = store.add(update(1), 1000);
  const before = second.summary().version;
  for (let i = 2; i <= 50; ++i) assert.equal(second.add(update(i), 1000 + i), first);
  assert.equal(store.summary().unread, 1);
  assert.equal(store.change({ action: 'read', through: before }), 0);
  assert.equal(store.get(first).title, '有可用的项目更新 × 50');
  assert.equal(second.summary().latest.title, 'Project update available × 50');
  assert.equal(store.get(first).uri, undefined);
  assert.equal(store.get(first).target.id, undefined);
  assert.equal(store.page({ q: 'Package 14' }).items.length, 1);
  assert.equal(store.claim(1051)[0].title, '有可用的项目更新 × 50');
  assert.equal(store.add(update(51), 1100), first);
  assert.equal(store.claim(1200).length, 0, 'a growing group should not alert on every addition');
  assert.equal(store.change({ action: 'read', ids: [first] }), 1);
  assert.equal(second.add(update(4), 1400), undefined, 'replayed member must stay deduplicated after reading');
  assert.notEqual(store.add(update(52), 1500), first);
  store.add(update(53), 32000);
  assert.equal(store.summary().unread, 2);
  for (let i = 1; i <= 2; ++i)
    store.add({ kind: 'permission', key: 'permit-' + i, detail: 'Ask', topic: 'approval-' + i, group: 'never' }, 32010);
  assert.equal(store.page({ filter: 'pending' }).items.length, 2);
});

test('all runs for a project share one unread row and retain paginated actions across entries and sessions', async (t) => {
  const root = await dir(t);
  const inbox = new LocalNotifications(root);
  const send = (id, entryId = 'run', status = 'failed', directory = root, sessionId = 'a') =>
    recordRun(root, 'project', directory, { projectId: 'project', id, entryId, status, sessionId });
  send('one');
  send('two');
  send('two');
  assert.equal(inbox.summary().unread, 1);
  const id = inbox.summary().latest.id;
  const before = inbox.get(id).version;
  assert.equal(inbox.summary().latest.target.id, 'two');
  send('three', 'other');
  send('four', 'run', 'interrupted');
  send('five', 'run', 'failed', root + '-copy');
  send('six', 'run', 'failed', root, 'b');
  send('seven', 'run', 'waiting_for_input');
  send('eight', 'run', 'waiting_for_input');
  assert.equal(inbox.summary().unread, 2);
  assert.equal(inbox.page({ filter: 'pending' }).items.length, 1);
  assert.equal(inbox.page({ q: 'interrupted' }).items[0].id, id);
  const initial = inbox.history(id).items;
  assert.equal(initial.length, 7);
  assert.equal(initial.filter(item => item.task === 'open').length, 2);
  assert.equal(inbox.change({ action: 'read', ids: [id], through: before }), 2);
  assert.equal(inbox.get(id).read, false);
  for (let i = 1; i <= 30; i++) send('run-' + i, 'other');
  assert.equal(inbox.page({ filter: 'unread' }).items.length, 2);
  const first = inbox.history(id);
  const second = inbox.history(id, first.next);
  assert.equal(first.items.length, 25);
  assert.equal(second.items.length, 12);
  assert.equal(new Set([...first.items, ...second.items].map(row => row.id)).size, 37);
  assert.equal(first.items[0].target.id, 'run-30');
  assert.equal(inbox.claim().length, 2);
  send('nine');
  assert.equal(inbox.claim().length, 0);
  send('seven', 'run', 'success');
  send('eight', 'run', 'success');
  inbox.change({ action: 'read', ids: [id] });
  assert.equal(inbox.get(id).read, true);
  assert.equal(inbox.change({ action: 'archive', ids: [id] }), 40);
  assert.equal(inbox.history(id + '-archived').items.length, 25);
  send('new');
  assert.equal(inbox.get(id).read, false);
  assert.equal(inbox.history(id).items[1].target.id, 'eight');
  assert.equal(inbox.history(id).items[1].archived, true);
  assert.equal(inbox.change({ action: 'restore', ids: [id + '-archived'] }), 40);
  assert.equal(inbox.history(id).items[0].target.id, 'new');
});

test('desktop alert cooldown is bounded, scoped and does not silence high-priority events', () => {
  const gate = new module.exports.DesktopAlertGate();
  const ordinary = { category: 'library', kind: 'failed', level: 'important' };
  assert.equal(gate.groups([ordinary, ordinary], 1)[0].length, 2);
  assert.equal(gate.groups([ordinary], 500).length, 0);
  assert.equal(gate.groups([{ ...ordinary, category: 'store' }], 600).length, 1);
  for (const data of [
    { level: 'urgent' },
    { category: 'security' },
    { category: 'billing' },
    { kind: 'announcement' },
    { kind: 'permission' },
    { kind: 'waiting_for_input' },
  ])
    assert.equal(gate.groups([{ ...ordinary, ...data }], 700).length, 1);
  assert.equal(gate.groups([ordinary], 15001).length, 1);
  gate.reset();
  assert.equal(gate.groups([ordinary], 15100).length, 1);
});

test('the local preview follows other writers and presentation does not mutate its cached rows', async t => {
  const root = await dir(t);
  const reader = new LocalNotifications(root), writer = new LocalNotifications(root);
  const uri = pathToFileURL(root).href;
  const send = (id, at) => writer.add({ key: id, kind: 'failed', detail: id, uri, target: { type: 'run', ref: 'p', id } }, at);
  send('first', 10);
  const first = reader.preview();
  first.summary.latest.title = 'overwritten';
  first.items[0].target = undefined;
  assert.equal(reader.preview().summary.latest.title, 'Run failed');
  assert.equal(reader.preview().items[0].target.id, 'first');
  send('second', 10);
  const current = reader.preview();
  assert.equal(current.summary.unread, 1);
  assert.equal(current.items[0].target.id, 'second');
  assert.equal(current.summary.version, current.items[0].version);
  writer.change({ action: 'read', through: first.summary.version });
  assert.equal(reader.preview().items.length, 1);
  writer.change({ action: 'read', through: current.summary.version });
  assert.equal(reader.preview().items.length, 0);
  assert.equal(reader.preview().summary.latest.read, true);
});

test('a pre-grouping local inbox retains its history and archived states after upgrade', async (t) => {
  const root = await dir(t);
  const { DatabaseSync } = await import('node:sqlite');
  const before = new LocalNotifications(root);
  const old = before.add({ kind: 'update', key: 'old', detail: 'Existing' });
  const uri = pathToFileURL(root).href;
  before.add({ kind: 'failed', key: 'old-run', detail: 'Legacy failure', uri, target: { type: 'run', ref: 'p', id: 'old-run' } });
  before.add({ kind: 'success', key: 'new-run', detail: 'Legacy success', uri, target: { type: 'run', ref: 'p', id: 'new-run' } });
  before.change({ action: 'read', ids: [old] });
  before.change({ action: 'archive', ids: [old] });
  const db = new DatabaseSync(path.join(root, 'notifications.sqlite'));
  try {
    db.exec(`DROP VIEW inbox_feed; DROP TABLE project_foreground; DROP INDEX project_history;
      DROP INDEX project_feed; DROP INDEX active_notices; DROP INDEX ungrouped_feed;
      ALTER TABLE inbox DROP COLUMN project; DROP TABLE inbox_group_keys; DROP TABLE inbox_groups;`);
  } finally {
    db.close();
  }
  const after = new LocalNotifications(root);
  assert.equal(after.page({ filter: 'archived' }).items[0].detail, 'Existing');
  const group = after.page({ filter: 'unread' }).items[0];
  assert.equal(group.projectGroup, true);
  assert.equal(after.summary().unread, 1);
  assert.equal(after.history(group.id).items.length, 2);
  after.change({ action: 'read', ids: [group.id] });
  for (const key of ['a', 'b'])
    after.add({ kind: 'download', key, group: 'batch', detail: key, target: { type: 'download', id: key } });
  const result = after.summary();
  assert.equal(result.unread, 1);
  assert.equal(result.latest.title, 'Download completed × 2');
  assert.equal(result.latest.target.type, 'download');
  assert.equal(result.latest.target.id, undefined);
  assert.equal(after.get(old).read, true);
});


test('the inbox overlaps chat and online reads and skips sources excluded by filters', async () => {
  const delay = Promise.withResolvers();
  const requests = [];
  const read = (query) => mergePage(query,
    () => { requests.push('chat'); return delay.promise; },
    () => { requests.push('local'); return { items: [], version: 5 }; },
    async () => { requests.push('online'); return { items: [], version: 12 }; });
  const pending = read({filter:'all'});
  assert.deepEqual(requests, ['local', 'chat', 'online']);
  delay.resolve([]);
  const {heads} = await pending;
  assert.equal(heads.local, 5);
  assert.equal(heads.online, 12);
  for (const [query, expected] of [
    [{origin:'local'}, ['local']],
    [{category:'store'}, ['online']],
    [{origin:'online',filter:'archived'}, ['online']],
    [{filter:'pending'}, ['local','online']],
    [{category:'collaboration'}, ['chat', 'online']],
    [{origin:'local', category:'store'}, []],
  ]) {
    requests.length = 0;
    await read(query);
    assert.deepEqual(requests, expected);
  }
});

test('opening an IM conversation removes only its unread badge and tray row, not the All or collaboration entry', async () => {
  const thread = { id: 'room', title: 'Group', detail: 'Update', time: 900 };
  const empty = { unread: 0, counts: {}, version: 0 };
  const list = (chats, query) => mergePage(query, async () => chats, () => undefined, async () => undefined);
  const unread = conversations([{ ...thread, count: 3 }]);
  const before = snapshot(empty, empty, unread, [], false);
  assert.equal(before.chatUnread, 3);
  assert.equal(before.previews.length, 1);
  const read = conversations([{ ...thread, count: 0 }]);
  const after = snapshot(empty, empty, read, [], false);
  assert.equal(after.unread, 0);
  assert.equal(after.chatUnread, 0);
  assert.equal(after.counts.collaboration, undefined);
  assert.equal(after.previews.length, 0);
  assert.equal(after.latest.id, before.latest.id);
  assert.notEqual(after.heads.chat, before.heads.chat);
  for (const query of [{ filter: 'all' }, { category: 'collaboration' }, { origin: 'online' }, { q: 'Update' }]) {
    const rows = (await list(read, query)).items;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].read, true);
    assert.equal(rows[0].count, undefined);
    assert.equal(rows[0].target.id, 'room');
  }
  for (const query of [{ filter: 'unread' }, { filter: 'pending' }, { filter: 'archived' }, { origin: 'local' }, { category: 'store' }]) {
    assert.equal((await list(read, query)).items.length, 0);
  }
  assert.equal((await list(read, { filter: 'all' })).heads.chat, after.heads.chat);
  const edited = snapshot(empty, empty, conversations([{ ...thread, count: 0, detail: 'Edited' }]), [], false);
  assert.notEqual(edited.heads.chat, after.heads.chat, 'an edited read message must invalidate the warm list');
  const next = conversations([{ ...thread, time: 1000, count: 1 }]);
  assert.equal(next[0].id, read[0].id);
  assert.equal(snapshot(empty, empty, next, [], false).previews[0].count, 1);
});
