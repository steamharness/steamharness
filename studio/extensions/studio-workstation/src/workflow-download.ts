import * as vscode from 'vscode';
import { t } from './localization';

export function bindProjectDownload(defaultUri?: vscode.Uri) {
  let disposed = false, queue = Promise.resolve();
  const pending = new Set<string>();
  return {
    receive(message: Record<string, unknown> | undefined): boolean {
      if (disposed || message?.type !== 'workflow-download' || message.version !== 1
        || typeof message.requestId !== 'string' || !message.requestId || message.requestId.length > 128
        || typeof message.name !== 'string' || typeof message.content !== 'string') return false;
      const { requestId, content } = message;
      // A running assistant may still use a CLI that derives the suggested filename from a durable reply ID.
      const legacyRun = /^run-(session:\d+:[a-zA-Z0-9._:-]+)\.json$/u.exec(message.name);
      const name = legacyRun ? `run-${legacyRun[1].replaceAll(':', '-').slice(0, 200)}.json` : message.name;
      if (!name || name === '.' || name === '..' || /[<>:"/\\|?*\u0000-\u001f]/.test(name)) return false;
      if (pending.has(requestId)) return true;
      pending.add(requestId);
      // Keep each export while presenting only one native save dialog at a time.
      queue = queue.then(async () => {
        if (disposed) return;
        try {
          const target = await vscode.window.showSaveDialog({
            defaultUri: defaultUri ? vscode.Uri.joinPath(defaultUri, name) : undefined, title: t('Export file'), saveLabel: t('Export'),
          });
          if (!target || disposed) return;
          await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(content));
          if (!disposed) void vscode.window.showInformationMessage(t('Exported to {0}.', target.fsPath));
        } catch (error) {
          if (!disposed) void vscode.window.showErrorMessage(t('Unable to export: {0}', error instanceof Error ? error.message : String(error)));
        }
      }).finally(() => { pending.delete(requestId); });
      return true;
    },
    dispose(): void { disposed = true; pending.clear(); },
  };
}
