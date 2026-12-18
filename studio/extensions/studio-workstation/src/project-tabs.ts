import * as vscode from 'vscode';
import { t } from './localization';
import type { Launcher } from './workflow-cli-types';
import type { ProjectHistory } from './account-workspace-data';
import type { ProjectIcons } from './project-icons';
import { projectDisplayName, projectWindowKey, type Project } from './workflow-types';

interface TabChoice { label: string; description: string; uri: string; entryId: string; library?: { id?: string } }

/** Read declarations, never start the CLIs of every project just to populate a picker. */
export async function libraryProjectTabs(history: ProjectHistory, icons: Pick<ProjectIcons, 'inspect'>, isBuiltin?: (folder: string) => boolean): Promise<TabChoice[]> {
  const imported = new Map(history.imported.map(row => [row.uri, row]));
  const uris = [...new Set([...history.recent.filter(row => row.kind === 'folder').map(row => row.uri), ...imported.keys()])];
  const choices: TabChoice[] = [];
  for (let i = 0; i < uris.length; i += 12) {
    const batch = await Promise.all(uris.slice(i, i + 12).map(async raw => {
      try {
        const uri = vscode.Uri.parse(raw, true);
        if (uri.scheme !== 'file' || uri.authority || uri.query || uri.fragment || isBuiltin?.(uri.fsPath)) return [];
        const meta = await icons.inspect(uri);
        const record = imported.get(raw);
        if (!meta.projectName || !meta.entries || (record && meta.projectId && meta.projectId !== record.id)) return [];
        return meta.entries.map(entry => ({ label: meta.projectName === entry.name ? entry.name : `${meta.projectName} / ${entry.name}`,
          description: uri.fsPath, uri: uri.toString(), entryId: entry.entryId, library: { id: meta.projectId || record?.id } }));
      } catch { return []; } // An unavailable folder must not hide the remaining library.
    }));
    choices.push(...batch.flat());
  }
  return choices;
}

/** Select a project without replacing the window's workspace folders. */
export async function chooseProjectTab(projects: readonly Project[], target?: string, library: readonly TabChoice[] = []): Promise<{ uri: vscode.Uri; entryId?: string; library?: { id?: string } } | undefined> {
  if (target) { return { uri: target.includes('://') ? vscode.Uri.parse(target) : vscode.Uri.file(target) }; }
  const choices = new Map<string, TabChoice>();
  for (const item of library) choices.set(projectWindowKey(item), item);
  for (const project of projects) {
    if (project.assistant || project.builtin) continue;
    const key = projectWindowKey(project);
    if (!choices.has(key)) choices.set(key, { label: projectDisplayName(project), description: project.folderPath, uri: project.uri, entryId: project.entryId });
  }
  const selected = await vscode.window.showQuickPick<TabChoice>([
    ...choices.values(),
    { label: `$(folder-opened) ${t('Choose Project Folder...')}`, description: '', uri: '', entryId: '' },
  ], { title: t('Open Other Project'), placeHolder: t('Choose a project to open in a workspace tab'), matchOnDescription: true });
  if (!selected) { return; }
  if (selected.uri) { return { uri: vscode.Uri.parse(selected.uri), entryId: selected.entryId, library: selected.library }; }
  const uri = (await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
    title: t('Open Other Project'), openLabel: t('Open Project in Tab') }))?.[0];
  return uri ? {uri} : undefined;
}

/** Use the same CLI inspection as workspace projects, including external folders. */
export async function inspectProjectTab(uri: vscode.Uri, launcher: Pick<Launcher, 'inspect'>): Promise<Project> {
  if (uri.scheme !== 'file') { throw new Error(t('Select a SteamHarness project folder.')); }
  const inspected = await launcher.inspect([uri.fsPath]);
  const project = inspected.projects.find(project => project.folderPath === uri.fsPath && project.entryId === project.defaultEntry);
  if (!project) { throw new Error(t('Select a SteamHarness project folder.')); }
  return { ...project, uri: uri.toString() };
}
