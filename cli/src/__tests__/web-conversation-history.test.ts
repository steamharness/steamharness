import { afterEach, expect, it, vi } from 'vitest';
import { createMemoryRuntimePersistence, type RuntimePersistence } from 'steamharness/runtime-storage';
import { ConversationHistory, decodeSession, encodeSession } from '../web/conversation-history';
import { ConversationOwnership } from '../web/conversation-ownership';
import type { ConversationSession } from '../web/workflow-types';
const owners: ConversationOwnership[] = [];
afterEach(async () => { await Promise.all(owners.splice(0).map(owner => owner.close())); });
async function fixture() {
  const persistence = createMemoryRuntimePersistence();
  const sessions: ConversationSession[] = ['left', 'right'].map(id => ({ id, title: id, messages: [{ id, role: 'assistant', content: id, events: [{ type: 'chunk', value: id }] }] }));
  for (const session of sessions) { const lease = await persistence.acquire(session.id); await lease.write(encodeSession(session, 0)); await lease.close(); }
  const create = async (id: string, backend: RuntimePersistence = persistence) => {
    const ownership = new ConversationOwnership(() => backend); owners.push(ownership);
    const history = new ConversationHistory(() => backend, ownership), local = await history.read();
    await ownership.assertWritable(id, id); ownership.select(id, id);
    await history.refresh(ownership.takeAcquired()); return { ownership, history, sessions: local.sessions! };
  };
  return { persistence, create, read: async () => (await persistence.list('conversation')).map(decodeSession) };
}
it('merges independent writers and preserves ordered messages, trace and queue rows', async () => {
  const f = await fixture(), a = await f.create('left'), b = await f.create('right');
  a.sessions[0].title = 'A'; b.sessions[1].title = 'B';
  a.sessions[0].queuedInputs = [{ id: 'queued', text: 'next', params: {}, attachments: [], createdAt: 1 }];
  await Promise.all([a.history.save(a.sessions, 'left'), b.history.save(b.sessions, 'right')]);
  expect(await f.read()).toMatchObject([{ title: 'A', queuedInputs: [{ id: 'queued' }], messages: [{ events: [{ value: 'left' }] }] }, { title: 'B' }]);
  expect((await a.history.refresh())!.sessions![1].title).toBe('B');
  expect(await a.history.refresh()).toBeUndefined();
});
it('polls revisions without loading unchanged traces and reloads for ownership, folder and external writes', async () => {
  const f = await fixture();
  const list = vi.fn(f.persistence.list.bind(f.persistence));
  const backend: RuntimePersistence = {
    ...f.persistence, list,
    async listRevisions(kind) {
      return (await f.persistence.list(kind)).map(({ key, revision }) => ({ key, revision }));
    },
  };
  const a = await f.create('left', backend);
  const b = await f.create('right');
  list.mockClear();
  expect(await a.history.refresh()).toBeUndefined();
  a.sessions[0].title = 'saved locally';
  await a.history.save(a.sessions, 'left');
  expect(await a.history.refresh()).toBeUndefined();
  expect(list).not.toHaveBeenCalledWith('conversation');

  const acquired = await a.history.refresh(new Set(['left']));
  expect(acquired?.sessions?.[0].title).toBe('saved locally');
  expect(list).toHaveBeenCalledWith('conversation');
  await b.history.saveLastWorkdir('updated');
  expect((await a.history.refresh())?.lastWorkdir).toBe('updated');
  b.sessions[1].title = 'saved elsewhere';
  await b.history.save(b.sessions, 'right');
  expect((await a.history.refresh())?.sessions?.[1].title).toBe('saved elsewhere');
  await b.history.save(b.sessions.slice(0, 1), 'left');
  expect((await a.history.refresh())?.sessions?.map(session => session.id)).toEqual(['left']);
});
it('captures only owned sessions synchronously and strips model secrets before transport', async () => {
  const f = await fixture(), a = await f.create('left');
  Object.defineProperty(a.sessions[1].messages[0], 'content', { get() { throw new Error('foreign history serialized'); } });
  a.sessions[0].title = 'captured';
  a.sessions[0].agentParameters = { args: [], policies: {}, userSettings: { agent: { permissionPolicy: 'auto', models: [{ id: 'user', name: 'User', model: 'actual', source: 'third-party', baseUrl: 'https://example.test/v1', apiKind: 'openai-responses', apiKey: 'secret' }] } } };
  const save = a.history.save(a.sessions, 'left'); a.sessions[0].title = 'next'; await save;
  expect((await f.read())[0].title).toBe('captured'); expect(JSON.stringify(await f.read())).not.toContain('secret');
  expect(a.sessions[0].agentParameters.userSettings!.agent.models![0]).toHaveProperty('apiKey', 'secret');
});
it('deletes owned roots and children without resurrecting them from another window', async () => {
  const f = await fixture(), a = await f.create('left'), b = await f.create('right');
  a.sessions.push({ id: 'child', agentOwnerId: 'left', title: 'child', messages: [] });
  await a.history.save(a.sessions, 'left');
  await a.history.save(a.sessions.filter(session => session.id === 'right'), 'right');
  b.sessions[1].title = 'continues'; await b.history.save(b.sessions, 'right');
  expect((await f.read()).map(session => session.id)).toEqual(['right']);
});
it('keeps the committed revision after transport failure and retries the same captured state', async () => {
  const f = await fixture();
  let failed = false;
  const backend = { ...f.persistence, acquire: async (scope: string) => {
    const lease = await f.persistence.acquire(scope);
    return { ...lease, write: async (...args: Parameters<typeof lease.write>) => {
      if (!failed) { failed = true; throw new Error('unavailable'); }
      return lease.write(...args);
    } };
  } };
  const a = await f.create('left', backend); a.sessions[0].title = 'retry';
  await expect(a.history.save(a.sessions, 'left')).rejects.toThrow('unavailable');
  expect((await f.read())[0].title).toBe('left');
  await a.history.save(a.sessions, 'left'); expect((await f.read())[0].title).toBe('retry');
});
it('skips unchanged writes and refreshes after an execution owner transfers', async () => {
  const f = await fixture(), a = await f.create('left');
  const before = (await f.persistence.list('conversation'))[0].revision;
  await a.history.save(a.sessions, 'left'); expect((await f.persistence.list('conversation'))[0].revision).toBe(before);
  await a.ownership.close(); const b = await f.create('left'); b.sessions[0].title = 'new owner'; await b.history.save(b.sessions, 'left');
  expect((await a.history.refresh())!.sessions![0].title).toBe('new owner');
});
it('retries a failed ownership refresh even when the stored revision is unchanged', async () => {
  const f = await fixture();
  const list = vi.fn(f.persistence.list.bind(f.persistence));
  const a = await f.create('left', { ...f.persistence, list });
  const b = await f.create('right');
  await b.ownership.close();
  await a.ownership.assertWritable('right', 'new-page');
  list.mockRejectedValueOnce(new Error('Read interrupted'));
  await expect(a.history.refresh(a.ownership.takeAcquired())).rejects.toThrow('Read interrupted');

  const retry = a.ownership.takeAcquired();
  const reloaded = await a.history.refresh(retry);
  expect(retry.has('right')).toBe(true);
  expect(reloaded?.sessions?.find(session => session.id === 'right')?.messages[0].content).toBe('right');
  expect(await a.history.refresh(a.ownership.takeAcquired())).toBeUndefined();
});

