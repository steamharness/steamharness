import type { CheckOutputPaths } from './output-file-links';

const batchSize = 32;
const debounceMs = 40;
const timeoutMs = 2500;
const cacheMs = 1000;

/** Batch streaming renders and share a pending check for each path within the frame. */
export function createOutputPathChecks(send: (message: { type: 'workflow-path-check'; version: 1; requestId: string; paths: string[] }) => void) {
  let supported: boolean | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: { id: string; finish(available?: readonly unknown[]): void } | undefined;
  const queued = new Map<string, (available?: boolean) => void>();
  const tracked = new Map<string, { result: Promise<boolean>; until: number }>();

  function schedule(): void {
    if (timer !== undefined || pending || !queued.size) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!supported) { clear(); return; }
      const batch: [string, (available?: boolean) => void][] = [];
      for (const entry of queued) {
        batch.push(entry);
        queued.delete(entry[0]);
        if (batch.length === batchSize) break;
      }
      const id = crypto.randomUUID();
      const deadline = setTimeout(() => pending?.finish(), timeoutMs);
      pending = { id, finish(available) {
        clearTimeout(deadline); pending = undefined;
        const found = available && new Set(available);
        for (const [path, settle] of batch) settle(found?.has(path));
        schedule();
      } };
      try { send({ type: 'workflow-path-check', version: 1, requestId: id, paths: batch.map(([path]) => path) }); }
      catch { pending?.finish(); }
    }, supported ? debounceMs : timeoutMs);
  }

  function clear(): void {
    for (const settle of queued.values()) settle();
    queued.clear(); tracked.clear();
    clearTimeout(timer); timer = undefined;
    pending?.finish();
  }

  const check: CheckOutputPaths = async paths => {
    if (supported === false) return new Set();
    const now = Date.now();
    for (const [path, entry] of tracked) if (entry.until <= now) tracked.delete(path);
    const checks = [...new Set(paths)].map(async path => {
      let entry = tracked.get(path);
      if (!entry) {
        entry = { result: new Promise<boolean>(resolve => queued.set(path, available => {
          if (available === undefined) tracked.delete(path);
          else entry!.until = Date.now() + cacheMs;
          resolve(available === true);
        })), until: Infinity };
        tracked.set(path, entry);
      }
      return await entry.result ? path : undefined;
    });
    schedule();
    return new Set((await Promise.all(checks)).filter(path => path !== undefined));
  };
  return {
    check,
    enable(version: unknown) {
      const next = version === 1;
      if (supported === next) return;
      supported = next;
      if (!next) { clear(); return; }
      clearTimeout(timer); timer = undefined; schedule();
    },
    receive(reply: { version?: unknown; requestId?: unknown; available?: unknown } | undefined) {
      if (pending && reply?.version === 1 && reply.requestId === pending.id) {
        pending.finish(Array.isArray(reply.available) && reply.available.length <= batchSize ? reply.available : undefined);
      }
    },
    dispose() { supported = false; clear(); },
  };
}
