import * as vscode from 'vscode';
import { activate as activateData } from '../extension';
import { looksLikeMatlab } from './source';

export function activate(context: vscode.ExtensionContext): void {
  activateData(context);
  const seen = new WeakSet<vscode.TextDocument>();
  const inspect = (document: vscode.TextDocument) => {
    if (document.languageId !== 'objective-c' || !/\.m$/i.test(document.uri.path) || seen.has(document)) return;
    seen.add(document);
    const associations = vscode.workspace.getConfiguration('files', document.uri).get<Record<string, string>>('associations', {});
    if (Object.keys(associations).some(pattern => vscode.languages.match({ pattern }, document))) return;
    if (looksLikeMatlab(document.getText(new vscode.Range(0, 0, 80, 0)).slice(0, 8192))) {
      void vscode.languages.setTextDocumentLanguage(document, 'matlab').then(undefined, () => {});
    }
  };
  context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(inspect));
  vscode.workspace.textDocuments.forEach(inspect);
}
