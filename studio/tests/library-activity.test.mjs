import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readRunningLibraryProjects } from '../extensions/studio-workstation/src/library-activity.ts';

async function fixture(t) {
  const storage = await mkdtemp(path.join(tmpdir(), 'studio-activity-leases-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const now = Date.now(), projectId = randomUUID();
  const uri = name => pathToFileURL(path.join(storage, name)).href;
  const lease = async (scope = '', entryId = 'main', id = projectId) => {
    const directory = path.join(storage, 'projects', id, scope, 'entries', entryId, 'activity');
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, `${randomUUID()}.json`);
    return (runs, overrides) => writeFile(file, JSON.stringify({ version: 1, projectId: id, entryId, pid: process.pid, updatedAt: now, runs, ...overrides }));
  };
  return { now, projectId, uri, lease, read: (projects, readLegacyOrigins) => readRunningLibraryProjects(storage, projects, now, readLegacyOrigins) };
}

test('the launcher sees runs from any entry and clears them independently on completion', async t => {
  const f = await fixture(t);
  const project = { projectId: f.projectId, uri: f.uri('source'), distribution: 'source' };
  const writeA = await f.lease('', 'main'), writeB = await f.lease('', 'child'), writeOtherWindow = await f.lease('', 'child');
  const running = (id, status = 'running', time = f.now - 100) => ({ id, status, changedAt: time });
  await writeA([]); await writeB([]);
  assert.deepEqual(await f.read([project]), []);
  await writeA([running('a')]); await writeB([running('b')]);
  assert.deepEqual(await f.read([project]), [project.uri]);
  await writeA([running('a', 'success')]);
  assert.deepEqual(await f.read([project]), [project.uri]);
  await writeOtherWindow([running('b', 'waiting_for_input', f.now - 10), { id: 'history', status: 'running' }]);
  assert.deepEqual(await f.read([project]), [], 'a newer approval wait supersedes an old running snapshot');
});

test('Kanban activity needs a live, ready page in the matching copy, without synthetic runs', async t => {
  const f = await fixture(t);
  const source = { projectId: f.projectId, uri: f.uri('source') };
  const release = { ...source, uri: f.uri('release') };
  const rows = [source, release];
  const first = await f.lease('', 'board'), second = await f.lease('', 'board');
  const ready = { projectType: 'kanban', projectDirectory: fileURLToPath(release.uri), kanbanRunning: true };
  for (const invalid of [{ kanbanRunning: false }, { kanbanRunning: 'true' }, { projectType: 'bot' },
    { updatedAt: f.now - 21_000 }, { projectDirectory: undefined }, { pid: -1 }]) {
    await first([], { ...ready, ...invalid });
    assert.deepEqual(await f.read(rows), []);
  }
  await first([], ready);
  await second([], ready);
  assert.deepEqual(await f.read(rows), [release.uri]);
  await first([]);
  assert.deepEqual(await f.read(rows), [release.uri]);
  await second([]);
  assert.deepEqual(await f.read(rows), []);
});

test('assigns green dots to the executing directory even when copies share a project ID', async t => {
  const f = await fixture(t);
  const source = { projectId: f.projectId, uri: f.uri('source'), distribution: 'source' };
  const release = { ...source, uri: f.uri('release'), distribution: 'release' };
  const snapshot = { ...release, uri: f.uri('another snapshot') };
  const rows = [source, release, snapshot];
  const [writeSource, writeRelease] = await Promise.all([f.lease(), f.lease()]);
  const sourceRun = { id: 'dev-task', status: 'running', changedAt: f.now - 200 };
  const releaseRun = { id: 'release-task', status: 'running', changedAt: f.now - 100 };
  await writeSource([sourceRun], { projectDirectory: fileURLToPath(source.uri) });
  assert.deepEqual(await f.read(rows), [source.uri]);
  await writeRelease([releaseRun], { projectDirectory: fileURLToPath(release.uri) });
  assert.deepEqual(await f.read(rows), [source.uri, release.uri]);
  await writeSource([{ ...sourceRun, status: 'success' }], { projectDirectory: fileURLToPath(source.uri) });
  assert.deepEqual(await f.read(rows), [release.uri]);
});

test('uses the process manager for legacy leases and prefers the runtime that proves execution', async t => {
  const f = await fixture(t);
  const source = { projectId: f.projectId, uri: f.uri('dev') };
  const release = { ...source, uri: f.uri('snapshot') };
  const rows = [source, release];
  const run = { id: 'same-run', status: 'running', changedAt: f.now - 100 };
  const writeLegacy = await f.lease();
  let requests = 0;
  const located = async projectId => {
    requests++;
    return [{ projectId, pid: process.pid, directory: fileURLToPath(source.uri) }];
  };
  await writeLegacy([{ ...run, status: 'success' }]);
  assert.deepEqual(await f.read(rows, () => located(f.projectId)), []);
  assert.equal(requests, 0);
  await writeLegacy([run]);
  assert.deepEqual(await f.read(rows, () => located(f.projectId)), [source.uri]);
  assert.equal(requests, 1);
  assert.deepEqual(await f.read(rows, () => located(randomUUID())), []);
  assert.deepEqual(await f.read(rows, async () => { throw new Error('Older process manager'); }), []);

  // The legacy dev window echoed a run actually executed by the release.
  await (await f.lease())([run], { projectDirectory: fileURLToPath(release.uri) });
  assert.deepEqual(await f.read(rows, () => located(f.projectId)), [release.uri]);
});

test('keeps legacy activity when there is one copy and isolates Bot instances and stale leases', async t => {
  const f = await fixture(t);
  const instance = randomUUID(), other = randomUUID();
  const instanceUri = f.uri(`${instance}.code-workspace`);
  const source = { projectId: f.projectId, uri: f.uri('template'), distribution: 'source' };
  const release = { ...source, uri: f.uri('installed'), distribution: 'release' };
  const managed = { uri: instanceUri, managed: true };
  const candidates = [source, release, managed, { uri: f.uri(`${other}.code-workspace`), projectId: f.projectId, managed: true },
    { uri: 'file:///broken%name.code-workspace', managed: true }, { uri: f.uri('bad'), projectId: '../../release' },
    { uri: 'vscode-remote://dev/bot', projectId: f.projectId }];
  const runs = [{ id: 'running', status: 'running', changedAt: f.now - 100 }];
  await (await f.lease())(runs, { updatedAt: f.now - 20_001 });
  await (await f.lease())(runs, { pid: 0x7fff_ffff });
  await (await f.lease())(runs, { projectId: randomUUID() });
  await (await f.lease())(runs);
  const writeFolderBot = await f.lease(path.join('instances', instance));
  await writeFolderBot(runs);
  assert.deepEqual(await f.read(candidates), [instanceUri], 'an older lease cannot identify one of multiple copies');
  assert.deepEqual(await f.read(candidates.filter(row => row !== release)), [source.uri, instanceUri]);
  await writeFolderBot([{ ...runs[0], status: 'aborted' }]);
  assert.deepEqual(await f.read(candidates), []);
  assert.deepEqual(await f.read([source]), [source.uri]);
});
