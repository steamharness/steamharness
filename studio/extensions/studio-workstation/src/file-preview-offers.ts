import * as vscode from 'vscode';
import { extname } from 'node:path/posix';
import catalog from '../../professional-preview/catalog.json';
import model from '../../model-preview/package.json';
import { t } from './localization';
import type { PreviewExtension, PreviewExtensionState } from './settings-types';

// A local allowlist keeps ordinary file opens offline. Only signed Store bindings
// can supply a release, and no document names or contents leave the editor.
const formats = new Set([
  ...Object.values(catalog).flatMap(entry => entry.formats.map(format => `.${format}`)),
  ...model.contributes.customEditors.flatMap(editor => editor.selector.map(s => s.filenamePattern.slice(1))),
]);
const installCommand = 'studio.internalInstallFilePreview';
type Offer = { format: string; extensionId: string; releaseId: string };

function installedView(id: string, format: string): string | undefined {
  const editors = vscode.extensions.getExtension(id)?.packageJSON.contributes?.customEditors;
  for (const editor of Array.isArray(editors) ? editors : []) {
    if (typeof editor?.viewType === 'string' && Array.isArray(editor.selector) && editor.selector.some(
      (s: { filenamePattern?: string }) => typeof s?.filenamePattern === 'string' && s.filenamePattern.toLowerCase().replace(/^\*\*\//, '') === `*${format}`,
    )) return editor.viewType;
  }
  return undefined;
}

// The workbench can finish installing before the extension host sees the editor.
async function waitForView(id: string, format: string): Promise<string | undefined> {
  const current = installedView(id, format);
  if (current) return current;
  return new Promise(resolve => {
    const finish = (view?: string) => { clearTimeout(timer); listener.dispose(); resolve(view); };
    const timer = setTimeout(() => finish(), 5000);
    const listener = vscode.extensions.onDidChange(() => {
      const view = installedView(id, format);
      if (view) finish(view);
    });
  });
}

export function registerFilePreviewOffers(context: vscode.ExtensionContext, sourceId: () => string,
  list: () => Promise<PreviewExtensionState>,
  install: (item: PreviewExtension & { format: string }, progress: (message: string) => void) => Promise<boolean>) {
  const changed = new vscode.EventEmitter<void>();
  const pending = new Map<string, string>();
  let cache: { source: string; until: number; result: Promise<PreviewExtensionState> } | undefined;
  const invalidate = () => { cache = undefined; changed.fire(); };
  async function lookup(format: string, refresh = false) {
    if (!formats.has(format)) return;
    const source = sourceId();
    if (!source) return;
    if (refresh || !cache || cache.source !== source || cache.until <= Date.now()) {
      cache = { source, until: Date.now() + 60_000, result: list() };
    }
    const current = cache;
    const result = await current.result;
    if (cache !== current || source !== sourceId()) return;
    if (result.error) current.until = Math.min(current.until, Date.now() + 5000);
    return result.items.find(item => !item.blocked && item.capability && item.releaseId && item.entryId &&
      (!item.version || item.installed !== item.version) && item.formats.includes(format) && !installedView(item.extensionId, format));
  }

  async function offer(format: string) {
    const item = await lookup(format).catch(() => undefined);
    if (!item?.releaseId) return;
    return { format, extensionId: item.extensionId, releaseId: item.releaseId, title: item.title,
      message: t('Install {0} to preview {1} files.', item.title, format),
      label: t('Install and Preview'), openLabel: t('Open Anyway'), runningLabel: t('Preparing the download...') };
  }

  async function installForFile(request: Offer, uri?: vscode.Uri): Promise<string | undefined> {
    if (!request || !formats.has(request.format) || typeof request.extensionId !== 'string' || typeof request.releaseId !== 'string') return;
    const { format, extensionId, releaseId } = request;
    const editor = uri ? vscode.window.activeTextEditor : undefined;
    if (uri && (!editor || editor.document.uri.toString() !== uri.toString() || extname(uri.path).toLowerCase() !== format)) return;
    let view = installedView(extensionId, format);
    if (!view) {
      const item = await lookup(format, true);
      if (!item || item.extensionId !== extensionId || item.releaseId !== releaseId) {
        void vscode.window.showWarningMessage(t('The preview is no longer available. Reopen the file to check again.'));
        return;
      }
      // Store reports download, compatibility and verification failures itself.
      if (!await install({ ...item, format }, message => {
        if (pending.get(extensionId) === message) return;
        pending.set(extensionId, message);
        changed.fire();
      }).catch(() => false)) return;
      view = await waitForView(extensionId, format);
      invalidate();
      if (!view) {
        void vscode.window.showInformationMessage(t('Preview installed. Reload Studio to open the preview.'));
        return;
      }
    }
    if (editor && vscode.window.activeTextEditor === editor) {
      if (editor.document.isDirty) {
        void vscode.window.showInformationMessage(t('Preview installed. Save your changes before reopening the file in preview.'));
      } else {
        await vscode.commands.executeCommand('reopenActiveEditorWith', view);
      }
    }
    return view;
  }

  const selectors = [...formats].map(format => ({ pattern: `**/*${format.replace(/[a-z]/g, c => `[${c}${c.toUpperCase()}]`)}` }));
  context.subscriptions.push(changed, vscode.extensions.onDidChange(invalidate),
    vscode.commands.registerCommand('studio.internalPreviewForFile', offer),
    vscode.commands.registerCommand(installCommand, async (request: Offer, uri?: vscode.Uri) => {
      if (!request || pending.has(request.extensionId)) return;
      pending.set(request.extensionId, t('Preparing the download...'));
      changed.fire();
      try { return await installForFile(request, uri); }
      catch {
        void vscode.window.showErrorMessage(t('Cannot change the extension. Refresh and try again.'));
        return undefined;
      } finally { pending.delete(request.extensionId); changed.fire(); }
    }),
    vscode.languages.registerCodeLensProvider(selectors, {
      onDidChangeCodeLenses: changed.event,
      async provideCodeLenses(document, token) {
        if (document.isUntitled || document.languageId === 'code-text-binary' || token.isCancellationRequested) return [];
        const hint = await offer(extname(document.uri.path).toLowerCase());
        if (!hint || token.isCancellationRequested || document.isClosed) return [];
        const progress = pending.get(hint.extensionId);
        if (progress) return [new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), { command: '', title: progress })];
        return [new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
          command: installCommand, title: t('Install {0} and preview', hint.title), tooltip: hint.message, arguments: [hint, document.uri],
        })];
      },
    }));
}