it('upgrades a long trace once, preserves queued appends and skips unchanged records during navigation', async () => {
  const { createLocalRuntimePersistence } = await import('steamharness/runtime-storage');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'conversation-history-'));
  const backend = createLocalRuntimePersistence({ directory });
  const reader = createLocalRuntimePersistence({ directory });
  const owner = new ConversationOwnership(() => backend);
  const observer = new ConversationOwnership(() => reader);
  try {
    const initial = Array.from({ length: 320 }, (_, index) => ({ type: 'node_chunk', timestamp: index + 1,
      chunk: { type: index === 0 ? 'output_item_start' : 'output_item_delta', itemId: 'row', delta: 'x'.repeat(8192) } }));
    const session: ConversationSession = { id: 'target', title: 'Large', messages: [{ id: 'answer', role: 'assistant', content: 'result', events: initial }] };
    const lease = await backend.acquire('target');
    await lease.write(encodeSession(session, 0));
    await lease.close();
    const list = vi.spyOn(backend, 'list');
    const history = new ConversationHistory(() => backend, owner), mirror = new ConversationHistory(() => reader, observer);
    const current = (await history.read()).sessions![0];
    await mirror.read();
    await owner.assertWritable(current.id, 'page');
    owner.select('page', current.id);
    await history.refresh(owner.takeAcquired());
    current.draft = { text: 'Unsent', attachments: [] };
    const leaseForPage = owner.lease(current.id);
    const checkpoint = vi.spyOn(leaseForPage, 'writeConversation');
    const edit = vi.spyOn(leaseForPage, 'writeConversationDraft');
    await history.saveNavigation([current], current.id);
    expect(edit).toHaveBeenCalledOnce();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(await mirror.refresh()).toEqual({ drafts: [{ id: 'target', draft: current.draft }] });
    expect(await history.refresh()).toBeUndefined();
    expect(list).not.toHaveBeenCalledWith('conversation');
    const message = current.messages[0];
    const first = history.save([current], current.id);
    const latest = { type: 'node_chunk', timestamp: 999, chunk: { type: 'output_item_end', itemId: 'row' } };
    message.events!.push(latest);
    const second = history.save([current], current.id);
    await Promise.all([first, second]);
    expect(checkpoint).toHaveBeenCalledTimes(2);
    expect(checkpoint.mock.calls[1][1]).toMatchObject([{ messageId: 'answer', append: [latest] }]);
    expect(message.events).toHaveLength(2);
    const full = [...initial, latest];
    expect(await history.events(current, message)).toEqual(full);
    const restored = (await mirror.refresh())!.sessions![0];
    expect(restored.messages[0].events).toEqual(message.events);
    expect(await mirror.events(restored, restored.messages[0])).toEqual(full);
    const extra = { type: 'runtime_log', text: 'after' };
    message.events!.push(extra);
    checkpoint.mockRejectedValueOnce(new Error('disk full'));
    await expect(history.save([current], current.id)).rejects.toThrow('disk full');
    expect(await history.events(current, message)).toEqual([...full, extra]);
    await history.save([current], current.id);
    expect((await reader.list('conversation'))[0].events.map(row => row.value.event)).toEqual([...full, extra]);
    expect((await mirror.refresh())?.sessions?.[0].messages[0].events?.at(-1)).toEqual(extra);
    Object.defineProperty(message, 'content', { get() { throw new Error('navigation walked the transcript'); } });
    current.draft = { text: 'New edit', attachments: [] };
    await history.saveNavigation([current], current.id);
    await history.saveNavigation([], current.id);
    expect(edit).toHaveBeenCalledTimes(2);
    expect(await mirror.refresh()).toEqual({ drafts: [{ id: 'target', draft: current.draft }] });
    expect(await mirror.refresh()).toBeUndefined();
  } finally {
    await owner.close(); await observer.close(); await backend.close(); await reader.close();
    await rm(directory, { recursive: true, force: true });
  }
});
