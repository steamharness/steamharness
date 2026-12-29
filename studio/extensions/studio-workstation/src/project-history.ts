import * as vscode from 'vscode';
import { IMPORTED_PROJECTS_KEY, RECENT_PROJECTS_KEY, readImportedProjects, readRecentProjects, rememberProjects, type ImportedProject, type RecentMetadata, type RecentProject } from './projects';
import { isWorkspaceOwner, type AccountWorkspace, type ProjectHistory } from './account-workspace-data';

type Context = Pick<vscode.ExtensionContext, 'globalState'>;
const pending = new WeakMap<vscode.Memento, Promise<boolean>>();
const shared = new WeakMap<vscode.Memento, () => AccountWorkspace | undefined>();

export function bindProjectHistory(context: Context, workspace: () => AccountWorkspace | undefined): void {
  shared.set(context.globalState, workspace);
}

const workspace = (context: Context) => shared.get(context.globalState)?.();

export function readProjectHistory(context: Context): ProjectHistory {
  const account = workspace(context);
  if (account) return account.readHistory();
  return { recent: readRecentProjects(context.globalState.get(RECENT_PROJECTS_KEY)),
    imported: readImportedProjects(context.globalState.get(IMPORTED_PROJECTS_KEY)) };
}

export function updateProjectHistory(context: Context, update: (history: ProjectHistory) => ProjectHistory): Promise<boolean> {
  const account = workspace(context);
  const operation = (pending.get(context.globalState) ?? Promise.resolve(false)).catch(() => false).then(async () => {
    if (workspace(context) !== account) return false;
    if (account) return account.updateHistory(update);
    const previous = readProjectHistory(context), next = update(previous);
    let changed = false;
    for (const [name, key] of [['recent', RECENT_PROJECTS_KEY], ['imported', IMPORTED_PROJECTS_KEY]] as const) {
      if (JSON.stringify(previous[name]) !== JSON.stringify(next[name])) {
        await context.globalState.update(key, next[name]); changed = true;
      }
    }
    return changed;
  });
  pending.set(context.globalState, operation);
  return operation;
}

export function isMissingProject(error: unknown): boolean {
  const code = (error as { code?: string } | undefined)?.code;
  return code === 'FileNotFound' || code === 'ENOENT';
}

export function recentFolder(uri: vscode.Uri): RecentProject {
  return { uri: uri.toString(), label: uri.fsPath.split(/[\\/]/).filter(Boolean).at(-1) ?? uri.fsPath, kind: 'folder', lastOpened: Date.now() };
}

/** Continue just the plain folder selected during interactive sign-in. Never copy guest metadata or grants. */
export async function continueSignInFolder(context: Context, guest: AccountWorkspace, raw: string,
  isBuiltin: ((directory: string) => boolean) | undefined, inspect: (uri: vscode.Uri) => Promise<RecentMetadata>): Promise<boolean> {
  const target = workspace(context);
  if (guest.owner !== 'local' || !target || !isWorkspaceOwner(target.owner) || typeof raw !== 'string' || !raw.startsWith('file:///') || raw.length > 16384) return false;
  const uri = vscode.Uri.parse(raw, true);
  if (uri.scheme !== 'file' || uri.authority || !uri.path.startsWith('/') || uri.query || uri.fragment || uri.toString() !== raw || isBuiltin?.(uri.fsPath)) return false;
  const plain = (row: RecentMetadata) => !row.projectType && !row.projectId && !row.distribution && !row.entries?.length;
  const eligible = (history: ProjectHistory, requireMember: boolean) => {
    const row = history.recent.find(item => item.uri === raw);
    return (row ? row.kind === 'folder' && !row.managed && !row.storeImported && plain(row) : !requireMember)
      && !history.imported.some(item => item.uri === raw);
  };
  if (!eligible(guest.readHistory(), true)) return false;
  try {
    if (!((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory) || workspace(context) !== target || !plain(await inspect(uri))) return false;
  } catch { return false; }
  if (workspace(context) !== target) return false;
  let accepted = false;
  await updateProjectHistory(context, history => {
    if (!eligible(guest.readHistory(), true) || !eligible(history, false)) return history;
    accepted = true;
    if (history.recent.some(row => row.uri === raw)) return history;
    return { ...history, recent: rememberProjects(history.recent, [recentFolder(uri)], 50) };
  });
  return accepted && workspace(context) === target;
}

export async function pruneMissingProjectHistory(context: Context): Promise<boolean> {
  const account = workspace(context);
  // A moved folder or an offline volume should remain available for Locate.
  if (account) return false;
  const previous = readProjectHistory(context);
  const openedUris = (): Set<string> => new Set([vscode.workspace.workspaceFile, ...(vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri)]
    .flatMap(uri => uri ? [uri.toString()] : []));
  const current = openedUris();
  for (const row of previous.recent) if (row.pinnedAt) current.add(row.uri);
  const candidates = new Map([...previous.recent, ...previous.imported].map(project => [project.uri, vscode.Uri.parse(project.uri)]));
  const missing = new Set((await Promise.all([...candidates].map(async ([uri, resource]) => {
    if (resource.scheme !== 'file' || current.has(uri)) { return; }
    try { await vscode.workspace.fs.stat(resource); }
    catch (error) { if (isMissingProject(error)) { return uri; } }
  }))).filter((uri): uri is string => !!uri));
  if (!missing.size || workspace(context) !== account) { return false; }
  // Re-read after filesystem checks so new imports and recently reopened records survive.
  return updateProjectHistory(context, history => {
    const protectedUris = openedUris();
    for (const name of ['recent', 'imported'] as const) {
      for (const project of history[name]) {
        if (!previous[name].some(record => JSON.stringify(record) === JSON.stringify(project))) { protectedUris.add(project.uri); }
      }
    }
    const retain = (project: RecentProject | ImportedProject): boolean => !missing.has(project.uri) || protectedUris.has(project.uri);
    return { recent: history.recent.filter(retain), imported: history.imported.filter(retain) };
  });
}
