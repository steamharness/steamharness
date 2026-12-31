import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { copyRuntimePersistence, createLocalRuntimePersistence, createMemoryRuntimePersistence, emptyRuntimeRecord } from "../runtime-storage";

async function fixture(t: test.TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), "conversation-journal-"));
  const store = createLocalRuntimePersistence({ directory });
  const other = createLocalRuntimePersistence({ directory });
  t.after(async () => { await store.close(); await other.close(); await rm(directory, { recursive: true, force: true }); });
  const lease = await store.acquire("session");
  const record = emptyRuntimeRecord("conversation", "session");
  record.state = { id: "session", title: "Session", agent: { turns: ["details"], backgroundCount: 1 }, draft: { text: "draft" } };
  record.messages = [{ id: "answer", value: { role: "assistant", content: "visible", items: ["large output"], runId: "run" } }];
  record.events = [{ id: "0:0", value: { messageIndex: 0, event: { type: "summary" } } }];
  return { store, other, lease, record, directory };
}

test("a worktree header identifies the linked checkout without copying the full Git state", async t => {
  const { other, lease, record, directory } = await fixture(t);
  const workdir = path.join(directory, "git-worktrees", "project", "12345678-abc");
  const source = path.join(directory, "source");
  const branch = "steamharness/12345678-abc";
  record.state.workdir = workdir;
  record.state.gitWorktree = { source, branch, baseRef: "refs/heads/main", baseCommit: "a".repeat(40) };
  const revision = await lease.writeConversation!(record, []);
  const db = new DatabaseSync(path.join(directory, "history.sqlite"), { readOnly: true });
  try {
    const header = JSON.parse(String(db.prepare("SELECT record FROM history WHERE kind='conversation'").get()?.record));
    assert.equal(header.state.workdir, workdir);
    assert.deepEqual(header.state.gitWorktree, { branch, source });
  } finally { db.close(); }
  const saved = await other.readConversationChanges!(new Map());
  assert.deepEqual(saved.changed, [{ record: { ...record, revision }, journaled: true }]);
});

test("detached worktree headers keep the directory ID without inventing a branch", async t => {
  const { other, lease, record, directory } = await fixture(t);
  const id = "12345678-abc", source = path.join(directory, "source");
  record.state.workdir = path.join(directory, "git-worktrees", "project", id);
  record.state.gitWorktree = { id, source, baseRef: "refs/heads/dev", baseCommit: "a".repeat(40) };
  const revision = await lease.writeConversation!(record, []);
  const db = new DatabaseSync(path.join(directory, "history.sqlite"), { readOnly: true });
  try {
    const header = JSON.parse(String(db.prepare("SELECT record FROM history WHERE kind='conversation'").get()?.record));
    assert.deepEqual(header.state.gitWorktree, { id, source });
  } finally { db.close(); }
  const saved = await other.readConversationChanges!(new Map());
  assert.deepEqual(saved.changed, [{ record: { ...record, revision }, journaled: true }]);
});

