import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { register } from 'tsx/esm/api';

register();
const { LocalNotifications, recordRun, ActiveRuns } = await import('../extensions/studio-workstation/src/notification-store.ts');
const { RunNoticePresenter } = await import('../extensions/studio-workstation/src/notification-run-presenter.ts');
const { localEntryDirectory } = await import('@steamharness/project-manifest/node');
const { projectAvatarDataUrl } = await import('@steamharness/project-card-metadata/avatar');

async function fixture(t, assistant = false) {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'studio-run-notice-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const worker = path.join(storage, 'worker.cjs');
  await build({ entryPoints: [path.resolve(import.meta.dirname, '../extensions/studio-workstation/src/project-usage-worker.ts')],
    bundle: true, platform: 'node', outfile: worker });
  const projectId = assistant ? 'a3aca697-b086-459b-84e4-d357ad2d9fb2' : randomUUID();
  const directory = assistant ? path.join(storage, 'projects', projectId, 'builds', 'a'.repeat(24), 'project') : path.join(storage, 'project');
  const card = { icon: 'brain', iconBackgroundColor: '#2563eb', iconUrl: 'https://example.invalid/remote.svg' };
  const entries = [{ entryId: 'main', type: 'bot', root: '.', entry: 'index.ts', name: 'Review changes' }];
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'steamharness.json'), JSON.stringify({
    id: projectId, name: 'Project helper', version: '1.0.0', defaultEntry: 'main', entries,
    projectInfo: { localizedNames: { 'zh-CN': '开发助手' } }, projectCard: card,
  }));
  const controller = new AbortController();
  t.after(() => controller.abort());
  const store = new LocalNotifications(storage, true);
  const presenter = new RunNoticePresenter(worker, storage, 'zh-cn', controller.signal);
  const write = async (kind, id, title, turn, scope) => {
    const runtime = path.join(localEntryDirectory(storage, projectId, 'main', scope), 'runtime');
    await mkdir(runtime, { recursive: true });
    const db = new DatabaseSync(path.join(runtime, 'history.sqlite'));
    try {
      db.exec('CREATE TABLE IF NOT EXISTS history(kind TEXT,key TEXT,deleted INTEGER,record TEXT)');
      db.prepare('INSERT INTO history VALUES(?,?,0,?)').run(kind, id, JSON.stringify({
        state: { title, params: { key: 'private-args' } },
        messages: [{ value: { role: 'assistant', id: turn, sessionRequestId: turn?.replace(/^assistant-/, ''), content: 'private-message' } }],
      }));
    } finally { db.close(); }
  };
  return { directory, projectId, storage, entries, card, write, store, presenter, worker, controller };
}

test('old project · main receipts recover the exact workspace turn and card without exposing messages or changing read state', async t => {
  const { directory, projectId, storage, card, write, store, presenter, worker, controller } = await fixture(t);
  const session = randomUUID(), id = randomUUID();
  await write('conversation', session, 'Other turn', randomUUID());
  await write('conversation', session, '  修复\n登录问题  ', id, { workdir: directory });
  const target = { type: 'run', entry: 'main', ref: projectId, session, id };
  const key = store.add({ key: id, kind: 'success', detail: 'project · main', uri: pathToFileURL(directory).href, target });
  const group = store.page().items[0];
  const items = [store.get(key), store.history(group.id).items[0]];
  await Promise.all(items.map(item => presenter.present([item])));
  for (const item of items) {
    assert.equal(item.title, '修复 登录问题');
    assert.equal(item.detail, '开发助手 · 运行已完成');
    assert.equal(item.avatarUrl, projectAvatarDataUrl(card, 'bot'));
    assert.deepEqual(item.target, target);
    assert.doesNotMatch(JSON.stringify(item), /private-|Other turn|example.invalid|project · main/);
  }
  const summary = store.summary().latest;
  await presenter.present([summary]);
  assert.equal(summary.title, '开发助手');
  assert.equal(summary.detail, '修复 登录问题 · 运行已完成');
  assert.equal(store.summary().unread, 1);
  assert.equal(store.get(key).detail, 'project · main');
  const english = new LocalNotifications(storage).get(key);
  await new RunNoticePresenter(worker, storage, 'en', controller.signal).present([english]);
  assert.equal(english.detail, 'Project helper · Run completed');
});

