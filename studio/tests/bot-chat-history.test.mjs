import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { register } from 'tsx/esm/api';

register();
const { localEntryDirectory } = await import('@steamharness/project-manifest/node');
const { readBotChats, searchBotChats } = await import('../extensions/studio-workstation/src/bot-chat-history.ts');

test('search returns only visible user and assistant message excerpts, isolated by instance', async t => {
  const storage = await mkdtemp(path.join(tmpdir(), 'studio-chat-search-'));
  t.after(() => rm(storage, { recursive:true, force:true }));
  const projectId = randomUUID(), id = randomUUID(), hidden = randomUUID(), deleted = randomUUID();
  const source = {projectId, entryId:'main', directory:'/project', uri:'file:///project'};
  const directory = localEntryDirectory(storage, projectId, 'main');
  await mkdir(path.join(directory,'runtime'),{recursive:true});
  const db = new DatabaseSync(path.join(directory,'runtime','history.sqlite'));
  db.exec('CREATE TABLE history(kind TEXT,key TEXT,deleted INTEGER,record TEXT)');
  const insert = (key, messages, removed=0) => db.prepare('INSERT INTO history VALUES(?,?,?,?)').run('conversation',key,removed,
    JSON.stringify({state:{draft:{text:'secret'}},queue:[{text:'secret'}],messages:messages.map(value=>({value}))}));
  insert(id,[{role:'user',content:'Hello 你好 100%_ok',modelRequest:{key:'secret'}},
    {role:'assistant',content:'x'.repeat(2000)+'你好，已完成'+'y'.repeat(2000),events:[{text:'secret'}]},
    {role:'tool',content:'secret'}]);
  insert(hidden,[{role:'user',content:'secret 你好'}]);
  insert(deleted,[{role:'user',content:'secret 你好'}],1);
  db.close();
  const sessions = [{id,updatedAt:30},{id:deleted,updatedAt:40}];
  const search = query => searchBotChats({storage,query,targets:[{source,sessions},
    {source:{...source,instanceId:randomUUID()},sessions}]});
  assert.deepEqual(await search('secret'),[]);
  assert.deepEqual(await search(''),[]);
  assert.deepEqual(await search('hello'),[{id,key:JSON.stringify(['bot',projectId,'main',null]),excerpt:'Hello 你好 100%_ok'}]);
  assert.equal((await search('%_ok')).length,1);
  const matches=await search('你好');
  assert.equal(matches.length,1);
  assert.match(matches[0].excerpt,/你好，已完成/);
  assert.ok(matches[0].excerpt.length<120);
  assert.deepEqual(await readdir(path.join(directory,'runtime')),['history.sqlite']);
});

