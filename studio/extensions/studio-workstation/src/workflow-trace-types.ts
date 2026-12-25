import type { ConversationMessage, ConversationSession, OutputItem, Report, InputRequest, ResolvedInput } from './workflow-types';
import type { TraceAgentSnapshot } from './workflow-agent-types';

export interface TraceSession extends ConversationSession {
  agentOwnerId?: string; agentConversationId?: number; forkSource?: { sessionId: string; entryId: number };
  messages: (ConversationMessage & { modelRequestExecutionId?: string; modelRequestCount?: number })[];
}

export interface TraceRunSummary { id: string; title: string; status: string; createdAt?: number; durationMs?: number; entrypointId?: string }
export interface TraceRun extends TraceRunSummary {
  args?: string[]; params?: Record<string, unknown>; items?: OutputItem[]; events?: Record<string, unknown>[];
  nodes?: Record<string, unknown>[]; logs?: string; report?: Report; error?: string;
  pendingInput?: InputRequest; resolvedInputs?: ResolvedInput[];
}
export interface TraceSnapshot {
  project: { id: string; entryId: string; name: string; projectType: 'bot' | 'workflow' };
  capturedAt?: number;
  running?: boolean; sessions?: TraceSession[]; activeId?: string;
  durable?: boolean; agents?: Record<string, TraceAgentSnapshot>;
  runs?: TraceRunSummary[]; selectedId?: string; run?: TraceRun; occupiedRun?: TraceRun; occupiedRuns?: TraceRun[];
  history?: { total: number; hasMore: boolean; query: string };
  errors?: { id: string; sessionId?: string; messageId?: string; runId?: string; message: string; timestamp?: number | string }[];
}
export interface TraceTarget { sessionId?: string; messageId?: string; runId?: string }
export interface TraceModelRequestTarget { sessionId: string; messageId: string; executionId: string; requestCount?: number }
export interface TraceSelection extends TraceTarget { projectUri?: string }
export interface TracePanelState {
  type: 'trace-state'; generation: number;
  projects: { uri: string; name: string; version?: string; projectType: string }[];
  selection: TraceSelection; snapshot?: TraceSnapshot; run?: TraceRun; status: string; loading?: boolean; error?: string;
  pending?: boolean;
  modelRequests?: boolean;
  reveal?: number;
}
