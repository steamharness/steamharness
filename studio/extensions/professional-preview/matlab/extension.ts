import * as vscode from 'vscode';
import { activate as activateData } from '../extension';
import { looksLikeMatlab } from './source';
import { t } from '../../studio-workstation/src/localization';

const officialId = 'MathWorks.language-matlab';

async function runFile() {
  const editor = vscode.window.activeTextEditor;
  if (vscode.env.uiKind !== vscode.UIKind.Desktop || !vscode.workspace.isTrusted || !editor ||
      editor.document.languageId !== 'matlab' || !/\.m$/i.test(editor.document.uri.path) || editor.document.uri.scheme !== 'file') return;
  const extension = vscode.extensions.getExtension(officialId);
  if (!extension) {
    const search = t('Find MATLAB extension');
    if (await vscode.window.showInformationMessage(t('Running a script requires the MathWorks MATLAB extension and a local MATLAB installation.'), search) === search) {
      await vscode.commands.executeCommand('workbench.extensions.search', `@id:${officialId}`);
    }
    return;
  }
  try {
    await extension.activate();
    if (vscode.window.activeTextEditor !== editor || !vscode.workspace.isTrusted) return;
    await vscode.commands.executeCommand('matlab.runFile');
  } catch { void vscode.window.showErrorMessage(t('Cannot run the file. Check the MathWorks extension and MATLAB installation.')); }
}

export function activate(context: vscode.ExtensionContext): void {
  activateData(context);
  const updateRunAction = () => vscode.commands.executeCommand('setContext', 'steamharness.matlabPreview.official', !!vscode.extensions.getExtension(officialId));
  void updateRunAction();
  context.subscriptions.push(vscode.extensions.onDidChange(updateRunAction),
    vscode.commands.registerCommand('steamharness.matlabPreview.runFile', runFile));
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
