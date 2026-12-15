import * as vscode from 'vscode';
import { DocumentPreviewProvider } from '../studio-workstation/src/document-preview';

export function activate(context: vscode.ExtensionContext): void {
  const [editor] = context.extension.packageJSON.contributes.customEditors;
  const suffixes: string[] = editor.selector.map(({ filenamePattern }: { filenamePattern: string }) => filenamePattern.slice(1));
  const provider = new DocumentPreviewProvider(context, {
    kind: path => suffixes.find(suffix => path.toLowerCase().endsWith(suffix))?.slice(1),
  });
  context.subscriptions.push(provider, vscode.window.registerCustomEditorProvider(editor.viewType, provider, {
    webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: true,
  }));
}
