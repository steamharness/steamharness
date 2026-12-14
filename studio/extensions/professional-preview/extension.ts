import * as vscode from 'vscode';
import { DocumentPreviewProvider } from '../studio-workstation/src/document-preview';

export function activate(context: vscode.ExtensionContext): void {
  const [editor] = context.extension.packageJSON.contributes.customEditors;
  const suffix: string = editor.selector[0].filenamePattern.slice(1);
  const provider = new DocumentPreviewProvider(context, {
    kind: path => path.toLowerCase().endsWith(suffix) ? suffix.slice(1) : undefined,
  });
  context.subscriptions.push(provider, vscode.window.registerCustomEditorProvider(editor.viewType, provider, {
    webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: true,
  }));
}
