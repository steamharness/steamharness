import type * as VSCode from 'vscode';
import { t } from './localization';
import type { AccountController } from './workflow-auth';
import { remoteProjectIdPattern, requestRemotePreview, requestRemoteProject } from './remote-project-api.mjs';
import type { RemoteProject, RemoteProjectClient, RemoteProjectConnection } from './remote-project-api.mjs';

const remoteLink = /^(?:https:\/\/[^/?#]+|http:\/\/(?:localhost|127[.]0[.]0[.]1|\[::1\])(?::[0-9]+)?)\/remote-projects\/[a-f\d-]{36}$/u;
type LibraryAccount = Pick<AccountController, 'getConnection' | 'connect' | 'workspace' | 'waitForWorkspaceAccount'>;

export function registerRemoteProjectLibrary(
  context: VSCode.ExtensionContext,
  vscode: typeof VSCode,
  account: LibraryAccount,
): RemoteProjectClient {
  const opening = new Map<string, Promise<void>>();
  let connectingFromLaunchpad = false;
  const sameAccount = (connection: RemoteProjectConnection) => {
    const current = account.getConnection();
    return current?.serverUrl === connection.serverUrl && current.accessToken === connection.accessToken;
  };
  type OpenTarget = Pick<RemoteProject, 'id' | 'name'> & { entries?: RemoteProject['entries']; entryTypes?: readonly string[] };
  const openProject = async (connection: RemoteProjectConnection, project: OpenTarget) => {
    if (!sameAccount(connection)) return;
    if (!remoteProjectIdPattern.test(project.id)) throw new Error(t('Invalid remote project.'));
    if (vscode.env.uiKind === 2) {
      const url = await requestRemotePreview(connection, project.id, t('Invalid remote project session.'));
      if (sameAccount(connection) && !await vscode.env.openExternal(vscode.Uri.parse(url.href))) {
        throw new Error(t('Could not open the remote project in the browser.'));
      }
      return;
    }
    await account.waitForWorkspaceAccount();
    if (!sameAccount(connection)) return;
    const owner = library()?.owner;
    if (!owner) throw new Error(t('The project library for this account is unavailable.'));
    const key = owner + '/' + project.id;
    const existing = opening.get(key);
    if (existing) return existing;
    // Only carry the scoped identity. The new Steam window authenticates and obtains a fresh ticket.
    const types = project.entryTypes ?? project.entries?.map(entry => entry.type);
    const pending = (async () => {
      const opened = await vscode.commands.executeCommand<boolean>('studio.internalOpenRemoteProjectWindow', {
        owner, id: project.id, name: project.name, type: types?.length === 1 ? types[0] : undefined,
      });
      if (!opened && sameAccount(connection)) throw new Error(t('Could not locate the new window for the remote project.'));
    })();
    opening.set(key, pending);
    try { await pending; } finally { opening.delete(key); }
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
    await openProject(connection, await resolve(connection, value.trim()));
  };
  const library = () => {
    if (!account.getConnection()) return;
    const workspace = account.workspace();
    return workspace?.owner === 'local' ? undefined : workspace;
  };
  const listLibrary = async () => {
    const workspace = library(), connection = account.getConnection();
    if (!workspace || !connection) return;
    let projects = workspace.readRemoteProjects();
    // Older imports stored only the types. Resolve their real entry IDs without adding any other shared projects.
    if (projects.some(project => !project.entries?.length)) {
      const available = await requestRemoteProject<RemoteProject[]>(connection, '', undefined, AbortSignal.timeout(3500)).catch(() => undefined);
      if (!sameAccount(connection) || library()?.owner !== workspace.owner) return;
      if (Array.isArray(available)) {
        workspace.updateRemoteProjects(items => items.map(item => {
          const entries = available.find(project => project.id === item.id)?.entries;
          return entries?.length ? { ...item, entries, entryTypes: entries.map(entry => entry.type) } : item;
        }));
      }
      projects = workspace.readRemoteProjects();
    }
    return { owner: workspace.owner, projects: projects.map(({ id, name, link, entryTypes, entries }) => ({
      name, uri: link, path: link, remote: true, kind: 'folder', entryTypes, projectId: id,
      projectType: entryTypes.length === 1 ? entryTypes[0] : undefined,
      entries: entries?.map(({ entryId, type }, index) => ({ entryId, type, name: entries.length === 1 ? name : entryId, primary: index === 0 })),
    })) };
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
        { id: project.id, name: project.name, link: project.url, entries: project.entries, entryTypes: project.entries?.map(entry => entry.type) ?? [] },
      ]);
      return { owner: workspace.owner, uri: project.url };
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
    vscode.commands.registerCommand('studio.internalListRemoteLibraryProjects', listLibrary),
    vscode.commands.registerCommand('studio.internalOpenRemoteLibraryProject', (link: string, owner: string) => run(async connection => {
      const workspace = library();
      if (!workspace || workspace.owner !== owner) return;
      const project = workspace.readRemoteProjects().find(item => item.link === link);
      if (project) await openProject(connection, project);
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
  return { open: openProject, add };
}
