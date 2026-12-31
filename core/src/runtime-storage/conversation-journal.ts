import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { deflate, inflateSync } from "node:zlib";
import { RuntimeStorageError, type RuntimeHistoryRecord, type TokenUsageEntry } from "./contract";
import type { ConversationChanges, ConversationTraceBatch } from "./history";
import type { AgentSessionSnapshot } from "../agent/session-types";

// Keep the history row useful to Studio's read-only SQL readers. Polling, searching,
// archiving and saving drafts must not parse the Agent state or replay the trace.
export const CONVERSATION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS conversation_drafts(key TEXT PRIMARY KEY, revision INTEGER NOT NULL, draft TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS conversation_bodies(key TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS conversation_traces(key TEXT NOT NULL, message TEXT NOT NULL, page INTEGER NOT NULL,
    events BLOB NOT NULL, PRIMARY KEY(key,message,page));
  CREATE TRIGGER IF NOT EXISTS protect_conversation_checkpoint BEFORE UPDATE ON history
    WHEN OLD.kind='conversation' AND (
      EXISTS(SELECT 1 FROM conversation_drafts WHERE key=OLD.key) OR
      EXISTS(SELECT 1 FROM conversation_bodies WHERE key=OLD.key AND revision<>NEW.revision))
    BEGIN SELECT RAISE(ABORT,'Update the project runtime before editing this conversation.'); END;`;

const conflict = () => new RuntimeStorageError("RUNTIME_STORAGE_REVISION_CONFLICT", "History changed in another execution. Reload the committed history.");
const missing = () => new RuntimeStorageError("RUNTIME_STORAGE_NOT_FOUND", "The conversation checkpoint is missing.");
type Header = RuntimeHistoryRecord & { bodyRevision?: number };
type Entry = { key: string; revision: number; draftRevision: number | null };

function header(record: RuntimeHistoryRecord): Header {
  const { id, title, origin, createdAt, updatedAt, workdir, draft, pinnedAt, agentOwnerId, agentConversationId, agent } = record.state;
  // Studio resolves the actual checkout from the history header, without
  // loading the conversation body or trusting a path from the webview.
  const worktree = record.state.gitWorktree as { id?: unknown; branch?: unknown; source?: unknown } | undefined;
  const checkout = typeof worktree?.id === "string" ? { id: worktree.id }
    : typeof worktree?.branch === "string" ? { branch: worktree.branch } : undefined;
  const backgroundCount = (agent as { backgroundCount?: number } | undefined)?.backgroundCount;
  return {
    kind: "conversation", key: record.key, scope: record.scope, revision: record.revision, bodyRevision: record.revision,
    state: { id, title, origin, createdAt, updatedAt, workdir, draft, pinnedAt, agentOwnerId, agentConversationId,
      ...(checkout && typeof worktree?.source === "string" && { gitWorktree: { ...checkout, source: worktree.source } }),
      ...(backgroundCount !== undefined && { agent: { backgroundCount } }) },
    messages: record.messages.map(({ id, value }) => {
      const { role, content, runId, sessionRequestId, status, createdAt, durationMs, pendingInput } = value;
      return { id, value: { id: value.id, role, content, runId, sessionRequestId, status, createdAt, durationMs,
        ...(pendingInput ? { pendingInput: {} } : {}) } };
    }),
    queue: record.queue.length ? [{ id: "pending", value: {} }] : [], events: [], values: [],
  };
}

const compress = promisify(deflate);
type Page = string | Uint8Array;

// Stream deltas can repeat most of the preceding output. Cap pages by bytes as
// well as count, keeping a single oversized event intact. Small pages stay text.
function tracePages(events: Record<string, unknown>[]): Page[] {
  const pages: Page[] = [];
  const entries: string[] = [];
  let bytes = 2;
  const flush = () => {
    pages.push(`[${entries.join(",")}]`);
    entries.length = 0;
    bytes = 2;
  };
  for (const event of events) {
    const json = JSON.stringify(event), size = Buffer.byteLength(json);
    if (entries.length && (entries.length === 128 || bytes + size > 512 * 1024)) flush();
    entries.push(json);
    bytes += size + 1;
  }
  if (entries.length) flush();
  return pages;
}

/** Capture inputs before yielding. Compress off the event loop and outside the write transaction. */
export async function prepareConversation(record: RuntimeHistoryRecord, batches: ConversationTraceBatch[]) {
  if (record.kind !== "conversation") throw new TypeError("Expected conversation history.");
  const messages = new Set(record.messages.map(message => message.id));
  if (messages.size !== record.messages.length) throw new TypeError("Duplicate conversation message.");
  const seen = new Set<string>();
  const traces = batches.map(({ messageId, append, replace }) => {
    if (!messages.has(messageId) || seen.has(messageId)) throw new TypeError("Invalid conversation trace message.");
    seen.add(messageId);
    return { messageId, replace, pages: tracePages(append) };
  });
  const next = { ...record, revision: record.revision + 1 };
  const index = JSON.stringify(header(next));
  const body = JSON.stringify({ ...next, state: { ...next.state, draft: undefined } });
  for (const { pages } of traces) {
    let pending = 0;
    const worker = async () => {
      while (pending < pages.length) {
        const position = pending++, raw = pages[position];
        if (typeof raw !== "string" || raw.length < 4096) continue;
        const compressed = await compress(raw, { level: 1 });
        if (compressed.byteLength < Buffer.byteLength(raw)) pages[position] = compressed;
      }
    };
    await Promise.all([worker(), worker()]);
  }
  return (db: DatabaseSync) => {
    const key = record.key;
    const remove = db.prepare("DELETE FROM conversation_traces WHERE key=? AND message=?");
    for (const row of db.prepare("SELECT DISTINCT message FROM conversation_traces WHERE key=?").all(key)) {
      if (!messages.has(String(row.message))) remove.run(key, row.message!);
    }
    const last = db.prepare("SELECT max(page) AS page FROM conversation_traces WHERE key=? AND message=?");
    const insert = db.prepare("INSERT INTO conversation_traces(key,message,page,events) VALUES(?,?,?,?)");
    for (const { messageId, replace, pages } of traces) {
      if (replace) remove.run(key, messageId);
      let page = Number(last.get(key, messageId)?.page ?? -1);
      for (const events of pages) insert.run(key, messageId, ++page, events);
    }
    db.prepare("INSERT OR REPLACE INTO conversation_bodies(key,revision,body) VALUES(?,?,?)").run(key, next.revision, body);
    return index;
  };
}

export function removeConversation(db: DatabaseSync, key: string): void {
  db.prepare("DELETE FROM conversation_traces WHERE key=?").run(key);
  db.prepare("DELETE FROM conversation_bodies WHERE key=?").run(key);
}

export function conversationRevision(db: DatabaseSync, key: string, base: number): number {
  const row = db.prepare("SELECT revision FROM conversation_drafts WHERE key=?").get(key);
  return Number(row?.revision ?? base);
}

// Drafts have the same monotonic revision as checkpoints, but their own small
// row. Even the first edit of a legacy transcript never reads or rewrites it.
export function writeConversationDraft(db: DatabaseSync, scope: string, key: string, revision: number, draft: unknown): number {
  const row = db.prepare("SELECT scope,revision FROM history WHERE kind='conversation' AND key=? AND deleted=0").get(key);
  if (!row || conversationRevision(db, key, Number(row.revision)) !== revision) throw conflict();
  if (row.scope !== scope) throw new RuntimeStorageError("RUNTIME_STORAGE_ACCESS_DENIED", "History writes require the matching execution owner.");
  db.prepare("INSERT OR REPLACE INTO conversation_drafts(key,revision,draft) VALUES(?,?,?)").run(key, revision + 1, JSON.stringify({ draft }));
  return revision + 1;
}

function readDraft(db: DatabaseSync, key: string): { revision: number; draft: unknown } | undefined {
  const row = db.prepare("SELECT revision,draft FROM conversation_drafts WHERE key=?").get(key);
  return row && { revision: Number(row.revision), draft: JSON.parse(String(row.draft)).draft };
}

/** A single WAL snapshot covers the revision check, header, body and trace rows. */
export function readConversations<T>(db: DatabaseSync, read: () => T): T {
  db.exec("BEGIN");
  try { return read(); } finally { db.exec("ROLLBACK"); }
}

function checkpoint(db: DatabaseSync, index: Header): RuntimeHistoryRecord {
  let record: RuntimeHistoryRecord = index;
  if (index.bodyRevision !== undefined) {
    const row = db.prepare("SELECT body FROM conversation_bodies WHERE key=? AND revision=?").get(index.key, index.bodyRevision);
    if (!row) throw missing();
    record = JSON.parse(String(row.body));
    if (Object.hasOwn(index.state, "draft")) record.state.draft = index.state.draft;
  }
  const latest = readDraft(db, index.key);
  if (latest) {
    record.revision = latest.revision;
    if (latest.draft === undefined) delete record.state.draft;
    else record.state.draft = latest.draft;
  }
  return record;
}

export function conversationRevisions(db: DatabaseSync): Entry[] {
  return db.prepare(`SELECT h.key,h.revision,d.revision AS draftRevision FROM history h
    LEFT JOIN conversation_drafts d ON d.key=h.key WHERE h.kind='conversation' AND h.deleted=0 ORDER BY h.key`).all() as Entry[];
}

/** Old rings deducted reasoning from the last answer. Repair only a matching
 * per-request receipt in the live view, leaving stored checkpoints and exports alone. */
function restoreReportedContext(db: DatabaseSync, record: RuntimeHistoryRecord): void {
  const agent = record.state.agent as AgentSessionSnapshot | undefined;
  if (!Array.isArray(agent?.contexts) || !Array.isArray(agent.turns) || !Array.isArray(agent.history)) return;
  for (const scope of agent.contexts) {
    const count = scope.contextUsage;
    if (scope.foreground || !count || count.source && count.source !== "estimate" || !Array.isArray(scope.outputs)) continue;
    const ring = scope.outputs.find(item => item.display?.type === "ring" && /^agent-context[-:]/.test(item.id ?? "")
      && (item.title === "上下文窗口（估算）" || item.title === "Context window (estimate)"));
    const content = ring?.content as { value?: number; total?: number; unit?: string } | undefined;
    if (!content || content.unit !== "tokens" || content.value !== count.used || content.total !== count.total) continue;
    const turn = agent.turns.filter(item => item.conversationId === scope.conversationId && item.epoch === scope.epoch &&
      item.mode !== "steer" && item.entryId !== undefined).sort((a, b) => b.entryId! - a.entryId!)[0];
    if (turn?.status !== "done" || !turn.answerId || agent.records?.some(item => item.conversationId === scope.conversationId &&
      item.id > turn.answerId! && (item.kind === "pi.compaction" || item.kind === "pi.reset"))) continue;
    const task = agent.history.find(item => item.conversationId === scope.conversationId && item.kind === "pi.generation" &&
      item.status === "completed" && (item.details as { result?: { entryId?: number } } | undefined)?.result?.entryId === turn.answerId);
    if (!task || !Number.isSafeInteger(task.id)) continue;
    // Attempt IDs use the generation task ID as a prefix. A turn can contain
    // many generations, retries, and tool calls, so its aggregate is unsuitable.
    const row = db.prepare("SELECT record FROM usage WHERE conversation_id=? AND id GLOB ? ORDER BY rowid DESC LIMIT 1")
      .get(record.scope, `${task.id}:*`);
    if (!row) continue;
    const usage = JSON.parse(String(row.record)) as TokenUsageEntry;
    if (usage.reasoningTokens > 0 && usage.totalTokens - usage.reasoningTokens === count.used) {
      count.used = content.value = usage.totalTokens;
      count.source = "provider";
    }
  }
}

export function conversationChanges(db: DatabaseSync, known: ReadonlyMap<string, number>): ConversationChanges {
  const result: ConversationChanges = { changed: [], drafts: [], removed: [] };
  const rows = conversationRevisions(db);
  const remaining = new Set(known.keys());
  const get = db.prepare("SELECT record FROM history WHERE kind='conversation' AND key=?");
  for (const { key, revision, draftRevision } of rows) {
    remaining.delete(key);
    const previous = known.get(key);
    if (previous === (draftRevision ?? revision)) continue;
    if (draftRevision !== null && previous !== undefined && revision <= previous && previous < draftRevision) {
      result.drafts.push({ key, ...readDraft(db, key)! });
    } else {
      const index: Header = JSON.parse(String(get.get(key)!.record));
      const record = checkpoint(db, index);
      restoreReportedContext(db, record);
      result.changed.push({ record, journaled: index.bodyRevision !== undefined });
    }
  }
  result.removed = [...remaining];
  return result;
}

export function conversationEvents(db: DatabaseSync, key: string, revision: number, messageId: string): Record<string, unknown>[] {
  const row = db.prepare("SELECT revision FROM history WHERE kind='conversation' AND key=? AND deleted=0").get(key);
  if (!row || conversationRevision(db, key, Number(row.revision)) !== revision) throw conflict();
  const events: Record<string, unknown>[] = [];
  for (const page of db.prepare("SELECT events FROM conversation_traces WHERE key=? AND message=? ORDER BY page").iterate(key, messageId)) {
    const json = page.events instanceof Uint8Array ? inflateSync(page.events).toString("utf8") : String(page.events);
    for (const event of JSON.parse(json)) events.push(event);
  }
  return events;
}

export function fullConversation(db: DatabaseSync, index: Header): RuntimeHistoryRecord {
  const record = checkpoint(db, index);
  if (index.bodyRevision === undefined) return record;
  record.events = record.messages.flatMap((message, messageIndex) =>
    conversationEvents(db, record.key, record.revision, message.id).map((event, offset) => ({
      id: `${messageIndex}:${offset}`, value: { messageIndex, event },
    })));
  return record;
}
