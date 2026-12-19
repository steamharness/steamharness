import * as vscode from 'vscode';
import { t } from './localization';
import type { BotChatPreview } from './bot-chat-view';
import { DOCUMENT_PREVIEW_LIMIT, LATEX_PREVIEW_LIMIT, LATEX_PREVIEW_VIEW, documentPreviewView } from './document-preview-types';

function resolvePathUri(path: unknown, baseUri?: vscode.Uri): vscode.Uri {
  if (typeof path !== 'string' || !path || path.length > 4096 || /[\0-\x1f\x7f]/.test(path)
    || !/^[a-z]:[\\/]/i.test(path) && /^[a-z][a-z\d+.-]*:/i.test(path)) {
    throw new Error(t('Only local file or folder paths can be opened.'));
  }
  const absolute = /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(path);
  if (absolute) return vscode.Uri.file(path);
  if (!baseUri) throw new Error(t('Only absolute local file or folder paths can be opened.'));
  return vscode.Uri.joinPath(baseUri, path.replaceAll('\\', '/'));
}

export function bindProjectPathOpen(webview: vscode.Webview, baseUri?: vscode.Uri, nativeFileManager = true, preview?: BotChatPreview) {
  let disposed = false;
  const pending = new Set<string>();
  let checking = false;
  async function pathAvailable(path: string): Promise<boolean> {
    try {
      // Opening a network share requires deliberate user action. Do not connect while rendering Markdown.
      if (/^[\\/]{2}/.test(path)) return false;
      const uri = resolvePathUri(path, baseUri);
      if (uri.scheme !== 'file' || uri.authority) return false;
      const { type } = await vscode.workspace.fs.stat(uri);
      return !!(type & (vscode.FileType.File | vscode.FileType.Directory));
    } catch { return false; }
  }
  return {
    receive(message: Record<string, unknown> | undefined): boolean {
      if (disposed || message?.version !== 1 || typeof message.requestId !== 'string' || !message.requestId || message.requestId.length > 128) return false;
      const { requestId } = message;
      if (message.type === 'workflow-path-check') {
        if (checking || !Array.isArray(message.paths) || message.paths.length > 32) return true;
        const paths = [...new Set(message.paths.filter((path): path is string => typeof path === 'string'))];
        checking = true;
        void Promise.all(paths.map(async path => await pathAvailable(path) ? path : undefined)).then(found => {
          if (!disposed) return webview.postMessage({ type: 'workflow-host', pathsChecked: { version: 1, requestId,
            available: found.filter(path => path !== undefined) } });
        }).catch(() => undefined).finally(() => { checking = false; });
        return true;
      }
      if (message.type !== 'workflow-path-open') return false;
      const { path, line, column, attachment } = message;
      if (pending.has(requestId)) return true;
      pending.add(requestId);
      void (async () => {
        let error: string | undefined, previewUnavailable = false;
        try {
          const uri = resolvePathUri(path, baseUri);
          if (line !== undefined && (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1)
            || column !== undefined && (line === undefined || typeof column !== 'number' || !Number.isSafeInteger(column) || column < 1)) {
            throw new Error(t('Invalid file line or column.'));
          }
          const stat = await vscode.workspace.fs.stat(uri);
          if (disposed) return;
          if (stat.type & vscode.FileType.Directory) {
            if (attachment === true && !nativeFileManager) previewUnavailable = true;
            else if (!await vscode.env.openExternal(uri)) throw new Error(t('Unable to open the folder in the file manager.'));
          } else if (stat.type & vscode.FileType.File) {
            const view = documentPreviewView(uri.path, vscode.extensions);
            const canPreviewAttachment = view && stat.size <= (view === LATEX_PREVIEW_VIEW ? LATEX_PREVIEW_LIMIT : DOCUMENT_PREVIEW_LIMIT);
            if (preview && (attachment !== true || typeof line === 'number' || canPreviewAttachment)) {
              await preview({ kind: 'file', uri, view: line ? undefined : view, line, column });
            } else if (typeof line === 'number') {
              const position = new vscode.Position(line - 1, (typeof column === 'number' ? column : 1) - 1);
              await vscode.window.showTextDocument(uri, { selection: new vscode.Range(position, position) });
            } else if (attachment === true) {
              let previewed = false;
              if (canPreviewAttachment) {
                try { await vscode.commands.executeCommand('vscode.openWith', uri, view); previewed = true; }
                catch { /* If the editor cannot open the attachment, reveal the original instead. */ }
              }
              if (!previewed && !disposed) {
                if (nativeFileManager) await vscode.commands.executeCommand('revealFileInOS', uri);
                else previewUnavailable = true;
              }
            } else if (view) await vscode.commands.executeCommand('vscode.openWith', uri, view);
            else await vscode.commands.executeCommand('vscode.open', uri);
          } else throw new Error(t('Only files and folders can be opened.'));
        } catch (failure) { error = t('Unable to open the file or folder: {0}', failure instanceof Error ? failure.message : String(failure)); }
        finally { pending.delete(requestId); }
        if (!disposed) await webview.postMessage({ type: 'workflow-host', pathOpened: { version: 1, requestId,
          ...(error ? { error } : previewUnavailable ? { previewUnavailable: true } : {}) } });
      })().catch(() => undefined);
      return true;
    },
    dispose(): void { disposed = true; pending.clear(); },
  };
}
