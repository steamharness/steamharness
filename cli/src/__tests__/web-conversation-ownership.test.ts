import { afterEach, expect, it, vi } from 'vitest';
import { createMemoryRuntimePersistence, type RuntimePersistence } from 'steamharness/runtime-storage';
import { ConversationOwnership } from '../web/conversation-ownership';
const owners: ConversationOwnership[] = [];
afterEach(async () => { await Promise.all(owners.splice(0).map(owner => owner.close())); });
function fixture(scope?: (id: string) => string) {
  const persistence = createMemoryRuntimePersistence();
  const owner = () => { const value = new ConversationOwnership(() => persistence, scope); owners.push(value); return value; };
  return { persistence, owner };
}
it('switches to read-only IM history without taking a writer or retaining the previous one', async () => {
  const f = fixture(), local = f.owner(), remote = f.owner();
  await local.assertWritable('draft', 'page'); local.select('page', 'draft');
  expect(local.selectHostHistory('page')).toEqual({ readOnly: true, reason: 'host' });
  expect(local.owns('draft')).toBe(false);
  await remote.assertWritable('im-history');
  expect(local.owns('im-history')).toBe(false);
});
it('admits one process and one page per conversation while allowing independent conversations', async () => {
  const f = fixture(), one = f.owner(), two = f.owner();
  await one.assertWritable('same', 'page-a');
  expect(one.select('page-a', 'same').readOnly).toBe(false);
  expect(one.select('page-b', 'same').readOnly).toBe(true);
  await expect(two.assertWritable('same', 'page-c')).rejects.toMatchObject({ code: 'CONVERSATION_OWNED_ELSEWHERE', message: expect.stringContaining('another window') });
  await two.assertWritable('different', 'page-c');
  expect(two.select('page-c', 'different').readOnly).toBe(false);
  await one.close(); await two.assertWritable('same', 'page-c');
});
it('moves only the selected page writer and leaves its execution lease with the running Bot', async () => {
  const f = fixture(id => id === 'child' ? 'root' : id), one = f.owner(), other = f.owner();
  await one.assertWritable('child', 'original'); one.select('original', 'child');
  await one.assertWritable('unrelated', 'third'); one.select('third', 'unrelated');
  const access = one.select('replacement', 'child');
  expect(access).toMatchObject({ readOnly: true, canTakeOver: true });
  expect(one.execute('child')).toBe(true);
  const inFlight = await one.edit('child', 'original', () => {});
  expect(() => one.takeOver('child', 'replacement', access.writerVersion)).toThrow(/updating/i);
  inFlight();
  one.takeOver('child', 'replacement', access.writerVersion);
  one.update(new Set(['child']), new Set(['child']));
  expect(one.select('original', 'child')).toMatchObject({ readOnly: true, reason: 'running' });
  await expect(one.edit('child', 'original', () => {})).rejects.toMatchObject({ code: 'CONVERSATION_OWNED_ELSEWHERE' });
  expect(one.select('replacement', 'child').readOnly).toBe(false);
  expect(one.select('third', 'unrelated').readOnly).toBe(false);
  one.detach('replacement');
  await expect(other.assertWritable('root')).rejects.toMatchObject({ code: 'CONVERSATION_OWNED_ELSEWHERE' });
  one.update(new Set(), new Set());
  await other.assertWritable('root');
});

it('fences late writes after disconnect and still lets a previously admitted edit settle', async () => {
  const f = fixture(), one = f.owner();
  const abort = new AbortController();
  await one.assertWritable('topic', 'closing'); one.select('closing', 'topic');
  const admitted = await one.edit('topic', 'closing', () => abort.signal.throwIfAborted());
  const late = one.edit('topic', 'closing', () => abort.signal.throwIfAborted());
  abort.abort(); one.detach('closing');
  await expect(late).rejects.toHaveProperty('name', 'AbortError');
  expect(one.select('replacement', 'topic')).toEqual({ readOnly: true, reason: 'opened' });
  admitted();
  expect(one.select('replacement', 'topic')).toEqual({ readOnly: false });
});

