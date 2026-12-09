import { rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

function isWindowsFileInUse(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES');
}

async function retryFileOperation(
  operation: () => Promise<void>,
  { signal, acceptExisting }: { signal?: AbortSignal; acceptExisting?: () => Promise<boolean> } = {},
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      await operation();
      return;
    } catch (error) {
      if (await acceptExisting?.()) return;
      if (attempt === 6 || !isWindowsFileInUse(error)) throw error;
      // Windows processes and file scanners can briefly hold handles without delete sharing.
      await delay(50 * 2 ** attempt, undefined, { signal });
    }
  }
}

export function renameWithRetry(
  source: string,
  destination: string,
  options?: { signal?: AbortSignal; acceptExisting?: () => Promise<boolean> },
): Promise<void> {
  return retryFileOperation(() => rename(path.toNamespacedPath(source), path.toNamespacedPath(destination)), options);
}

export function removeWithRetry(file: string, options: { recursive?: boolean; force?: boolean }): Promise<void> {
  return retryFileOperation(() => rm(file, options));
}
