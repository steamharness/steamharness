import { conversationHistoryStatus, sessionRunning, type ConversationSession } from './workflow-types';
import type { RunRecord } from './workflow-workspace';

// This projection crosses the relay. Never serialize drafts, messages, run parameters, files or agent state.
export function remoteWorkbenchTasks(sessions: readonly ConversationSession[], runs?: readonly RunRecord[]) {
  if (runs) return runs.map(run => {
    const { id, title, createdAt, updatedAt, durationMs, pinnedAt = 0 } = run;
    const status = run.pendingInput || run.status === 'waiting_for_input' ? 'waiting' : run.status;
    const active = status === 'running' || status === 'waiting';
    return { id, title: title.slice(0, 512), createdAt, updatedAt: createdAt, pinnedAt, status, durationMs,
      ...(active ? { activeSince: createdAt } : { endedAt: Math.max(updatedAt, createdAt + (durationMs ?? 0)) }) };
  });
  return sessions.map(session => {
    const { id, title, messages, pinnedAt = 0 } = session;
    const last = messages.at(-1);
    const createdAt = session.createdAt ?? messages[0]?.createdAt;
    const updatedAt = session.updatedAt ?? last?.createdAt ?? createdAt ?? 0;
    const state = conversationHistoryStatus(session);
    const status = state === 'waiting_for_input' ? 'waiting' : state === 'paused' || session.agentInterrupted || session.recoveryPaused
      ? 'interrupted' : state === 'running' && !sessionRunning(session) ? 'interrupted' : state;
    const active = status === 'running' || status === 'waiting' || status === 'background';
    const durationMs = messages.reduce((sum, message) => sum + (message.durationMs ?? 0), 0);
    return { id, title: title.slice(0, 512), createdAt, updatedAt, pinnedAt, status, im: session.origin === 'host',
      messageCount: messages.length, durationMs: durationMs || undefined,
      ...(active ? { activeSince: last?.createdAt ?? updatedAt } :
        last ? { endedAt: Math.max(updatedAt, (last.createdAt ?? 0) + (last.durationMs ?? 0)) } : {}) };
  });
}