it.each(['before', 'after'])('finishes an edit admitted %s the previous document established its writer', async timing => {
  const changed = vi.fn(), persistence = createMemoryRuntimePersistence();
  const owner = new ConversationOwnership(() => persistence, undefined, changed); owners.push(owner);
  const edit = () => owner.edit('conversation', 'previous', () => undefined);
  let finish: () => void;
  if (timing === 'before') {
    const editing = edit();
    expect(owner.select('previous', 'conversation')).toEqual({ readOnly: true, reason: 'pending' });
    finish = await editing;
  } else {
    await owner.acquire('conversation');
    expect(owner.select('previous', 'conversation')).toEqual({ readOnly: false });
    finish = await edit();
  }

  owner.handoff('previous', 'replacement');
  expect(owner.select('replacement', 'conversation')).toEqual({ readOnly: true, reason: 'pending' });
  expect(owner.select('independent', 'conversation')).toMatchObject({ readOnly: true, reason: 'opened' });
  await expect(owner.edit('conversation', 'replacement', () => undefined)).rejects.toThrow();
  changed.mockClear();
  finish();
  expect(changed).toHaveBeenCalledOnce();
  expect(owner.select('replacement', 'conversation')).toEqual({ readOnly: false });
});

it('does not pin an edit for a conversation the page did not select', async () => {
  const f = fixture(), one = f.owner(), other = f.owner();
  const release = await one.edit('previous-draft', 'page', () => {});
  await expect(other.assertWritable('previous-draft')).rejects.toMatchObject({ code: 'CONVERSATION_OWNED_ELSEWHERE' });
  release(); one.update(new Set(), new Set());
  await other.assertWritable('previous-draft');
});

it('keeps an admitted edit fenced when its fork becomes independent', async () => {
  let separated = false;
  const f = fixture(id => id === 'fork' && !separated ? 'parent' : id), owner = f.owner(), other = f.owner();
  owner.scope('fork');
  await owner.assertWritable('fork', 'writer'); owner.select('writer', 'fork');
  const edit = await owner.edit('fork', 'writer', () => {});
  separated = true;
  const releaseFork = await owner.independent('fork');
  releaseFork(); owner.detach('writer'); owner.update(new Set(), new Set());
  await expect(other.assertWritable('fork')).rejects.toMatchObject({ code: 'CONVERSATION_OWNED_ELSEWHERE' });
  await expect(owner.edit('fork', 'other-window', () => {})).rejects.toMatchObject({ code: 'CONVERSATION_OWNED_ELSEWHERE' });
  edit(); owner.update(new Set(), new Set()); await other.assertWritable('fork');
});

it('does not release a replacement lease when an old fork finishes after reset', async () => {
  const owner = fixture().owner();
  const finishOld = await owner.independent('fork');
  await owner.reset(); await owner.assertWritable('fork', 'new-window');
  finishOld(); expect(owner.owns('fork')).toBe(true);
});

