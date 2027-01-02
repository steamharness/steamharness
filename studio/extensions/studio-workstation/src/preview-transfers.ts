import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { locale, t } from './localization';
import type { StorePackage } from './store-extension-package';

type Stage = 'downloading' | 'verifying' | 'installing' | 'complete' | 'cancelled' | 'failed';
type Control = { scope?: string; current(): boolean; cancel?(): void; retry?(): Promise<boolean> };
interface PreviewTask {
  id?: string;
  previousVersion?: string;
  scope?: string;
  current(): boolean;
  install(progress: PreviewDownload): Promise<void>;
  retry(id: string): Promise<boolean>;
  label?(message: string): void;
}

export class PreviewTransferError extends Error {}

export interface PreviewDownload {
  signal: AbortSignal;
  received(bytes: number): void;
  verifying(): void;
  installing(): void;
}

export class PreviewTransfers implements vscode.Disposable {
  private readonly controls = new Map<string, Control>();

  readonly control = async (id: string, scope: string, action: string) => {
    const row = this.controls.get(id);
    if (!row || !scope || scope !== row.scope || !row.current()) return;
    if (action === 'cancel') row.cancel?.();
    if (action === 'dismiss' && row.retry) this.controls.delete(id);
    if (action === 'retry' && row.retry) return row.retry().catch(() => false);
  };

  refresh() {
    for (const [id, row] of this.controls) {
      if (row.current()) continue;
      row.cancel?.();
      this.controls.delete(id);
    }
  }

  dispose() {
    for (const row of this.controls.values()) row.cancel?.();
    this.controls.clear();
  }

  async download(p: StorePackage, { id = randomUUID(), scope, previousVersion, current, install, retry, label }: PreviewTask): Promise<boolean> {
    const controller = new AbortController();
    const { signal } = controller;
    const row: Control = { scope, current, cancel: () => controller.abort() };
    this.controls.set(id, row);
    const title = locale() === 'zh-CN' && p.titleZh || p.title;
    let received = 0, last = -Infinity;
    let stage: Stage = 'downloading';
    let updates = Promise.resolve();
    const report = (next: Stage, message?: string, reason?: string) => {
      stage = next;
      if (message) label?.(message);
      // Send only presentation data. In particular the file being previewed stays in its editor.
      const progress = { id, scope, source: 'preview', kind: previousVersion ? 'update' : 'install', previousVersion, title, version: p.version, releaseId: p.releaseId,
        stage, received, total: p.size, controllable: !!(row.cancel || row.retry), message, reason };
      updates = updates.then(() => vscode.commands.executeCommand('studio.internalProjectTransfer', progress, false))
        .then(() => undefined, () => undefined);
    };
    const check = () => {
      if (!current()) controller.abort();
      signal.throwIfAborted();
    };
    try {
      report('downloading', t('Downloading preview {0}%', 0));
      check();
      await install({
        signal,
        received(bytes) {
          signal.throwIfAborted();
          received = bytes;
          const now = Date.now();
          if (now - last < 100 && bytes !== p.size) return;
          last = now;
          report('downloading', t('Downloading preview {0}%', Math.floor(100 * bytes / p.size)));
        },
        verifying() { check(); report('verifying', t('Verifying preview...')); },
        installing() {
          check();
          // The native VSIX installer has no cancellation boundary after this point.
          delete row.cancel;
          report('installing', previousVersion ? t('Updating preview to v{0}...', p.version) : t('Installing preview...'));
        },
      });
      this.controls.delete(id);
      report('complete');
      return true;
    } catch (error) {
      delete row.cancel;
      if (scope && current() && this.controls.get(id) === row) row.retry = () => retry(id);
      else this.controls.delete(id);
      if (signal.aborted) { report('cancelled'); return false; }
      // Never put a network error, local path or credentials in the transfer history.
      const reason = error instanceof PreviewTransferError ? error.message
        : stage === 'downloading' ? t('Preview download failed. Check your connection and try again.')
        : stage === 'verifying' ? t('Could not verify the preview package. Refresh and try again.')
        : t('Studio could not install the preview extension. Try again.');
      report('failed', undefined, reason);
      throw new PreviewTransferError(reason);
    } finally {
      await updates;
    }
  }
}
