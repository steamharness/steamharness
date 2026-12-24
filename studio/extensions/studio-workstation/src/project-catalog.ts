import * as vscode from 'vscode';
import { PROJECT_UUID_PATTERN, readProjectDeclarationWithReader } from '@steamharness/project-manifest';
import { rememberImportedProjects, type ImportedProject } from './projects';
import type { DownloadedServerProject } from './steamharness-server-projects';
import { readProjectHistory, updateProjectHistory } from './project-history';

export async function readProjectDocument(uri: vscode.Uri): Promise<unknown> {
  return JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(uri, 'steamharness.json'))));
}
export async function resourceProjectDirectories(
  context: Pick<vscode.ExtensionContext, 'globalState'>,
  readLocalId?: (directory: string) => Promise<string>,
  includeNativeHistory = false,
): Promise<string[]> {
  // Store provenance describes a local copy; it grants no cross-project resource access.
  const history = readProjectHistory(context);
  const imported = history.imported.filter(project => !project.storeRelease);
  const nativeHistory = includeNativeHistory
    ? await Promise.resolve(vscode.commands?.executeCommand?.<string[]>('studio.internalSidebarHistory')).catch(() => [])
    : [];
  const recent = [
    ...history.recent.filter(project => project.kind === 'folder').map(project => project.uri),
    ...(Array.isArray(nativeHistory) ? nativeHistory : []),
  ];
  const importedDirectories = await Promise.all(imported.map(async project => {
    try {
      const uri = vscode.Uri.parse(project.uri);
      if (uri.scheme !== 'file') return undefined;
      const manifest = await readProjectDeclarationWithReader(await readProjectDocument(uri), async root => JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(uri, root, 'steamharness.json')))));
      const id = PROJECT_UUID_PATTERN.test(manifest.projectId) ? manifest.projectId : await readLocalId?.(uri.fsPath);
      return id === project.id ? uri.fsPath : undefined;
    } catch { return undefined; }
  }));
  const recentDirectories = await Promise.all([...new Set(recent)].map(async raw => {
    try {
      const uri = vscode.Uri.parse(raw);
      if (uri.scheme !== 'file' || uri.query || uri.fragment) return undefined;
      return (await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory ? uri.fsPath : undefined;
    } catch { return undefined; }
  }));
  return [...new Set([...importedDirectories, ...recentDirectories].filter((value): value is string => !!value))];
}
export async function rememberDownloadedProjects(context: Pick<vscode.ExtensionContext, 'globalState'>, projects: DownloadedServerProject[], replacedRoot?: string): Promise<void> {
  const incoming = projects.map(project => ({ id: project.id, name: project.name, version: project.version, uri: vscode.Uri.file(project.directory).toString() }));
  await updateProjectHistory(context, history => ({ ...history,
    imported: rememberImportedProjects(history.imported.filter(project => project.uri !== replacedRoot), incoming) }));
}
export async function rememberSourceProject(context: Pick<vscode.ExtensionContext, 'globalState'>, source: ImportedProject): Promise<void> {
  await updateProjectHistory(context, history => ({ ...history, imported: rememberImportedProjects(history.imported, [source]) }));
}