it('rechecks idle ownership after a save finishes with no page left', async () => {
  const f = fixture(), changed = vi.fn();
  const owner = new ConversationOwnership(() => f.persistence, undefined, changed); owners.push(owner);
  await owner.assertWritable('topic', 'page'); owner.select('page', 'topic');
  const finish = await owner.hold('topic'); owner.detach('page'); owner.update(new Set(), new Set());
  changed.mockClear(); finish(); expect(changed).toHaveBeenCalledOnce();
  owner.update(new Set(), new Set()); expect(owner.owns('topic')).toBe(false);
});
it('keeps navigation pending until the new conversation lease is acquired', async () => {
  const persistence = createMemoryRuntimePersistence();
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const changed = vi.fn();
  const backend: RuntimePersistence = { ...persistence, acquire: async (scope, onLost) => {
    if (scope === 'new') await gate;
    return persistence.acquire(scope, onLost);
  } };
  const owner = new ConversationOwnership(() => backend, undefined, changed); owners.push(owner);
  await owner.assertWritable('previous', 'page'); owner.select('page', 'previous'); changed.mockClear();
  try {
    expect(owner.select('page', 'new')).toEqual({ readOnly: true, reason: 'pending' });
    expect(owner.select('page', 'new')).toEqual({ readOnly: true, reason: 'pending' });
    expect(changed).not.toHaveBeenCalled();
  } finally { finish(); await owner.acquire('new'); }
  expect(changed).toHaveBeenCalledOnce();
  expect(owner.select('page', 'new')).toEqual({ readOnly: false });
});
it('notifies a confirmed ownership conflict once and clears it after acquisition or reset', async () => {
  const f = fixture(), other = f.owner(), changed = vi.fn();
  const owner = new ConversationOwnership(() => f.persistence, undefined, changed); owners.push(owner);
  await other.assertWritable('occupied', 'other-page');
  expect(owner.select('page', 'occupied')).toEqual({ readOnly: true, reason: 'pending' });
  await owner.acquire('occupied');
  expect(changed).toHaveBeenCalledOnce();
  expect(owner.select('page', 'occupied')).toEqual({ readOnly: true, reason: 'opened' });
  await owner.acquire('occupied');
  expect(changed).toHaveBeenCalledOnce();
  await owner.reset();
  expect(owner.select('page', 'occupied')).toEqual({ readOnly: true, reason: 'pending' });
  await owner.acquire('occupied'); await other.close();
  await owner.acquire('occupied');
  expect(owner.select('page', 'occupied')).toEqual({ readOnly: false });
  owner.detach('page');
  expect(owner.select('page', 'occupied')).toEqual({ readOnly: true, reason: 'pending' });
  await owner.acquire('occupied');
});
it('retains the execution owner after navigation and releases idle scopes', async () => {
  const f = fixture(), one = f.owner(), two = f.owner();
  await one.assertWritable('running', 'page'); one.select('page', 'running');
  expect(one.execute('running')).toBe(true);
  one.select('page', 'other');
  await expect(two.assertWritable('running')).rejects.toThrow('another window');
  one.update(new Set(), new Set());
  await two.assertWritable('running'); expect(two.owns('running')).toBe(true);
});
it('releases a destroyed view immediately while retaining a running execution owner', async () => {
  const f = fixture(), one = f.owner(), other = f.owner();
  await one.assertWritable('conversation', 'old-view'); one.select('old-view', 'conversation');
  one.execute('conversation');
  one.disconnect('old-view', () => {});
  one.detach('old-view');
  await one.assertWritable('conversation', 'new-view');
  expect(one.select('new-view', 'conversation').readOnly).toBe(false);
  await expect(other.assertWritable('conversation')).rejects.toThrow('another window');
  one.detach('new-view'); one.update(new Set(), new Set());
  await other.assertWritable('conversation', 'other-view');
  expect(other.select('other-view', 'conversation').readOnly).toBe(false);
});
it('shares only a trusted page writer while keeping view state and other pages independent', async () => {
  const f = fixture(), one = f.owner();
  one.shareWriter('group-view', 'page-a'); one.shareWriter('bot-view', 'page-a'); one.shareWriter('foreign-view', 'page-b');
  await one.assertWritable('topic', 'group-view'); one.select('group-view', 'topic');
  expect(one.select('bot-view', 'topic').readOnly).toBe(false);
  expect(one.select('foreign-view', 'topic').readOnly).toBe(true);
  await expect(one.assertWritable('topic', 'foreign-view')).rejects.toThrow('another window');
  one.detach('group-view');
  await one.assertWritable('topic', 'bot-view');
  expect(one.select('foreign-view', 'topic').readOnly).toBe(true);
  one.detach('bot-view'); await one.assertWritable('topic', 'foreign-view');
});

