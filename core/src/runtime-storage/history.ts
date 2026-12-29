import { randomBytes, randomUUID } from "node:crypto";
import type { AgentStorageFactory } from "../agent/storage";
import type { BotMemoryScope, BotMemoryStore } from "./bot-memory";
import type { BotFileWorkspace } from "./bot-files";
import type { BotArtifactStore } from "./bot-artifacts";
import type { TokenUsageEntry } from "../token-usage";
import { RuntimeStorageError, type AgentSessionSnapshot, type RuntimeHistoryKind, type RuntimeHistoryRecord, type RuntimeWorkspace, type RuntimeWorkspaceInput } from "./contract";
import { ServerAgentStorage, runtimeStorageRequest, type ServerAgentStorageOptions } from "./server";
import type { RuntimeOutputAppend, RuntimeOutputDetails, RuntimeOutputPage, RuntimeOutputSummary, RuntimeOutputTimeline, RuntimeTimelineQuery } from "./output-journal";
export type { RuntimeOutputAppend, RuntimeOutputDetails, RuntimeOutputPage, RuntimeOutputSummary, RuntimeOutputTimeline, RuntimeTimelinePoint, RuntimeTimelineQuery } from "./output-journal";

/** A local checkpoint carries display events. Detailed trace batches use stable message IDs. */
export interface ConversationTraceBatch {
  messageId: string;
  append: Record<string, unknown>[];
  replace?: boolean;
}

export interface ConversationChanges {
  changed: { record: RuntimeHistoryRecord; journaled: boolean }[];
  drafts: { key: string; revision: number; draft: unknown }[];
  removed: string[];
}

export interface RuntimeHistoryLease {
  assertOwned(): void;
  write(record: RuntimeHistoryRecord): Promise<RuntimeHistoryRecord>;
  /** Atomically commit a conversation checkpoint and its new trace events. Returns the committed revision. */
  writeConversation?(record: RuntimeHistoryRecord, traces: ConversationTraceBatch[]): Promise<number>;
  /** Update one existing draft without serializing the transcript. */
  writeConversationDraft?(key: string, revision: number, draft: unknown): Promise<number>;
  /** Local run journal; the matching execution lease is required for writes. */
  appendRunOutput?(runId: string, input: RuntimeOutputAppend): Promise<RuntimeOutputSummary>;
  delete(record: Pick<RuntimeHistoryRecord, "kind" | "key" | "scope" | "revision">): Promise<void>;
  usage(entry: TokenUsageEntry): Promise<void>;
  close(): Promise<void>;
}

export const BOT_MEMORY_DIRECTORY_VERSION = 1;

/** An optional selector supplied by the local host. The selector is a workspace directory, not a storage path. */
export interface BotMemoryDirectories {
  readonly kind: "workspace-roots" | "folder-context";
  readonly primary: string;
  readonly roots: readonly string[];
  withStore<T>(scope: BotMemoryScope, projectPath: string, use: (store: BotMemoryStore) => Promise<T>): Promise<T>;
}

export interface RuntimePersistence {
  /** The host admits the current run separately from providing storage for management. */
  allowBotSettings?: boolean;
  botSettings?(scope: BotMemoryScope, conversationId?: string): import("./bot-settings").BotSettings;
  /** Shared by this Bot's conversations; never keyed by account or conversation ID. */
  botMemory?(scope: BotMemoryScope): BotMemoryStore;
  botMemoryDirectories?: BotMemoryDirectories;
  /** Optional host-local files. Separate Bot instances must use separate runtime directories. */
  botFiles?(scope: { projectId: string; entryId: string }): BotFileWorkspace | undefined;
  botArtifacts?(scope: { projectId: string; entryId: string }): BotArtifactStore | undefined;
  /** Set only by a trusted local conversation host. No model argument may enable this. */
  allowBotArtifactPublish?: boolean;
  list(kind: RuntimeHistoryKind): Promise<RuntimeHistoryRecord[]>;
  /** Live keys and revisions for polling without loading messages or trace events. */
  listRevisions?(kind: RuntimeHistoryKind): Promise<Pick<RuntimeHistoryRecord, "key" | "revision">[]>;
  /** Local incremental view. list("conversation") always returns full records for backup. */
  readConversationChanges?(known: ReadonlyMap<string, number>): Promise<ConversationChanges>;
  readConversationEvents?(key: string, revision: number, messageId: string): Promise<Record<string, unknown>[]>;
  readRunOutputPage?(runId: string, page?: number, pageSize?: number): Promise<RuntimeOutputPage>;
  readRunOutputTimeline?(runId: string, query?: RuntimeTimelineQuery): Promise<RuntimeOutputTimeline>;
  readRunOutputDetails?(runId: string): Promise<RuntimeOutputDetails>;
  readRunOutputReferences?(runId: string): Promise<string[]>;
  acquire(scope: string, onLost?: (error: Error) => void): Promise<RuntimeHistoryLease>;
  agentStorage(conversationId: string, sessionKey: string): AgentStorageFactory;
  agentSessions(conversationId: string): Promise<string[]>;
  exportSession(sessionKey: string): Promise<AgentSessionSnapshot>;
  importSession(sessionKey: string, snapshot: AgentSessionSnapshot): Promise<void>;
  deleteSession(sessionKey: string): Promise<void>;
  close(): Promise<void>;
}
export interface ServerRuntimePersistenceOptions extends Omit<ServerAgentStorageOptions, "sessionKey" | "workspace"> {
  workspace: RuntimeWorkspaceInput | { id: string };
  /** Resolve unpublished local projects to registered project identity when authorized. */
  resolveProject?: boolean;
}