test('separate instances, interrupted runs and schedules retain their own labels and do not accept stdout artwork or titles', async t => {
  const { directory, projectId, entries, store, write, presenter, controller } = await fixture(t);
  const a = randomUUID(), b = randomUUID(), sessionId = randomUUID();
  const source = instance => ({ project: 'Folder Bot', entries, scope: 'instances/' + instance });
  const frame = { entryId: 'main', projectId, sessionId, status: 'success', title: 'forged', avatarUrl: 'file:///private' };
  await write('conversation', sessionId, 'Task A', 'first', { instanceId: a });
  await write('conversation', sessionId, 'Task B', 'second', { instanceId: b });
  recordRun(store.directory, projectId, directory, { ...frame, id: 'first' }, source(a));
  recordRun(store.directory, projectId, directory, { ...frame, id: 'second' }, source(b));
  const active = new ActiveRuns(store.directory, projectId, directory, source(a));
  active.observe({ ...frame, id: 'second', status: 'running' });
  active.interrupted();
  store.add({ key: 'plan', kind: 'schedule', detail: '每周统计', uri: pathToFileURL(directory).href,
    target: { type: 'run', ref: projectId, entry: 'main', labels: { schedule: '每周统计', scope: '' } } });
  const groups = store.page().items;
  assert.equal(groups.length, 3);
  const items = groups.flatMap(group => store.history(group.id).items);
  await presenter.present(items);
  assert.equal(items.length, 4);
  assert.equal(items.find(n => n.title === 'Task A').detail, 'Folder Bot · 运行已完成');
  assert.equal(items.find(n => n.title === 'Task B').detail, 'Folder Bot · 运行已完成');
  assert.equal(items.find(n => n.kind === 'interrupted').title, 'Review changes');
  assert.equal(items.find(n => n.kind === 'schedule').title, '每周统计');
  assert.doesNotMatch(JSON.stringify(items), /instances\/|private|forged|labels/);
  controller.abort();
  await assert.rejects(presenter.present(store.page().items), { name: 'AbortError' });
});

test('a grouped Workflow result uses the latest title, and a moved project cannot replace another copy’s name or avatar', async t => {
  const { directory, projectId, entries, store, write, presenter } = await fixture(t);
  const source = { project: 'Reports', entries, scope: '' };
  for (const id of ['one', 'two']) {
    await write('run', id, 'Report ' + id);
    recordRun(store.directory, projectId, directory, { projectId, entryId: 'main', id, status: 'failed' }, source);
    const rows = store.page().items;
    await presenter.present(rows);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, '开发助手');
    assert.equal(rows[0].detail, 'Report ' + id + ' · 运行失败');
  }
  const other = randomUUID();
  recordRun(store.directory, other, directory, { projectId: other, entryId: 'main', id: 'other', status: 'failed' }, source);
  const rows = store.page().items;
  await presenter.present(rows);
  const foreign = rows.find(row => row.target.ref === other);
  assert.equal(foreign.avatarUrl, undefined);
  assert.equal(foreign.title, 'Reports');
  assert.equal(foreign.detail, 'Review changes · 运行失败');
});

test('old IDE notices bind only to the matching folder and turn, not another copy with the same folder name', async t => {
  const { storage, projectId, directory, worker, write, controller, store } = await fixture(t, true);
  const session = randomUUID(), turnId = randomUUID(), id = 'assistant-' + turnId;
  const workdir = path.join(storage, 'a', 'same name');
  await write('conversation', session, 'Original task', id, { workdir });
  const target = { type: 'run', entry: 'main', ref: projectId, id, session };
  const key = store.add({ key: id, kind: 'failed', detail: 'project · main', uri: pathToFileURL(directory).href, target });
  const recent = [path.join(storage, 'b', 'same name'), workdir].map(dir => ({kind:'folder',uri:pathToFileURL(dir).href}));
  const present = async list => {
    const row = store.get(key);
    await new RunNoticePresenter(worker, storage, 'zh-cn', controller.signal, () => list).present([row]);
    return row;
  };
  const item = await present(recent);
  assert.equal(item.assistant.folder, pathToFileURL(workdir).href);
  assert.equal(item.turnId, turnId);
  assert.equal(item.detail, '开发助手 · IDE · same name · 运行失败');
  assert.equal((await present(recent.slice(0,1))).assistant.folder, '');
  assert.deepEqual(store.get(key).target, target);
});