it('keeps the scope while another page or edit is present and fences a returning page until the final save', async () => {
  const f = fixture(id => id === 'child' ? 'root' : id), local = f.owner(), other = f.owner();
  let saved!: () => void;
  const park = vi.fn(() => new Promise<void>(resolve => { saved = resolve; }));
  const update = () => local.update(new Set(['root']), new Set(), park);
  await local.assertWritable('root', 'writer'); local.select('writer', 'root');
  local.select('child-page', 'child');
  const finish = await local.edit('root', 'writer', () => {});
  local.execute('root'); local.detach('writer'); update();
  local.detach('child-page'); update();
  expect(park).not.toHaveBeenCalled();
  finish(); update(); update();
  expect(park).toHaveBeenCalledExactlyOnceWith('root');
  expect(local.select('returning', 'root')).toEqual({ readOnly: true, reason: 'pending' });
  const editing = local.edit('root', 'returning', () => {});
  await expect(other.assertWritable('root')).rejects.toMatchObject({ code: 'CONVERSATION_OWNED_ELSEWHERE' });
  saved(); (await editing)();
  local.update(new Set(), new Set());
  expect(local.select('returning', 'root')).toEqual({ readOnly: false });
  local.detach('returning'); await other.assertWritable('root');
});
it('groups child execution with its root and retains an independent scope through its save', async () => {
  const f = fixture(id => id === 'child' ? 'root' : id), one = f.owner(), two = f.owner();
  await one.assertWritable('root', 'root-page'); one.select('root-page', 'root');
  await one.assertWritable('child', 'child-page'); one.select('child-page', 'child');
  expect(one.owns('child')).toBe(true); await expect(two.assertWritable('child')).rejects.toThrow('another window');
  const independent = new ConversationOwnership(() => f.persistence); owners.push(independent);
  await one.close(); await independent.assertWritable('child');
  const release = await independent.independent('child');
  independent.update(new Set(), new Set()); expect(independent.owns('child')).toBe(true);
  release(); independent.update(new Set(), new Set()); expect(independent.owns('child')).toBe(false);
});
it('waits for in-flight acquisitions when identity changes and never retains their leases', async () => {
  const persistence = createMemoryRuntimePersistence(); let resolve!: () => void;
  const gate = new Promise<void>(done => { resolve = done; });
  const delayed = { ...persistence, acquire: async (scope: string) => { await gate; return persistence.acquire(scope); } };
  const owner = new ConversationOwnership(() => delayed); owners.push(owner);
  const acquiring = owner.acquire('old'); const reset = owner.reset(); resolve(); await acquiring; await reset;
  expect(owner.owns('old')).toBe(false);
  const lease = await persistence.acquire('old'); await lease.close();
});
it('waits for release before reacquiring and ignores a late failure from the previous lease', async () => {
  const persistence = createMemoryRuntimePersistence();
  let finishRelease!: () => void, oldFailure!: (error: Error) => void, acquisitions = 0;
  const releaseGate = new Promise<void>(resolve => { finishRelease = resolve; });
  const backend: RuntimePersistence = { ...persistence, acquire: async (scope, onLost) => {
    const lease = await persistence.acquire(scope); acquisitions++;
    if (acquisitions !== 1) return lease;
    oldFailure = onLost!;
    return { ...lease, close: async () => { await releaseGate; await lease.close(); } };
  } };
  const owner = new ConversationOwnership(() => backend); owners.push(owner);
  await owner.assertWritable('same'); owner.update(new Set(), new Set());
  const replacement = owner.assertWritable('same');
  await Promise.resolve(); expect(acquisitions).toBe(1);
  finishRelease(); await replacement;
  oldFailure(new Error('Expired old fence'));
  expect(owner.owns('same')).toBe(true); expect(acquisitions).toBe(2);
});
it('retains a new account acquisition while an old account reset finishes', async () => {
  const oldAccount = createMemoryRuntimePersistence(), newAccount = createMemoryRuntimePersistence();
  let releaseOld!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { releaseOld = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  let backend: RuntimePersistence = { ...oldAccount, acquire: async scope => { started(); await gate; return oldAccount.acquire(scope); } };
  const owner = new ConversationOwnership(() => backend); owners.push(owner);
  const previous = owner.acquire('same'); await ready;
  const reset = owner.reset(); backend = newAccount;
  await owner.assertWritable('same');
  releaseOld(); await previous; await reset;
  expect(owner.owns('same')).toBe(true);
  const released = await oldAccount.acquire('same'); await released.close();
});
