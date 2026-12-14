import * as vscode from 'vscode';
import { t } from './localization';

export function bindProjectPathPicker(webview: vscode.Webview, defaultUri: vscode.Uri) {
  let disposed = false, pending: string | undefined;
  async function previews(target: string, paths: string[]) {
    let remaining = 50 * 1024 * 1024;
    for (const path of new Set(paths)) {
      if (disposed) return;
      try {
        const uri = vscode.Uri.parse(path, true);
        if (uri.scheme !== 'file' || uri.authority || uri.query || uri.fragment || !/\.(?:png|jpe?g|gif|webp|avif|bmp|mdx?|txt|csv|tsv|docx|xlsx|pptx)$/i.test(uri.fsPath)) continue;
        const info = await vscode.workspace.fs.stat(uri);
        if (info.type !== vscode.FileType.File || !info.size || info.size > Math.min(remaining, 10 * 1024 * 1024)) continue;
        const data = await vscode.workspace.fs.readFile(uri);
        if (disposed || data.byteLength !== info.size) continue;
        remaining -= data.byteLength;
        const length = /\.(?:mdx?|txt|csv|tsv)$/i.test(uri.fsPath) ? 8192 : data.length;
        const bytes = new Uint8Array(data.subarray(0, length)).buffer;
        await webview.postMessage({ type: 'workflow-host', draftFilePreview: { version: 1, target, path: uri.fsPath, bytes } });
      } catch { /* Preview is optional. Keep the selection usable on a failed read. */ }
    }
  }
  return {
    receive(message: Record<string, unknown> | undefined): boolean {
      if (!disposed && message?.type === 'workflow-native-drop-preview' && message.version === 1
        && typeof message.target === 'string' && message.target && message.target.length <= 512 && Array.isArray(message.paths)
        && message.paths.length <= 32 && message.paths.every(path => typeof path === 'string' && path.length <= 4096)) {
        void previews(message.target, message.paths); return true;
      }
      if (disposed || message?.type !== 'workflow-path-picker' || message.version !== 1
        || message.kind !== 'files' && message.kind !== 'folders'
        || typeof message.requestId !== 'string' || !message.requestId || message.requestId.length > 128
        || typeof message.target !== 'string' || !message.target || message.target.length > 512) return false;
      const { requestId, target } = message, folders = message.kind === 'folders';
      const reply = (paths: string[], error?: string) => {
        if (!disposed) return webview.postMessage({ type: 'workflow-host', pathSelection: { version: 1, requestId, target, paths, error } });
      };
      // Avoid stacking native dialogs when another request is still open.
      if (pending) { if (pending !== requestId) void reply([]); return true; }
      pending = requestId;
      void (async () => {
        let paths: string[] = [], error: string | undefined;
        try {
          const selected = await vscode.window.showOpenDialog({
            canSelectFiles: !folders, canSelectFolders: folders, canSelectMany: true,
            defaultUri, title: folders ? t('Choose folders') : t('Choose files'),
          });
          if (selected?.some(uri => uri.scheme !== 'file')) throw new Error(t('Only local files and folders can be referenced.'));
          paths = selected?.map(uri => uri.toString()) ?? [];
        } catch (failure) { error = failure instanceof Error ? failure.message : String(failure); }
        finally { pending = undefined; }
        await reply(paths, error);
        if (!folders && message.draftPreviews === true && paths.length && paths.length <= 32) await previews(target, paths);
      })().catch(() => undefined);
      return true;
    },
    dispose(): void { disposed = true; },
  };
}
