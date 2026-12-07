import * as vscode from 'vscode';
import { PROJECT_UUID_PATTERN, readProjectDeclarationWithReader } from '@steamharness/project-manifest';
import { rememberImportedProjects, type ImportedProject } from './projects';
import type { DownloadedServerProject } from './steamharness-server-projects';
import { readProjectHistory, updateProjectHistory } from './project-history';

export async function readProjectDocument(uri: vscode.Uri): Promise<unknown> {
  return JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(uri, 'steamharness.json'))));
}
export async function resourceProjectDirectories(context: Pick<vscode.ExtensionContext, 'globalState'>, readLocalId?: (directory: string) => Promise<string>): Promise<string[]> {
  // Store provenance describes a local copy; it grants no cross-project resource access.
  const resources = readProjectHistory(context).imported.filter(project => !project.storeRelease);
  const directories = await Promise.all(resources.map(async project => {
    try {
      const uri = vscode.Uri.parse(project.uri);
      if (uri.scheme !== 'file') return undefined;
      const manifest = await readProjectDeclarationWithReader(await readProjectDocument(uri), async root => JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(uri, root, 'steamharness.json')))));
      const id = PROJECT_UUID_PATTERN.test(manifest.projectId) ? manifest.projectId : await readLocalId?.(uri.fsPath);
      return id === project.id ? uri.fsPath : undefined;
    } catch { return undefined; }
  }));
  return [...new Set(directories.filter((value): value is string => !!value))];
}
export async function rememberDownloadedProjects(context: Pick<vscode.ExtensionContext, 'globalState'>, projects: DownloadedServerProject[], replacedRoot?: string): Promise<void> {
  const incoming = projects.map(project => ({ id: project.id, name: project.name, version: project.version, uri: vscode.Uri.file(project.directory).toString() }));
  await updateProjectHistory(context, history => ({ ...history,
    imported: rememberImportedProjects(history.imported.filter(project => project.uri !== replacedRoot), incoming) }));
}
export async function rememberSourceProject(context: Pick<vscode.ExtensionContext, 'globalState'>, source: ImportedProject): Promise<void> {
  await updateProjectHistory(context, history => ({ ...history, imported: rememberImportedProjects(history.imported, [source]) }));
}
