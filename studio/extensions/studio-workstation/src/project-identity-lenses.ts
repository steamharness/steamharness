import * as vscode from 'vscode';
import { findNodeAtLocation, parseTree } from 'jsonc-parser/lib/esm/main.js';
import { PROJECT_UUID_PATTERN } from '@steamharness/project-manifest';
import { t } from './localization';
import { ProjectServerClient, type ProjectRegistration } from './steamharness-server-projects';
import type { AccountController } from './workflow-auth';
import type { Connection } from './workflow-auth-client';
import type { Launcher } from './workflow-cli-types';

const check = 'studio.internalCheckProjectId', request = 'studio.internalRequestProjectId', independent = 'studio.internalRequestOwnProjectId';
type Result = ProjectRegistration | { state: 'failed'; message: string };
export interface ProjectIdentityIndicators {
  record(root: string, id: string, connection: Connection, result: Result): void;
  requestForUpload(uri: vscode.Uri): Promise<string | undefined>;
}

/** Opening/editing a manifest is local. Only a check, upload or confirmed registration contacts the server. */
export function registerProjectIdentityIndicators(context: vscode.ExtensionContext, account: AccountController,
  register: NonNullable<Launcher['requestServerProjectId']>, eligible: (root: string) => boolean,
  projectsChanged: vscode.Event<void>, beforeChange: (root: string, signal: AbortSignal) => Promise<vscode.Disposable>,
  remember?: (root: string, id: string, name: string) => Promise<void>): ProjectIdentityIndicators {
  const changed = new vscode.EventEmitter<void>(), lifetime = new AbortController();
  const results = new Map<string, { id: string; result: Result }>(), busy = new Set<string>();
  let connection = account.getConnection(), epoch = new AbortController(), timer: ReturnType<typeof setTimeout> | undefined;
  const same = (a?: Connection, b?: Connection) => a?.serverUrl === b?.serverUrl && a?.accessToken === b?.accessToken;
  const refresh = () => { clearTimeout(timer); timer = setTimeout(() => changed.fire(), 75); };
  const rootOf = (uri: vscode.Uri) => {
    if (!vscode.workspace.isTrusted || uri.scheme !== 'file' || !uri.path.endsWith('/steamharness.json') || !vscode.workspace.getWorkspaceFolder(uri)) return;
    const root = vscode.Uri.joinPath(uri, '..');
    if (eligible(root.toString())) return root;
  };
  const lookup = (root: string, id: unknown) => { const entry = results.get(root); return entry && entry.id === id ? entry.result : undefined; };
  const record: ProjectIdentityIndicators['record'] = (root, id, target, result) => {
    if (!lifetime.signal.aborted && same(target, account.getConnection())) { results.set(root, { id, result }); refresh(); }
  };
  const run = async (action: typeof check | typeof request | typeof independent, address: string) => {
    const uri = vscode.Uri.parse(address, true), root = rootOf(uri);
    if (!root || busy.has(address)) return;
    const document = vscode.workspace.textDocuments.find(doc => doc.uri.toString() === address);
    if (!root || !document || busy.has(address)) return;
    if (document.isDirty) throw new Error(t('Save steamharness.json before checking or requesting a project ID.'));
    const source = document.getText(), manifest = JSON.parse(source), version = document.version;
    if (!Array.isArray(manifest?.entries) || !manifest.defaultEntry) return;
    const id = typeof manifest.id === 'string' && PROJECT_UUID_PATTERN.test(manifest.id) ? manifest.id.toLowerCase() : undefined;
    if (action !== check && (manifest.distribution || manifest.builtinRelease) || action === check && !id) return;
    busy.add(address); refresh();
    try {
      const target = await account.connectForAction(action === check ? t('Sign in to check the project ID for {0}.', manifest.name)
        : t('Sign in to request a project ID for {0}. You will review the new registration before it is created.', manifest.name), lifetime.signal);
      if (!target) return;
      const signal = AbortSignal.any([lifetime.signal, epoch.signal]);
      const assertCurrent = () => {
        signal.throwIfAborted();
        if (!same(target, account.getConnection())) throw new Error(t('Account changed. Try again.'));
        if (!rootOf(uri) || document.isClosed || document.isDirty || document.version !== version) throw new Error(t('The project manifest changed. Check the project ID again.'));
      };
      assertCurrent();
      const client = new ProjectServerClient(target);
      if (id && action !== independent) {
        let result: ProjectRegistration;
        try { result = await client.registration(id, signal); }
        catch (error) { assertCurrent(); record(root.toString(), id, target, { state: 'failed', message: String(error instanceof Error ? error.message : error) }); throw error; }
        assertCurrent(); record(root.toString(), id, target, result);
        if (action === check || result.state !== 'unregistered') return;
      }
      const groups = await client.groups(signal);
      assertCurrent();
      const personal = { label: t('Personal project'), id: undefined as string | undefined };
      const owner = groups.length ? await vscode.window.showQuickPick([personal, ...groups.map(group => ({ label: group.name, id: group.id }))], { title: t('Choose the owner of the new server project') }) : personal;
      if (!owner) return;
      assertCurrent();
      const confirm = action === independent ? t('Request my own project ID') : t('Request server ID');
      const detail = [target.serverUrl, t('Owner: {0}', owner.label), root.fsPath,
        ...(id ? [t('Current project ID: {0}', id)] : []), '',
        ...(action === independent ? [t('Only this local copy will use the new ID. The original server project and its versions will not change.')] : []),
        t('This creates a private project and writes its new ID to this source manifest. No files are uploaded. Open project sessions will close; existing conversations and settings stay under the old identity.')].join('\n');
      if (await vscode.window.showWarningMessage(t('Request a new server ID for {0}?', manifest.name), { modal: true, detail }, confirm) !== confirm) return;
      assertCurrent();
      const hold = await beforeChange(root.toString(), signal);
      try {
        assertCurrent();
        const newId = await register(root.fsPath, source, owner.id, target, signal, assertCurrent, action === independent ? 'independent' : 'register');
        // Report the actual registration, but let the next preflight verify permissions and version again.
        if (same(target, account.getConnection())) {
          results.delete(root.toString());
          void vscode.window.showInformationMessage(t('Server ID {0} was written to steamharness.json. No files were uploaded.', newId));
          await remember?.(root.toString(), newId, manifest.name);
          const result = await client.registration(newId, signal).catch(() => undefined);
          if (result) record(root.toString(), newId, target, result);
          return newId;
        }
      } finally { hold.dispose(); }
    } finally { busy.delete(address); refresh(); }
  };
  const command = (name: typeof check | typeof request | typeof independent) => vscode.commands.registerCommand(name, async (address: unknown) => {
    if (typeof address !== 'string') return;
    try { await run(name, address); } catch (error) {
      if (!lifetime.signal.aborted && !(error instanceof Error && error.name === 'AbortError')) void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    }
  });
  context.subscriptions.push(command(check), command(request), command(independent), projectsChanged(refresh), vscode.workspace.onDidSaveTextDocument(doc => { if (rootOf(doc.uri)) refresh(); }),
    account.onDidChange(state => {
      if (state.status === 'checking' || same(connection, account.getConnection())) return;
      connection = account.getConnection(); epoch.abort(); epoch = new AbortController(); results.clear(); refresh();
    }), vscode.languages.registerCodeLensProvider({ scheme: 'file', pattern: '**/steamharness.json' }, {
      onDidChangeCodeLenses: changed.event,
      provideCodeLenses(document) {
        const root = rootOf(document.uri); if (!root) return [];
        const source = document.getText(); let manifest;
        try { manifest = JSON.parse(source); } catch { return []; }
        if (!Array.isArray(manifest?.entries) || !manifest.defaultEntry) return [];
        const tree = parseTree(source), anchor = tree && (findNodeAtLocation(tree, ['id'])?.parent ?? tree);
        const at = document.positionAt(anchor?.offset ?? 0), range = new vscode.Range(at, at), address = document.uri.toString();
        const lens = (title: string, command = '', tooltip?: string) => new vscode.CodeLens(range, { title, command, tooltip, arguments: [address] });
        if (busy.has(address)) return [lens(t('Checking project ID...'))];
        if (document.isDirty) return [lens(t('Save to check the project ID'))];
        const valid = typeof manifest.id === 'string' && PROJECT_UUID_PATTERN.test(manifest.id), result = valid ? lookup(root.toString(), manifest.id.toLowerCase()) : undefined;
        const label = !valid ? (manifest.id === undefined || manifest.id === '' ? t('Project ID: not set') : t('Project ID: invalid UUID'))
          : result?.state === 'registered' ? (result.canUpload ? t('Project ID: registered') : t('Project ID: registered, no upload permission'))
          : result?.state === 'unregistered' ? t('Project ID: not registered on this server') : result?.state === 'failed' ? t('Project ID: check failed') : t('Project ID: server not checked');
        const lenses = [lens(label, '', result?.state === 'failed' ? result.message : account.getConnection()?.serverUrl)];
        if ((!valid || result?.state === 'unregistered') && !manifest.distribution && !manifest.builtinRelease) lenses.push(lens(t('Request server ID'), request));
        if (valid) lenses.push(lens(t('Check server registration'), check));
        if (valid && result?.state !== 'unregistered' && !manifest.distribution && !manifest.builtinRelease) lenses.push(lens(t('Request my own project ID'), independent));
        return lenses;
      },
    }), { dispose() { lifetime.abort(); clearTimeout(timer); changed.dispose(); } });
  return { record, requestForUpload: uri => run(request, uri.toString()) };
}
