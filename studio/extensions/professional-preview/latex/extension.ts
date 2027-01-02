import * as vscode from 'vscode';
import { DocumentPreviewProvider } from '../../studio-workstation/src/document-preview';
import { LATEX_PREVIEW_VIEW, latexPreviewKind } from '../../studio-workstation/src/document-preview-types';
import { packageResources } from './packages';

export function activate(context: vscode.ExtensionContext): void {
  const provider = new DocumentPreviewProvider(context, { kind: latexPreviewKind, resources: packageResources(context) });
  context.subscriptions.push(provider,
    vscode.window.registerCustomEditorProvider(LATEX_PREVIEW_VIEW, provider, {
      webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: true,
    }),
    vscode.commands.registerCommand(`${LATEX_PREVIEW_VIEW}.refresh`, () => provider.refreshActive()),
    vscode.commands.registerCommand(`${LATEX_PREVIEW_VIEW}.open`, async (resource?: vscode.Uri) => {
      const uri = resource ?? vscode.window.activeTextEditor?.document.uri;
      if (uri && latexPreviewKind(uri.path)) await vscode.commands.executeCommand('vscode.openWith', uri, LATEX_PREVIEW_VIEW);
    }));
}
