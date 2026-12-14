import * as vscode from 'vscode';
import { DocumentPreviewProvider } from '../studio-workstation/src/document-preview';
import { modelKind } from './format';

export function activate(context: vscode.ExtensionContext): void {
  const provider = new DocumentPreviewProvider(context, { kind: modelKind });
  context.subscriptions.push(provider, vscode.window.registerCustomEditorProvider('steamharness.modelPreview', provider, {
    webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: true,
  }));
}