export function agentRuntimeSessionKey(conversationId: string, sessionKey: string): string {
  return `agent:${encodeURIComponent(conversationId)}:${encodeURIComponent(sessionKey)}`;
}

/** Requires a Server connection. Use this client explicitly for remote runtime history. */
export function createServerRuntimePersistence(options: ServerRuntimePersistenceOptions): RuntimePersistence {
  options = { ...options, ownerToken: randomBytes(32).toString("base64url") };
  let workspace: Promise<RuntimeWorkspace> | undefined;
  const leases = new Set<RuntimeHistoryLease>();
  const activeScopes = new Set<string>();
  const resolve = () => workspace ??= ("id" in options.workspace
    ? runtimeStorageRequest<RuntimeWorkspace>(options, `/workspaces/${encodeURIComponent(options.workspace.id)}`)
    : runtimeStorageRequest<RuntimeWorkspace>(options, options.resolveProject ? "/workspaces/resolve" : "/workspaces", options.workspace))
    .catch(error => { workspace = undefined; throw error; });
  return {
    async list(kind) {
      return runtimeStorageRequest(options, `/workspaces/${(await resolve()).id}/history/${kind}`);
    },
    async acquire(scope, onLost) {
      if (activeScopes.has(scope)) throw new RuntimeStorageError("RUNTIME_STORAGE_OWNER_CONFLICT", "This scope already has an execution owner.");
      activeScopes.add(scope);
      let storage: ServerAgentStorage;
      try { storage = await ServerAgentStorage.open({ ...options, onLeaseLost: onLost ?? options.onLeaseLost, workspace: { id: (await resolve()).id }, sessionKey: `host:${scope}` }); }
      catch (error) { activeScopes.delete(scope); throw error; }
      let closing: Promise<void> | undefined;
      const lease: RuntimeHistoryLease = {
        assertOwned: () => storage.assertOwned(),
        write: record => storage.operation({ kind: "history.write", requestId: randomUUID(), record }),
        delete: ({ kind, key, scope, revision }) => storage.operation({ kind: "history.delete", requestId: randomUUID(), record: { kind, key, scope, revision } }),
        usage: entry => storage.operation({ kind: "usage", requestId: randomUUID(), entry }),
        close() {
          return closing ??= storage.close().finally(() => { leases.delete(lease); activeScopes.delete(scope); });
        },
      };
      leases.add(lease);
      return lease;
    },
    agentStorage(conversationId, sessionKey) {
      return { label: "SteamHarness PostgreSQL", async open() {
        const storage = await ServerAgentStorage.open({ ...options, ownerToken: undefined, workspace: { id: (await resolve()).id }, sessionKey: agentRuntimeSessionKey(conversationId, sessionKey) });
        return { storage, failure: storage.failureSignal, release: () => storage.close() };
      } };
    },
    async agentSessions(conversationId) {
      return runtimeStorageRequest(options, `/workspaces/${(await resolve()).id}/agent-sessions?prefix=${encodeURIComponent(`agent:${encodeURIComponent(conversationId)}:`)}`);
    },
    async exportSession(sessionKey) {
      return runtimeStorageRequest(options, `/workspaces/${(await resolve()).id}/snapshot?sessionKey=${encodeURIComponent(sessionKey)}`);
    },
    async importSession(sessionKey, snapshot) {
      const storage = await ServerAgentStorage.open({ ...options, ownerToken: undefined, workspace: { id: (await resolve()).id }, sessionKey });
      try { await storage.operation({ kind: "snapshot.import", requestId: randomUUID(), snapshot }); }
      finally { await storage.close(); }
    },
    async deleteSession(sessionKey) {
      const storage = await ServerAgentStorage.open({ ...options, ownerToken: undefined, workspace: { id: (await resolve()).id }, sessionKey });
      try { await storage.operation({ kind: "session.delete", requestId: randomUUID() }); }
      finally { await storage.close(); }
    },
    async close() { await Promise.all([...leases].map(lease => lease.close())); },
  };
}

export function emptyRuntimeRecord(kind: RuntimeHistoryKind, key: string, scope = key): RuntimeHistoryRecord {
  return { kind, key, scope, revision: 0, state: {}, messages: [], queue: [], events: [], values: [] };
}