test("a draft advances only its own row, and a poll reads no unchanged bodies or detailed events", async t => {
  const { other, lease, record, directory } = await fixture(t);
  const raw = Array.from({ length: 260 }, (_, n) => ({ n, chunk: "large delta" }));
  const revision = await lease.writeConversation!(record, [{ messageId: "answer", append: raw }]);
  const first = await other.readConversationChanges!(new Map());
  assert.deepEqual(first.changed, [{ record: { ...record, revision }, journaled: true }]);
  const db = new DatabaseSync(path.join(directory, "history.sqlite"));
  try {
    const row = db.prepare("SELECT record FROM history WHERE kind='conversation'").get();
    assert.doesNotMatch(String(row?.record), /large output|large delta|details/);
    assert.match(String(row?.record), /visible/);
    db.exec(`CREATE TRIGGER no_body_writes BEFORE UPDATE ON conversation_bodies BEGIN SELECT RAISE(ABORT,'body rewritten'); END;
      CREATE TRIGGER no_trace_writes BEFORE INSERT ON conversation_traces BEGIN SELECT RAISE(ABORT,'events rewritten'); END;`);
    const draft = { text: "edited", attachments: [{ id: "attachment" }] };
    assert.equal(await lease.writeConversationDraft!("session", revision, draft), 2);
    assert.deepEqual(await other.listRevisions!("conversation"), [{ key: "session", revision: 2 }]);
    assert.throws(() => db.prepare("UPDATE history SET revision=revision+1,record='{}' WHERE kind='conversation'").run(), /Update the project runtime/);
    await assert.rejects(lease.writeConversationDraft!("session", revision, {}), { code: "RUNTIME_STORAGE_REVISION_CONFLICT" });
    assert.deepEqual(await other.readConversationChanges!(new Map([["session", revision]])),
      { changed: [], drafts: [{ key: "session", revision: 2, draft }], removed: [] });
    assert.deepEqual(await other.readConversationChanges!(new Map([["session", 2]])), { changed: [], drafts: [], removed: [] });
    assert.equal(db.prepare("SELECT revision FROM conversation_bodies").get()?.revision, 1);
    const [saved] = await other.list("conversation");
    assert.deepEqual(saved.state.draft, draft);
    assert.deepEqual(saved.state.agent, record.state.agent);
    assert.deepEqual(saved.events.map(item => item.value.event), raw);
    await assert.rejects(other.readConversationEvents!("session", 1, "answer"), { code: "RUNTIME_STORAGE_REVISION_CONFLICT" });
    assert.deepEqual(await other.readConversationEvents!("session", 2, "answer"), raw);
    const foreign = await other.acquire("foreign");
    await assert.rejects(foreign.writeConversationDraft!("session", 2, draft), { code: "RUNTIME_STORAGE_ACCESS_DENIED" });
    await assert.rejects(foreign.writeConversation!({ ...record, revision: 2 }, []), { code: "RUNTIME_STORAGE_ACCESS_DENIED" });
    await lease.close();
    await assert.rejects(lease.writeConversationDraft!("session", 2, draft), { code: "RUNTIME_STORAGE_LEASE_LOST" });
  } finally { db.close(); }
});

test("legacy rings recover only the last generation's matching usage without mutating backups or crossing compaction", async t => {
  const { store, other, lease, record } = await fixture(t);
  const billing = await store.acquire("core:session");
  const receipt = { projectId: "project", runId: "run", conversationId: "session", sequence: 1, createdAt: new Date().toISOString(),
    inputTokens: 100, outputTokens: 50, cachedInputTokens: 800, cacheCreationTokens: 0, reasoningTokens: 20, totalTokens: 950 };
  await billing.usage({ ...receipt, id: "15:retry", totalTokens: 200 });
  await billing.usage({ ...receipt, id: "15:answer", sequence: 2 });
  await billing.usage({ ...receipt, id: "16:other", sequence: 3, totalTokens: 970, reasoningTokens: 40 });
  await billing.close();
  const scope = { conversationId: 1, epoch: 0, foreground: false, contextUsage: { used: 930, total: 5000, source: "estimate" },
    outputs: [{ id: "agent-context-agent", title: "Context window (estimate)", display: { type: "ring" },
      content: { value: 930, total: 5000, unit: "tokens" } }] };
  const agent = { contexts: [scope], turns: [{ conversationId: 1, epoch: 0, status: "done", entryId: 13, answerId: 17, usage: { totalTokens: 1150 } }],
    history: [{ id: 15, conversationId: 1, kind: "pi.generation", status: "completed", details: { result: { entryId: 17 } } }],
    records: [] as { conversationId: number; id: number; kind: string }[] };
  record.state.agent = agent;
  const revision = await lease.writeConversation!(record, []);
  const view = async () => ((await other.readConversationChanges!(new Map())).changed[0]!.record.state.agent as typeof agent).contexts[0]!;
  assert.deepEqual((await view()).contextUsage, { used: 950, total: 5000, source: "provider" });
  assert.equal((await view()).outputs[0]!.content.value, 950);
  assert.deepEqual((await store.list("conversation"))[0]!.state.agent, agent);
  agent.records.push({ conversationId: 1, id: 18, kind: "pi.compaction" });
  await lease.writeConversation!({ ...record, revision }, []);
  assert.deepEqual(await view(), scope);
});

