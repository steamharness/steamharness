import type * as VSCode from 'vscode';
import { t } from './localization';
import type { AccountController } from './workflow-auth';
import { remoteProjectIdPattern, requestRemoteProject } from './remote-project-api.mjs';
import type { RemoteProject, RemoteProjectClient, RemoteProjectConnection } from './remote-project-api.mjs';

const remoteLink = /^(?:https:\/\/[^/?#]+|http:\/\/(?:localhost|127[.]0[.]0[.]1|\[::1\])(?::[0-9]+)?)\/remote-projects\/[a-f\d-]{36}$/u;
const escapeAttribute = (value: string) => value.replace(/[&<"]/gu, character => ({ '&': '&amp;', '<': '&lt;', '"': '&quot;' }[character]!));

type LibraryAccount = Pick<AccountController, 'getConnection' | 'connect' | 'workspace' | 'onDidChange' | 'waitForWorkspaceAccount'>;

export function registerRemoteProjectLibrary(
  context: VSCode.ExtensionContext,
  vscode: typeof VSCode,
  account: LibraryAccount,
): RemoteProjectClient {
  const panels = new Map<string, { panel: VSCode.WebviewPanel; openingGroup?: VSCode.TabGroup }>();
  let desktopOpen = Promise.resolve();
  let connectingFromLaunchpad = false;
  const sameAccount = (connection: RemoteProjectConnection) => {
    const current = account.getConnection();
    return current?.serverUrl === connection.serverUrl && current.accessToken === connection.accessToken;
  };
  const closePanels = () => {
    for (const { panel } of panels.values()) panel.dispose();
    panels.clear();
  };
  let lastConnection = account.getConnection();
  const listener = account.onDidChange(() => {
    if (!lastConnection || !sameAccount(lastConnection)) closePanels();
    lastConnection = account.getConnection();
  });
  context.subscriptions.push(listener, { dispose: closePanels });
  const openProject = async (connection: RemoteProjectConnection, project: Pick<RemoteProject, 'id'>, fromLaunchpad: boolean) => {
    if (!sameAccount(connection)) return;
    if (!remoteProjectIdPattern.test(project.id)) throw new Error(t('Invalid remote project.'));
    const external = vscode.env.uiKind === 2;
    const existing = external ? undefined : panels.get(project.id);
    if (existing) {
      existing.panel.reveal(existing.panel.viewColumn ?? existing.openingGroup?.viewColumn);
      return;
    }
    const result = await requestRemoteProject<{ name: string; url: string }>(connection, `/${project.id}/open`, {});
    const url = new URL(result.url);
    const issuer = new URL(connection.serverUrl);
    const localPreview = issuer.protocol === 'http:' && url.protocol === 'http:'
      && url.hostname.endsWith('.localhost') && url.port === issuer.port;
    const projectHost = url.hostname.startsWith(`${project.id}-`) || url.hostname.startsWith(`${project.id}.`);
    if (!sameAccount(connection) || (url.protocol !== 'https:' && !localPreview) || !projectHost
      || url.username || url.password || url.pathname !== '/_connect') throw new Error(t('Invalid remote project session.'));
    if (external) {
      if (!await vscode.env.openExternal(vscode.Uri.parse(url.href))) {
        throw new Error(t('Could not open the remote project in the browser.'));
      }
      return;
    }
    let openingGroup: VSCode.TabGroup | undefined;
    const groups = vscode.window.tabGroups;
    if (fromLaunchpad) {
      const windowError = t('Could not locate the new window for the remote project.');
      if (!groups) throw new Error(windowError);
      const priorGroups = new Set(groups.all);
      await vscode.commands.executeCommand('workbench.action.newEmptyEditorWindow');
      // Group creation is reported to the extension host before the command completes.
      const addedGroups = groups.all.filter(group => !priorGroups.has(group));
      if (addedGroups.length !== 1) throw new Error(windowError);
      openingGroup = addedGroups[0];
      if (!sameAccount(connection)) {
        if (openingGroup.tabs.length === 0) await groups.close(openingGroup);
        return;
      }
    }
    let panel: VSCode.WebviewPanel;
    try {
      panel = vscode.window.createWebviewPanel('studio.remoteProject', result.name, openingGroup?.viewColumn ?? 1,
        { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
    } catch (error) {
      if (groups && openingGroup?.tabs.length === 0) await groups.close(openingGroup);
      throw error;
    }
    panels.set(project.id, { panel, openingGroup });
    panel.onDidDispose(() => panels.delete(project.id));
    panel.webview.html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; frame-src ${escapeAttribute(url.origin)}"><meta name="referrer" content="no-referrer"><style>html,body,iframe{border:0;margin:0;width:100%;height:100%;display:block}</style></head><body><iframe title="${escapeAttribute(result.name)}" src="${escapeAttribute(url.href)}" referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-forms allow-downloads"></iframe></body></html>`;
  };
  const open = (connection: RemoteProjectConnection, project: Pick<RemoteProject, 'id'>, fromLaunchpad = false) => {
    if (vscode.env.uiKind === 2) return openProject(connection, project, fromLaunchpad);
    // Keep the window and its panel together when more than one open request arrives.
    const pending = desktopOpen.then(() => openProject(connection, project, fromLaunchpad));
    desktopOpen = pending.catch(() => undefined);
    return pending;
  };
  const promptForLink = () => vscode.window.showInputBox({
    title: t('Add Remote Project'),
    prompt: t('Enter a project link or connection code'),
    ignoreFocusOut: true,
  });
  const resolve = (connection: RemoteProjectConnection, value: string) =>
    requestRemoteProject<Pick<RemoteProject, 'id' | 'name'> & { url: string; entries?: RemoteProject['entries'] }>(connection, '/resolve', { value });
  const add = async (connection: RemoteProjectConnection, supplied?: string) => {
    const value = supplied ?? await promptForLink();
    if (!value?.trim()) return;
    if (!sameAccount(connection)) return;
    await open(connection, await resolve(connection, value.trim()));
  };
  const library = () => {
    if (!account.getConnection()) return;
    const workspace = account.workspace();
    return workspace?.owner === 'local' ? undefined : workspace;
  };
  const importIntoLibrary = async (supplied?: string) => {
    if (connectingFromLaunchpad) return;
    connectingFromLaunchpad = true;
    try {
      const value = typeof supplied === 'string' ? supplied : await promptForLink();
      if (!value?.trim()) return;
      let connection = account.getConnection() ?? await account.connect();
      if (!connection) {
        await vscode.commands.executeCommand('studio.launchpadSignIn');
        connection = account.getConnection();
      }
      if (!connection) return;
      await account.waitForWorkspaceAccount();
      if (!sameAccount(connection)) return;
      const workspace = library();
      if (!workspace) throw new Error(t('The project library for this account is unavailable.'));
      const project = await resolve(connection, value.trim());
      if (!sameAccount(connection) || library()?.owner !== workspace.owner) return;
      workspace.updateRemoteProjects(items => [
        ...items.filter(item => item.id !== project.id),
        { id: project.id, name: project.name, link: project.url, entryTypes: project.entries?.map(entry => entry.type) ?? [] },
      ]);
      return workspace.owner;
    } catch (error) {
      await vscode.window.showWarningMessage(error instanceof Error ? error.message : String(error));
    } finally {
      connectingFromLaunchpad = false;
    }
  };
  const run = (operation: (connection: RemoteProjectConnection) => Promise<unknown>) => async () => {
    try {
      const connection = account.getConnection() ?? await account.connect();
      if (connection) await operation(connection);
    } catch (error) { await vscode.window.showWarningMessage(error instanceof Error ? error.message : String(error)); }
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('studio.internalImportRemoteLibraryProject', importIntoLibrary),
    vscode.commands.registerCommand('studio.internalListRemoteLibraryProjects', () => {
      const workspace = library();
      if (!workspace) return;
      return { owner: workspace.owner, projects: workspace.readRemoteProjects().map(({ name, link, entryTypes }) => ({
        name, uri: link, path: link, remote: true, kind: 'folder', entryTypes,
        projectType: entryTypes.length === 1 ? entryTypes[0] : undefined,
      })) };
    }),
    vscode.commands.registerCommand('studio.internalOpenRemoteLibraryProject', (link: string, owner: string) => run(async connection => {
      const workspace = library();
      if (!workspace || workspace.owner !== owner) return;
      const project = workspace.readRemoteProjects().find(item => item.link === link);
      if (project) await open(connection, project, true);
    })()),
    vscode.commands.registerCommand('studio.internalRemoveRemoteLibraryProject', (link: string, owner: string) => {
      const workspace = library();
      if (!workspace || workspace.owner !== owner) return;
      workspace.updateRemoteProjects(items => items.filter(item => item.link !== link));
    }),
    vscode.commands.registerCommand('studio.internalOpenRemoteProjectLink', async (input: unknown) => {
      if (typeof input !== 'string' || !remoteLink.test(input.trim()) && !/^[\w-]{12}$/u.test(input.trim())) return false;
      await run(connection => add(connection, input))();
      return true;
    }),
  );
  return { open, add };
}
