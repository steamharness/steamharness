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
  assert.deepEqual(workflow.sessions.slice(0, 4).map(row => row.id), [pinned, run, waiting, failed]);
  assert.deepEqual(workflow.sessions.map(row => row.status), ['success', 'running', 'waiting', 'failed', 'aborted', 'timed_out', 'interrupted', undefined]);
  assert.equal(workflow.sessions[1].executingUri, release.uri);
  assert.equal(workflow.sessions[0].pinnedAt, 50);
  assert.deepEqual(bot.sessions.map(row => row.id), [chat]);
  assert.doesNotMatch(JSON.stringify(workflow), /private/);
  const [visible] = await readBotChats({ storage, sources: [source], previous: new Map([[workflow.key, workflow.revision]]) });
  assert.deepEqual(visible.sessions, workflow.sessions.filter(row => row.id !== run));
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

test('readBotChats exposes start time, end time, active duration and message count for chats and workflow runs', async t => {
  const storage = await mkdtemp(path.join(tmpdir(), 'studio-chat-timing-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const projectId = randomUUID(), chatDone = randomUUID(), chatLive = randomUUID(), runDone = randomUUID(), runLive = randomUUID();
  const botSource = { projectId, entryId: 'main', directory: '/src', uri: 'file:///src' };
  const flowSource = { projectId, entryId: 'build', kind: 'workflow', directory: '/src', uri: 'file:///src' };
  const botRoot = localEntryDirectory(storage, projectId, 'main');
  const flowRoot = localEntryDirectory(storage, projectId, 'build');
  await mkdir(path.join(botRoot, 'runtime'), { recursive: true });
  await mkdir(path.join(flowRoot, 'runtime'), { recursive: true });

  const botDb = new DatabaseSync(path.join(botRoot, 'runtime', 'history.sqlite'));
  botDb.exec('CREATE TABLE history(kind TEXT,key TEXT,deleted INTEGER,record TEXT)');
  botDb.prepare('INSERT INTO history VALUES(?,?,?,?)').run('conversation', chatDone, 0, JSON.stringify({
    state: { title: 'Finished chat', createdAt: 1_700_000_000_000, updatedAt: 1_700_000_060_000 },
    messages: [
      { value: { role: 'user', content: 'first', createdAt: 1_700_000_000_000 } },
      { value: { role: 'assistant', content: 'ok', status: 'success', createdAt: 1_700_000_000_000, durationMs: 24_000 } },
      { value: { role: 'user', content: 'second', createdAt: 1_700_000_060_000 } },
      { value: { role: 'assistant', content: 'done', status: 'success', createdAt: 1_700_000_060_000, durationMs: 16_000 } },
    ],
  }));
  botDb.prepare('INSERT INTO history VALUES(?,?,?,?)').run('conversation', chatLive, 0, JSON.stringify({
    state: { title: 'Running chat', createdAt: 1_700_000_100_000, updatedAt: 1_700_000_130_000 },
    messages: [
      { value: { role: 'assistant', content: 'turn 1', status: 'success', createdAt: 1_700_000_100_000, durationMs: 12_000 } },
      { value: { role: 'assistant', content: 'turn 2', status: 'running', createdAt: 1_700_000_130_000 } },
    ],
  }));
  botDb.close();

  const flowDb = new DatabaseSync(path.join(flowRoot, 'runtime', 'history.sqlite'));
  flowDb.exec('CREATE TABLE history(kind TEXT,key TEXT,deleted INTEGER,record TEXT)');
  flowDb.prepare('INSERT INTO history VALUES(?,?,?,?)').run('run', runDone, 0, JSON.stringify({
    state: { title: 'Finished run', createdAt: 1_700_000_200_000, updatedAt: 1_700_000_245_000, durationMs: 45_000, status: 'success' },
  }));
  flowDb.prepare('INSERT INTO history VALUES(?,?,?,?)').run('run', runLive, 0, JSON.stringify({
    state: { title: 'Live run', createdAt: 1_700_000_300_000, updatedAt: 1_700_000_310_000, status: 'running' },
  }));
  flowDb.close();

  const now = Date.now();
  await mkdir(path.join(botRoot, 'activity'), { recursive: true });
  await writeFile(path.join(botRoot, 'activity', `${randomUUID()}.json`), JSON.stringify({
    version: 1, projectId, entryId: 'main', pid: process.pid, projectDirectory: '/src', updatedAt: now,
    runs: [{ id: 'live-turn', sessionId: chatLive, status: 'running', changedAt: now }],
  }));
  await mkdir(path.join(flowRoot, 'activity'), { recursive: true });
  await writeFile(path.join(flowRoot, 'activity', `${randomUUID()}.json`), JSON.stringify({
    version: 1, projectId, entryId: 'build', pid: process.pid, projectDirectory: '/src', updatedAt: now,
    runs: [{ id: runLive, status: 'running', changedAt: now }],
  }));

  const [botGroup, flowGroup] = await readBotChats({ storage, sources: [botSource, flowSource] });
  const doneChat = botGroup.sessions.find(s => s.id === chatDone);
  assert.equal(doneChat.createdAt, 1_700_000_000_000);
  assert.equal(doneChat.endedAt, 1_700_000_076_000);
  assert.equal(doneChat.durationMs, 40_000);
  assert.equal(doneChat.messageCount, 4);
  assert.equal(doneChat.activeSince, undefined);

  const liveChat = botGroup.sessions.find(s => s.id === chatLive);
  assert.equal(liveChat.createdAt, 1_700_000_100_000);
  assert.equal(liveChat.endedAt, undefined);
  assert.equal(liveChat.durationMs, 12_000);
  assert.equal(liveChat.activeSince, 1_700_000_130_000);
  assert.equal(liveChat.messageCount, 2);

  const doneFlow = flowGroup.sessions.find(s => s.id === runDone);
  assert.equal(doneFlow.createdAt, 1_700_000_200_000);
  assert.equal(doneFlow.endedAt, 1_700_000_245_000);
  assert.equal(doneFlow.durationMs, 45_000);
  assert.equal(doneFlow.messageCount, undefined);

  const liveFlow = flowGroup.sessions.find(s => s.id === runLive);
  assert.equal(liveFlow.createdAt, 1_700_000_300_000);
  assert.equal(liveFlow.endedAt, undefined);
  assert.equal(liveFlow.activeSince, 1_700_000_300_000);
});

test('readBotChats uses the Folder Bot bound workspace directory instead of the Bot source directory', async t => {
  const storage = await mkdtemp(path.join(tmpdir(), 'studio-folder-bot-workdir-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const projectId = randomUUID(), instanceId = randomUUID(), chatNoWorkdir = randomUUID(), chatStaleWorkdir = randomUUID();
  const linked = randomUUID(), checkout = path.join(storage, 'git-worktrees', projectId, '12345678-abc');
  const detached = randomUUID(), detachedDir = path.join(storage, 'git-worktrees', projectId, 'abc12345-def');
  const root = localEntryDirectory(storage, projectId, 'main', { instanceId });
  await mkdir(path.join(root, 'runtime'), { recursive: true });
  const db = new DatabaseSync(path.join(root, 'runtime', 'history.sqlite'));
  db.exec('CREATE TABLE history(kind TEXT,key TEXT,deleted INTEGER,record TEXT)');
  db.prepare('INSERT INTO history VALUES(?,?,?,?)').run('conversation', chatNoWorkdir, 0, JSON.stringify({
    state: { title: 'Default folder bot chat', updatedAt: 200 },
  }));
  db.prepare('INSERT INTO history VALUES(?,?,?,?)').run('conversation', chatStaleWorkdir, 0, JSON.stringify({
    state: { title: 'Stale source path', updatedAt: 100, workdir: '/bot-source-dir' },
  }));
  db.prepare('INSERT INTO history VALUES(?,?,?,?)').run('conversation', linked, 0, JSON.stringify({
    state: { title: 'Linked checkout', updatedAt: 150, workdir: checkout, gitWorktree: { branch: 'steamharness/12345678-abc', source: '/target-workspace' } },
  }));
  db.prepare('INSERT INTO history VALUES(?,?,?,?)').run('conversation', detached, 0, JSON.stringify({
    state: { title: 'Detached checkout', updatedAt: 160, workdir: detachedDir, gitWorktree: { id: 'abc12345-def', source: '/target-workspace' } },
  }));
  db.close();

  const [group] = await readBotChats({
    storage,
    sources: [{ projectId, entryId: 'main', instanceId, directory: '/bot-source-dir', workdir: '/target-workspace', uri: 'file:///folder-bot.code-workspace' }],
  });
  assert.equal(group.sessions.find(s => s.id === detached)?.workdir, detachedDir);
  assert.equal(group.sessions.find(s => s.id === detached)?.gitWorktree, true);
  assert.equal(group.sessions.find(s => s.id === detached)?.worktreeName, 'target-workspace (abc12345-def)');
  assert.equal(group.sessions.find(s => s.id === linked)?.workdir, checkout);
  assert.equal(group.sessions.find(s => s.id === linked)?.gitWorktree, true);
  assert.equal(group.sessions.find(s => s.id === linked)?.worktreeName, 'target-workspace (12345678-abc)');
  assert.equal(group.sessions.find(s => s.id === chatNoWorkdir)?.workdir, '/target-workspace');
  assert.equal(group.sessions.find(s => s.id === chatStaleWorkdir)?.workdir, '/target-workspace');

  const [withoutBound] = await readBotChats({
    storage,
    sources: [{ projectId, entryId: 'main', instanceId, directory: '/bot-source-dir', uri: 'file:///folder-bot.code-workspace' }],
  });
  assert.equal(withoutBound.sessions.find(s => s.id === chatNoWorkdir)?.workdir, undefined);
});

test('concurrent streaming workflow runs stay ordered by start time while Bot conversations still sort by updatedAt', async t => {
  const storage = await mkdtemp(path.join(tmpdir(), 'studio-workflow-order-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const projectId = randomUUID();
  const pinnedRun = randomUUID(), olderRun = randomUUID(), newerRun = randomUUID(), doneRun = randomUUID();
  const olderChat = randomUUID(), newerChat = randomUUID();
  const flowSource = { projectId, entryId: 'dev', kind: 'workflow', directory: '/src', uri: 'file:///src' };
  const botSource = { projectId, entryId: 'main', kind: 'bot', directory: '/src', uri: 'file:///src' };
  const flowRoot = localEntryDirectory(storage, projectId, 'dev');
  const botRoot = localEntryDirectory(storage, projectId, 'main');
  await mkdir(path.join(flowRoot, 'runtime'), { recursive: true });
  await mkdir(path.join(flowRoot, 'activity'), { recursive: true });
  await mkdir(path.join(botRoot, 'runtime'), { recursive: true });

  const flowDb = new DatabaseSync(path.join(flowRoot, 'runtime', 'history.sqlite'));
  flowDb.exec('CREATE TABLE history(kind TEXT,key TEXT,deleted INTEGER,record TEXT)');
  const insertRun = (id, state, revision = 1) => flowDb.prepare('INSERT INTO history VALUES(?,?,?,?)').run(
    'run', id, 0, JSON.stringify({ revision, state }),
  );
  insertRun(pinnedRun, { title: 'Pinned', createdAt: 1_000, updatedAt: 1_500, pinnedAt: 50, status: 'success' });
  insertRun(olderRun, { title: 'Web Dev Server', createdAt: 2_000, updatedAt: 9_000, status: 'running' }, 10);
  insertRun(newerRun, { title: 'API Dev Server', createdAt: 3_000, updatedAt: 4_000, status: 'running' }, 5);
  insertRun(doneRun, { title: 'Health Check', createdAt: 2_500, updatedAt: 8_000, durationMs: 5_500, status: 'success' }, 3);
  flowDb.close();

  const botDb = new DatabaseSync(path.join(botRoot, 'runtime', 'history.sqlite'));
  botDb.exec('CREATE TABLE history(kind TEXT,key TEXT,deleted INTEGER,record TEXT)');
  botDb.prepare('INSERT INTO history VALUES(?,?,?,?)').run('conversation', olderChat, 0, JSON.stringify({
    state: { title: 'Older chat with newer reply', createdAt: 1_000, updatedAt: 9_000 },
  }));
  botDb.prepare('INSERT INTO history VALUES(?,?,?,?)').run('conversation', newerChat, 0, JSON.stringify({
    state: { title: 'Newer chat without reply', createdAt: 3_000, updatedAt: 3_000 },
  }));
  botDb.close();

  const now = Date.now();
  await writeFile(path.join(flowRoot, 'activity', `${randomUUID()}.json`), JSON.stringify({
    version: 1, projectId, entryId: 'dev', pid: process.pid, projectDirectory: '/src', updatedAt: now,
    runs: [
      { id: olderRun, status: 'running', changedAt: now },
      { id: newerRun, status: 'running', changedAt: now - 500 },
    ],
  }));

  const [flowGroup, botGroup] = await readBotChats({ storage, sources: [flowSource, botSource] });
  assert.deepEqual(flowGroup.sessions.map(s => s.id), [pinnedRun, newerRun, doneRun, olderRun]);
  assert.equal(flowGroup.sessions.find(s => s.id === olderRun)?.updatedAt, 2_000);
  assert.equal(flowGroup.sessions.find(s => s.id === newerRun)?.updatedAt, 3_000);
  const finished = flowGroup.sessions.find(s => s.id === doneRun);
  assert.equal(finished?.updatedAt, 2_500);
  assert.equal(finished?.endedAt, 8_000);
  assert.equal(finished?.durationMs, 5_500);
  assert.deepEqual(botGroup.sessions.map(s => s.id), [olderChat, newerChat]);
});

test('the latest draft protects both legacy and journaled chats without exposing private trace data', async t => {
  const { createLocalRuntimePersistence, emptyRuntimeRecord } = await import('../../core/dist/runtime-storage.js');
  const storage = await mkdtemp(path.join(tmpdir(), 'studio-conversation-index-'));
  const projectId = randomUUID(), source = { projectId, entryId: 'main', directory: '/project', uri: 'file:///project' };
  const directory = path.join(localEntryDirectory(storage, projectId, 'main'), 'runtime');
  const store = createLocalRuntimePersistence({ directory });
  t.after(async () => { await store.close(); await rm(storage, { recursive: true, force: true }); });
  for (const journaled of [false, true]) {
    const id = randomUUID(), lease = await store.acquire(id);
    const record = { ...emptyRuntimeRecord('conversation', id), state: { title: 'Index', id, updatedAt: 1000, draft: { text: 'secret' } },
      messages: [{ id: 'answer', value: { role: 'assistant', content: 'Visible reply', durationMs: 10, status: 'success' } }] };
    const revision = journaled ? await lease.writeConversation(record, [{ messageId: 'answer', append: [{ text: 'secret' }] }]) : (await lease.write(record)).revision;
    const read = async () => (await readBotChats({ storage, sources: [source] }))[0].sessions.find(row => row.id === id);
    assert.equal((await read()).protected, true);
    const cleared = await lease.writeConversationDraft(id, revision, { text: '', attachments: [] });
    const clean = await read();
    assert.equal(clean.revision, cleared);
    assert.equal(clean.protected, undefined);
    assert.equal(clean.durationMs, 10);
    const edited = await lease.writeConversationDraft(id, cleared, { text: '', references: [{ name: 'secret' }] });
    const pending = await read();
    assert.equal(pending.revision, edited);
    assert.equal(pending.protected, true);
    assert.ok(!JSON.stringify(pending).includes('secret'));
    const targets = [{ source, sessions: [{ id, updatedAt: 1000 }] }];
    assert.equal((await searchBotChats({ storage, targets, query: 'Visible' }))[0].id, id);
    assert.deepEqual(await searchBotChats({ storage, targets, query: 'secret' }), []);
    await lease.close();
  }
});

test('legacy worktrees read only the matching checkpoint and stay scoped to the bound folder', async t => {
  const storage = await mkdtemp(path.join(tmpdir(), 'studio-worktree-history-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const projectId = randomUUID(), instanceId = randomUUID();
  const source = path.join(storage, 'source', 'my project');
  const checkout = path.join(storage, 'git-worktrees', projectId, 'abcd1234-456');
  const branch = 'steamharness/abcd1234-456';
  const root = localEntryDirectory(storage, projectId, 'main', { instanceId });
  await mkdir(path.join(root,'runtime'), { recursive:true });
  const db = new DatabaseSync(path.join(root,'runtime','history.sqlite'));
  db.exec('CREATE TABLE history(kind TEXT,key TEXT,deleted INTEGER,record TEXT); CREATE TABLE conversation_bodies(key TEXT PRIMARY KEY,revision INTEGER,body TEXT)');
  const add = ({ workdir=checkout, revision=3, target=workdir, gitWorktree={source,branch} }={}) => {
    const key = randomUUID();
    db.prepare("INSERT INTO history VALUES('conversation',?,0,?)").run(key, JSON.stringify({ bodyRevision:3,
      state:{ title:'Chat',workdir,updatedAt:200 } }));
    db.prepare('INSERT INTO conversation_bodies VALUES(?,?,?)').run(key,revision,JSON.stringify({
      state:{workdir:target,gitWorktree,privateDetails:'do not copy'},messages:[] }));
    return key;
  };
  const linked=add(), nested=add({workdir:path.join(checkout,'package')});
  const detached=add({gitWorktree:{id:'abcd1234-456',source}});
  const invalid=[add({revision:2}),add({target:source}),add({gitWorktree:{source:storage,branch}}),
    add({gitWorktree:{id:'abcd1234-457',source,branch}}),add({gitWorktree:{id:'abcd1234-456',source:storage}}),
    add({gitWorktree:{source,branch:'steamharness/abcd1234-457'}}),add({workdir:path.join(storage,'abcd1234-456')})];
  db.close();
  const [group]=await readBotChats({ storage, sources:[{ projectId, entryId:'main', instanceId, directory:storage, workdir:source, uri:'file:///bot' }] });
  const row = id => group.sessions.find(chat=>chat.id===id);
  assert.equal(row(linked).workdir,checkout);
  assert.equal(row(nested).workdir,path.join(checkout,'package'));
  for (const id of [linked, nested, detached]) {
    assert.equal(row(id).gitWorktree,true);
    assert.equal(row(id).worktreeName,'my project (abcd1234-456)');
  }
  for (const id of invalid) {
    assert.equal(row(id).workdir,source);
    assert.equal(row(id).gitWorktree,undefined);
    assert.equal(row(id).worktreeName,undefined);
  }
  assert.ok(!JSON.stringify(group).includes('do not copy'));
});