test("trace pages follow message IDs through insertions, replacement, backup and deletion", async t => {
  const { store, other, lease, record } = await fixture(t);
  const first = [{ value: "first" }], next = [{ value: "second" }];
  const revision = await lease.writeConversation!(record, [{ messageId: "answer", append: first }]);
  record.messages.unshift({ id: "input", value: { role: "user" } });
  const second = await lease.writeConversation!({ ...record, revision }, [{ messageId: "answer", append: next }]);
  await assert.rejects(lease.writeConversation!({ ...record, revision }, [{ messageId: "answer", append: next }]), { code: "RUNTIME_STORAGE_REVISION_CONFLICT" });
  const target = createMemoryRuntimePersistence();
  await copyRuntimePersistence({ source: store, target });
  assert.deepEqual((await target.list("conversation"))[0].events.map(event => event.value),
    [...first, ...next].map(event => ({ messageIndex: 1, event })));
  const third = await lease.writeConversation!({ ...record, revision: second }, [{ messageId: "answer", replace: true, append: next }]);
  assert.deepEqual(await other.readConversationEvents!("session", third, "answer"), next);
  const fourth = await lease.writeConversation!({ ...record, messages: [], events: [], revision: third }, []);
  assert.deepEqual(await other.readConversationEvents!("session", fourth, "answer"), []);
  await lease.delete({ ...record, revision: fourth });
  assert.deepEqual(await other.readConversationChanges!(new Map([["session", fourth]])), { changed: [], drafts: [], removed: ["session"] });
  assert.deepEqual(await store.list("conversation"), []);
  await target.close();
});

test("legacy records remain complete and failed commits never advance the trace or body", async t => {
  const { other, lease, record, directory } = await fixture(t);
  const legacy = await lease.write(record);
  assert.deepEqual((await other.readConversationChanges!(new Map())).changed, [{ record: legacy, journaled: false }]);
  const db = new DatabaseSync(path.join(directory, "history.sqlite"));
  try {
    db.exec("CREATE TRIGGER fail_checkpoint BEFORE UPDATE ON history BEGIN SELECT RAISE(ABORT,'storage failure'); END;");
    const draft = { text: "new", attachments: [] };
    legacy.revision = await lease.writeConversationDraft!(legacy.key, legacy.revision, draft);
    legacy.state.draft = draft;
    assert.deepEqual((await other.readConversationChanges!(new Map([["session", 1]]))).drafts, [{ key: "session", revision: 2, draft }]);
    assert.equal(db.prepare("SELECT revision FROM history WHERE key='session'").get()?.revision, 1);
    await assert.rejects(lease.writeConversation!(legacy, [{ messageId: "answer", append: [{ value: "only once" }] }]), /storage failure/);
    assert.deepEqual(await other.list("conversation"), [legacy]);
    for (const table of ["conversation_traces", "conversation_bodies"]) {
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0);
    }
    db.exec("DROP TRIGGER fail_checkpoint");
    const revision = await lease.writeConversation!(legacy, [{ messageId: "answer", append: [{ value: "only once" }] }]);
    assert.equal((await other.readConversationEvents!("session", revision, "answer")).length, 1);
    await lease.write({ ...legacy, revision });
    assert.deepEqual((await other.list("conversation"))[0].events, legacy.events);
  } finally { db.close(); }
});

test("large Unicode trace pages round-trip without holding the writer or admitting a stale checkpoint", async t => {
  const { directory, other, lease, record } = await fixture(t);
  const source = Array.from({ length: 180 }, (_, index) => ({ index, delta: "对话🧭".repeat(1024) }));
  const original = structuredClone(source);
  const first = lease.writeConversation!(record, [{ messageId: "answer", append: source }]);
  source[1].delta = "changed after capture";
  const revision = await first;
  const db = new DatabaseSync(path.join(directory, "history.sqlite"));
  try {
    const pages = db.prepare("SELECT length(events) AS size,typeof(events) AS format FROM conversation_traces").all();
    assert.ok(pages.length >= 3);
    assert.ok(pages.every(page => page.format === "blob" && Number(page.size) < 32_768));
  } finally { db.close(); }
  assert.deepEqual(await other.readConversationEvents!("session", revision, "answer"), original);
  const pending = lease.writeConversation!({ ...record, revision }, [{ messageId: "answer", append: source }]);
  const edited = await lease.writeConversationDraft!("session", revision, { text: "during compression" });
  await assert.rejects(pending, { code: "RUNTIME_STORAGE_REVISION_CONFLICT" });
  assert.deepEqual(await other.readConversationEvents!("session", edited, "answer"), original);
  const closed = lease.writeConversation!({ ...record, revision: edited }, [{ messageId: "answer", append: source }]);
  await lease.close();
  await assert.rejects(closed, { code: "RUNTIME_STORAGE_LEASE_LOST" });
  assert.deepEqual((await other.list("conversation"))[0].state.draft, { text: "during compression" });
});