test('Workflow Workbench reads only run metadata, routes live runs by directory and keeps Bot history separate', async t => {
  const storage = await mkdtemp(path.join(tmpdir(), 'studio-workflow-list-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const projectId = randomUUID(), run = randomUUID(), pinned = randomUUID(), waiting = randomUUID(), failed = randomUUID(), chat = randomUUID();
  const source = { projectId, entryId: 'build', kind: 'workflow', directory: '/src', uri: 'file:///src' };
  const release = { ...source, directory: '/release', uri: 'file:///release' };
  const root = localEntryDirectory(storage, projectId, 'build');
  await mkdir(path.join(root, 'runtime'), { recursive: true });
  const db = new DatabaseSync(path.join(root, 'runtime', 'history.sqlite'));
  db.exec('CREATE TABLE history(kind TEXT,key TEXT,deleted INTEGER,record TEXT)');
  const insert = (key, state, kind = 'run', deleted = 0) => db.prepare('INSERT INTO history VALUES(?,?,?,?)').run(kind, key, deleted,
    JSON.stringify({ state: { title: 'Build', params: { token: 'private' }, logs: 'private output', ...state } }));
  insert(pinned, { createdAt: 1, pinnedAt: 50, status: 'success' });
  insert(run, { createdAt: 40, status: 'running' });
  insert(waiting, { createdAt: 30, pendingInput: { secret: 'private' }, status: 'waiting_for_input' });
  insert(failed, { createdAt: 20, status: 'failed' });
  for (const [index, status] of ['aborted', 'timed_out', 'interrupted', 'running'].entries()) insert(randomUUID(), { createdAt: 15 - index, status });
  insert(chat, { createdAt: 80 }, 'conversation');
  insert(randomUUID(), { createdAt: 90 }, 'run', 1);
  db.close();
  const now = Date.now();
  await mkdir(path.join(root, 'activity'));
  await writeFile(path.join(root, 'activity', `${randomUUID()}.json`), JSON.stringify({ version: 1, projectId, entryId: 'build', pid: process.pid,
    projectDirectory: release.directory, updatedAt: now, runs: [{ id: run, status: 'running', changedAt: now }] }));
  const [workflow, bot] = await readBotChats({ storage, sources: [source, release, { ...source, kind: 'bot' }] });
  assert.deepEqual(workflow.sessions.slice(0, 3).map(row => row.id), [run, waiting, failed]);
  assert.deepEqual(workflow.sessions.map(row => row.status), ['running', 'waiting', 'failed', 'aborted', 'timed_out', 'interrupted', undefined, 'success']);
  assert.equal(workflow.sessions[0].executingUri, release.uri);
  assert.equal(workflow.sessions.at(-1).id, pinned, 'pins have their own section and cannot displace the five latest runs');
  assert.equal(workflow.sessions.at(-1).pinnedAt, 50);
  assert.deepEqual(bot.sessions.map(row => row.id), [chat]);
  assert.doesNotMatch(JSON.stringify(workflow), /private/);
  const [visible] = await readBotChats({ storage, sources: [source], previous: new Map([[workflow.key, workflow.revision]]) });
  assert.deepEqual(visible.sessions, workflow.sessions.slice(1));
});

test('Bot tree separates instances and entries, deduplicates shared copies and ignores stale leases without reading message bodies', async t => {
  const storage = await mkdtemp(path.join(tmpdir(), 'studio-chat-list-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const projectId = randomUUID(), instanceId = randomUUID(), sessionId = randomUUID(), im = randomUUID(), waiting = randomUUID();
  const source = { projectId, entryId: 'main', directory: '/src', uri: 'file:///src' };
  const sources = [source, { ...source, directory: '/release', uri: 'file:///release' }, { ...source, entryId: 'second' }, { ...source, instanceId, uri: 'file:///review.code-workspace' }];
  const directory = localEntryDirectory(storage, projectId, 'main');
  const file = path.join(directory, 'runtime', 'history.sqlite');
  await mkdir(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE history(kind TEXT,key TEXT,deleted INTEGER,record TEXT)');
  const insert = (id, state, message = {}, deleted = 0) => db.prepare('INSERT INTO history VALUES(?,?,?,?)').run('conversation', id, deleted, JSON.stringify({ state, messages: [{ value: { ...message, content: 'private content' } }] }));
  insert(sessionId, { title: 'Main', updatedAt: 100 });
  insert(im, { title: 'IM call', origin: 'host', pinnedAt: 2 });
  insert(waiting, { title: 'Approval', updatedAt: 90 }, { pendingInput: { secret: 'do not expose' } });
  insert(randomUUID(), { title: 'Deleted' }, {}, 1);
  db.close();
  await mkdir(path.join(directory, 'activity'));
  const now = Date.now();
  const write = updatedAt => writeFile(path.join(directory, 'activity', `${projectId}.json`), JSON.stringify({ version: 1, projectId, entryId: 'main', pid: process.pid, projectDirectory: '/release', updatedAt,
    runs: [{ id: 'a', sessionId, status: 'running', changedAt: updatedAt }] }));
  await write(now);
  const result = await readBotChats({ storage, sources });
  assert.equal(result.length, 3);
  assert.deepEqual(result[0].uris, [source.uri, sources[1].uri]);
  assert.deepEqual(result[0].sessions.map(s => s.id), [im, sessionId, waiting]);
  assert.equal(result[0].sessions[0].im, true);
  assert.equal(result[0].sessions[1].executingUri, sources[1].uri);
  assert.equal(result[0].sessions[1].status, 'running');
  const [sourceOnly] = await readBotChats({ storage, sources: [source] });
  assert.deepEqual(sourceOnly.sessions.map(s => s.id), [im, waiting], 'a running turn in an unjoined copy cannot be opened on the joined copy');
  assert.equal(result[0].sessions[2].status, 'waiting');
  assert.doesNotMatch(JSON.stringify(result), /private content|do not expose/);
  assert.deepEqual(result.slice(1).map(g => g.sessions), [[], []]);
  await write(now - 25_000);
  assert.equal((await readBotChats({ storage, sources }))[0].sessions[1].status, undefined);
  assert.deepEqual(await readdir(path.dirname(file)), ['history.sqlite']);
  assert.deepEqual(await readdir(path.join(storage, 'projects', projectId)), ['entries']);
  const previous = new Map(result.map(group => [group.key, group.revision]));
  const refresh = await readBotChats({ storage, sources, previous });
  assert.equal(refresh[0].sessions[1].status, undefined, 'stale lease changes the summary even when the database is unchanged');
  assert.equal(refresh[1].sessions, undefined, 'unmodified entries do not need another query');
});
