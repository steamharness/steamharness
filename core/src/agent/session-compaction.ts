import type { JsonValue } from "@earendil-works/chord";
import type { EntryRecord, SubmissionRecord, TaskRecord } from "@earendil-works/pi-durable";
import { readCompactionSummary } from "./durable-context";
import { createAgentCompactionItem } from "./output-items";

type SessionTask = TaskRecord<JsonValue, JsonValue, JsonValue>;

export interface SessionCompaction {
  position: number;
  status: "running" | "success" | "aborted" | "failed";
  task?: SessionTask;
  entry?: EntryRecord;
}

function fields(value: JsonValue | undefined) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** A completed task may have found no safe cut, or its queued write may go stale.
 * Only a committed summary entry is proof that the context changed. */
export function sessionCompactions(entries: readonly EntryRecord[], tasks: readonly SessionTask[], submissions: readonly SubmissionRecord[]): SessionCompaction[] {
  const summaries = entries.filter(entry => entry.kind === "pi.compaction");
  const compactions = tasks.filter(task => task.kind === "pi.compaction");
  if (!summaries.length && !compactions.length) return [];
  const writes = new Map<number, number>();
  for (const write of submissions) {
    if (write.type === "write" && write.status === "done") writes.set(write.id, write.entry);
  }
  const placed = new Map<number, SessionTask>();
  const activities: SessionCompaction[] = [];
  for (const task of compactions) {
    const outcome = task.state.outcome;
    if (outcome?.status === "completed") {
      const result = fields(outcome.result);
      const entry = typeof result.entryId === "number" ? result.entryId
        : typeof result.submissionId === "number" ? writes.get(result.submissionId) : undefined;
      if (entry !== undefined) placed.set(entry, task);
    } else {
      activities.push({ position: task.id, task, status: !outcome ? "running" : outcome.status === "aborted" ? "aborted" : "failed" });
    }
  }
  for (const entry of summaries) {
    const task = placed.get(entry.id);
    activities.push({ position: task?.id ?? entry.id, entry, task, status: "success" });
  }
  return activities.sort((a, b) => a.position - b.position);
}

/** Task and entry IDs share the session's creation order. Use the resolved
 * turn starts: steering can join a reply or start a new one when idle. */
export function compactionsByTurn(entries: readonly EntryRecord[], activities: readonly SessionCompaction[], starts: ReadonlySet<number>) {
  const grouped = new Map<number, SessionCompaction[]>();
  let index = 0, owner: number | undefined;
  for (const activity of activities) {
    while (index < entries.length && entries[index]!.id < activity.position) {
      const entry = entries[index++]!;
      if (entry.kind === "pi.reset") owner = undefined;
      else if (starts.has(entry.id)) owner = entry.id;
    }
    // An idle /compact follows the last answer, without extending its billable range.
    if (owner === undefined) continue;
    const group = grouped.get(owner);
    if (group) group.push(activity);
    else grouped.set(owner, [activity]);
  }
  return grouped;
}

export function compactionItem({ position, entry, task, status }: SessionCompaction, scope: string) {
  const reason = fields(entry?.data).reason ?? fields(task?.input).reason;
  const outcome = task?.state.outcome;
  return createAgentCompactionItem({
    itemId: `agent-session-${scope}-${position}-compaction`,
    status, auto: reason !== "manual", summary: readCompactionSummary(entry),
    reason: reason === "threshold" || reason === "overflow" ? reason : undefined,
    startedAt: task?.startedAt, endedAt: task?.endedAt,
    error: status === "failed" ? outcome?.error?.message ?? outcome?.reason : undefined,
  });
}
