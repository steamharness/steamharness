import { parseStoreShareLink } from '../../../../shared/service-urls/store-share';
import * as vscode from 'vscode';
import { openProjectFolder } from './project-window';
import { pickProjectDownload } from './project-download-picker';
import { PROJECT_UUID_PATTERN } from '@steamharness/project-manifest';
import type { ProjectIdentityIndicators } from './project-identity-lenses';
import { t } from './localization';
import { localizationHtml } from './localization-host';
import { webviewContextMenu } from './webview-context-menu';
import { projectVersion, type Project } from './workflow-types';
import type { Launcher } from './workflow-cli-types';
import type { AccountController } from './workflow-auth';
import { AuthError, normalizeProjectServerUrl, type Connection } from './workflow-auth-client';
import { ProjectServerClient, compareProjectVersions, parseServerProjectShareLink, type DownloadedServerProject, type ProjectTransferProgress, type UploadRevisions, type ProjectVersionStatus, type ServerProject, type ServerProjectVersion, type UpdatedServerProject, type VersionsState } from './steamharness-server-projects';
import { readUploadGuidance } from './project-upload-guidance';
import { ProjectUploadPanel } from './project-upload-panel';

interface ProjectUploadSession {
  project: Project;
  distribution: { directory: string; mode: 'source' | 'release'; entries?: string[] };
  version: string;
  connection: Connection;
}

class UploadManifestError extends Error {
  constructor(message: string, readonly needsRegistration = false) { super(message); }
}

export class VersionsView implements vscode.WebviewViewProvider, vscode.Disposable {
  private readonly changes = new vscode.EventEmitter<void>();
  private readonly operations = new vscode.EventEmitter<void>();
  readonly onDidChangeVersions = this.changes.event;
  private view?: vscode.WebviewView;
  private readonly listeners: vscode.Disposable[] = [];
  private localProjects: Project[] = [];
  private preferred?: Project;
  private preferredUri?: string;
  private operationBusy = false;
  private downloadProgress?: string;
  private readonly sharedDownloads = new Map<string, { scope: string; cancel?(): void; retry?(): Promise<void>; open?(): Promise<void> }>();
  private serverProject?: ServerProject;
  private serverProjects = new Map<string, ServerProject>();
  private checked = false;
  private published = '';
  private versions: ServerProjectVersion[] = [];
  private generation = 0;
  private disposed = false;
  private busy = false;
  private choosing = false;
  private loading = false;
  private error?: string;
  private reading?: AbortController;
  private readonly lifetime = new AbortController();
  private connectionKey: string;
  private uploadView?: { session: ProjectUploadSession; panel: ProjectUploadPanel };

  constructor(private readonly context: vscode.ExtensionContext, private readonly launcher: Launcher,
    private readonly account: AccountController, private readonly output: vscode.OutputChannel,
    private readonly prepareUpgrade: (project: Project, signal: AbortSignal) => Promise<vscode.Disposable>,
    private readonly rememberDownload: (projects: DownloadedServerProject[], replacedRoot?: string) => Promise<void>,
    register = true, subscriptions: vscode.Disposable[] = context.subscriptions, private readonly transferHost?: VersionsView,
    private readonly identities?: ProjectIdentityIndicators) {
    this.connectionKey = JSON.stringify(account.getConnection());
    const command = <Args extends unknown[]>(name: string, action: (...args: Args) => unknown): void => {
      if (!register) { return; }
      subscriptions.push(vscode.commands.registerCommand(name, async (...args: Args) => {
        try { return await action(...args); }
        catch (error) { this.report(error); }
      }));
    };
    command('studio.uploadProject', (target?: { uri?: string }) => this.upload(target));
    command('studio.upgradeProject', (target?: { uri?: string }) => this.upgrade(target));
    command('studio.refreshVersions', () => this.reload(true));
    command('studio.selectVersionsProject', () => this.selectProject());
    command('studio.downloadProject', () => this.chooseDownload());
    command('studio.importProjectFromLink', (link?: string) => this.importFromLink(link));
    command('studio.internalControlSourceDownload', async (id: string, scope: string, action: string) => {
      const row = this.sharedDownloads.get(id);
      if (!row || row.scope !== scope || scope !== account.getAccountScopeKey?.()) return;
      if (action === 'cancel') row.cancel?.();
      if (action === 'retry' && !this.busy && !this.choosing) await row.retry?.();
      if (action === 'open') await row.open?.();
      if (action === 'dismiss' && !row.cancel) this.sharedDownloads.delete(id);
    });
    command('studio.internalRevealProjectUpload', () => this.uploadView?.panel.reveal());
    subscriptions.push(this, ...(register ? [vscode.window.registerWebviewViewProvider('studio.versions', this, { webviewOptions: { retainContextWhenHidden: true } })] : []),
      ...(transferHost ? [transferHost.operations.event(() => this.publish())] : []),
      account.onDidChange(state => {
        if (state.status === 'checking') { return; }
        const key = JSON.stringify(account.getConnection());
        if (key === this.connectionKey) { return; }
        for (const row of this.sharedDownloads.values()) row.cancel?.();
        this.sharedDownloads.clear();
        this.connectionKey = key;
        void this.uploadView?.panel.refreshGuidance();
        if (this.downloadProgress) { this.downloadProgress = undefined; this.operations.fire(); }
        this.serverProject = undefined; this.serverProjects.clear(); this.checked = false; this.versions = []; this.error = undefined;
        this.reading?.abort(); ++this.generation; this.loading = false;
        this.publish();
      }));
  }

  update(projects: Project[], preferred?: Project): void {
    this.localProjects = [...new Map(projects.filter(project => !project.assistant && !project.builtin).map(project => [project.uri, project])).values()];
    const changedPreferred = preferred?.uri !== this.preferredUri;
    this.preferredUri = preferred?.uri;
    const local = this.localProjects.find(project => project.uri === (changedPreferred ? preferred?.uri : this.preferred?.uri)) ?? this.localProjects[0];
    const changed = local?.uri !== this.preferred?.uri || local?.id !== this.preferred?.id;
    this.preferred = local;
    if (changed) { this.reading?.abort(); ++this.generation; this.loading = false; this.serverProject = local && this.serverProjects.get(local.id); this.versions = []; }
    if (this.account.platform) void vscode.commands.executeCommand('setContext', 'studio.projectUploadAvailable', !!local && !!this.launcher.uploadProject && vscode.workspace.isTrusted);
    this.publish();
  }

  async selectProject(): Promise<void> {
    const picked = await vscode.window.showQuickPick(this.localProjects.map(project => ({
      label: project.aggregateName, description: projectVersion(project), detail: project.folderPath, project,
    })), { title: t('Select Project'), placeHolder: t('Project') });
    const selected = this.localProjects.find(project => project.uri === picked?.project.uri);
    if (!selected || selected === this.preferred || this.disposed) { return; }
    this.preferred = selected; this.serverProject = this.serverProjects.get(selected.id); this.versions = [];
    await this.reload(true);
  }

  async reload(connect = false): Promise<void> {
    if (!this.account.platform || this.disposed) return;
    if (connect && !await this.account.connectForAction(t('Sign in to see published project versions.'), this.lifetime.signal)) return;
    this.reading?.abort();
    const generation = ++this.generation, connection = this.account.getConnection(), project = this.preferred;
    if (this.disposed || !connection || !project || project.releasePreview) { this.loading = false; this.versions = []; this.serverProject = undefined; this.error = undefined; this.publish(); return; }
    const controller = this.reading = new AbortController();
    this.loading = true; this.error = undefined; this.publish();
    try {
      const client = new ProjectServerClient(connection);
      const projects = await client.projects(controller.signal);
      if (generation !== this.generation || this.disposed) { return; }
      const remote = projects.find(entry => entry.id === project?.id);
      this.serverProjects = new Map(projects.map(entry => [entry.id, entry]));
      this.checked = true; this.serverProject = remote;
      let versions = this.versions;
      if (remote && this.view?.visible) {
        const detail = await client.versions(remote.id, controller.signal);
        if (generation !== this.generation || this.disposed) { return; }
        remote.latest = detail.latest;
        versions = detail.versions;
      }
      else if (!remote) { versions = []; }
      if (generation !== this.generation || this.disposed) { return; }
      this.serverProject = remote;
      this.versions = versions;
    } catch (error) {
      if (generation !== this.generation || this.disposed || controller.signal.aborted) { return; }
      this.error = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`Project versions: ${this.error}`);
    } finally {
      if (generation === this.generation && !this.disposed) { this.loading = false; this.publish(); }
    }
  }

  getVersionStatus(project: Project): ProjectVersionStatus {
    if (project.distribution !== 'release' || project.releasePreview) return { status: 'source', localVersion: projectVersion(project), canDownload: false };
    const localVersion = projectVersion(project), remote = this.serverProjects.get(project.id);
    const comparison = compareProjectVersions(localVersion, remote?.latest ?? undefined);
    const status: ProjectVersionStatus['status'] = !this.account.getConnection() ? 'signed-out' : this.error ? 'unavailable'
      : !this.checked ? 'checking' : !remote?.latest ? 'unpublished' : comparison === -1 ? 'upgrade'
        : comparison === 0 ? 'current' : comparison === 1 ? 'ahead' : 'different';
    return { status, localVersion, serverVersion: remote?.latest ?? undefined, checking: this.loading, busy: this.busy || this.choosing,
      canDownload: !this.error && !!remote?.sourceDownload?.allowed && !!remote.sourceDownload.available && !!this.launcher.downloadProject };
  }

  private publish(): void {
    if (this.disposed) { return; }
    void vscode.commands.executeCommand('setContext', 'studio.projectReleaseInstalled', this.preferred?.distribution === 'release' && !this.preferred.releasePreview);
    const operationBusy = this.busy || this.choosing;
    if (operationBusy !== this.operationBusy) { this.operationBusy = operationBusy; this.operations.fire(); }
    const signature = JSON.stringify(this.localProjects.map(project => [project.uri, this.getVersionStatus(project)]));
    if (signature !== this.published) { this.published = signature; this.changes.fire(); }
    if (!this.view) { return; }
    const local = this.preferred;
    const remote = this.serverProject;
    const state: VersionsState = { type: 'versions-state', generation: this.generation, signedIn: !!this.account.getConnection(),
      loading: this.loading, busy: operationBusy || !!this.transferHost?.operationBusy, project: local && { id: local.id, name: local.name, uri: local.uri },
      localVersion: local && projectVersion(local), update: local && this.getVersionStatus(local), versions: this.versions,
      canDownload: !this.error && !!remote?.sourceDownload?.allowed && !!this.launcher.downloadProject,
      transfersAvailable: !!this.launcher.downloadProject, error: this.error, downloadProgress: this.downloadProgress ?? this.transferHost?.downloadProgress };
    this.view.description = local?.aggregateName;
    this.view.badge = state.update?.status === 'upgrade' ? { value: 1, tooltip: t('Update Available') } : undefined;
    void this.view.webview.postMessage(state);
  }

  private async upgrade(target?: { uri?: string }): Promise<void> {
    if (this.busy || this.choosing || this.disposed) { return; }
    const connection = await this.account.connect();
    if (!connection) { this.account.open(); return; }
    if (!this.launcher.downloadProject) { throw new Error(t('Project transfers are unavailable in this extension host.')); }
    const project = this.localProjects.find(entry => entry.uri === target?.uri) ?? (!target?.uri ? this.preferred : undefined);
    if (!project || project.distribution !== 'release' || project.releasePreview) { return; }
    this.choosing = true; this.publish();
    try {
      const key = JSON.stringify(connection);
      const assertAvailable = (): void => {
        this.lifetime.signal.throwIfAborted();
        if (JSON.stringify(this.account.getConnection()) !== key) { throw new Error(t('Account changed. Try again.')); }
        if (!this.localProjects.some(entry => entry.uri === project.uri && entry.id === project.id)) { throw new Error(t('The project is no longer open.')); }
      };
      const remote = await this.progress(t('Check Project Updates'), async signal => {
        const client = new ProjectServerClient(connection);
        const projects = await client.projects(signal);
        const entry = projects.find(entry => entry.id === project.id);
        if (!entry?.latest) { throw new Error(t('No published version is available for this project.')); }
        if (!entry.sourceDownload?.allowed) { throw new Error(t('Ask the project owner for source access. If you have a private share link, open it in your browser to request access.')); }
        const versions = await client.versions(project.id, signal);
        const latest = versions.versions.find(version => version.version === versions.latest);
        if (!latest) { throw new Error(t('The server returned an invalid response.')); }
        return { project: entry, latest };
      });
      assertAvailable();
      const localVersion = projectVersion(project), version = remote.latest.version;
      if (compareProjectVersions(localVersion, version) !== -1) {
        await this.reload();
        void vscode.window.showInformationMessage(t('No newer server version is available. Local: {0}. Server: {1}.', localVersion ?? t('Not declared'), version));
        return;
      }
      const inPlace = !!this.launcher.upgradeProject && project.uri.startsWith('file:') && vscode.workspace.isTrusted;
      const current = t('Upgrade Current Folder'), separate = t('Download to New Folder');
      const notes = remote.latest.releaseLog?.trim();
      const detail = [t('Local Version: {0}\nServer Version: {1}', localVersion!, version),
        notes ? t('Release Notes\n{0}', notes.length > 1500 ? `${notes.slice(0, 1500)}\u2026` : notes) : '',
        inPlace ? t('Current folder: {0}\nSource files and local edits will be replaced after saving. A source backup is kept beside this folder. Local data, environment files and Git metadata are preserved. Studio sessions that use this project will stop. Stop external processes before continuing.', project.folderPath)
          : t('This folder cannot be upgraded in place. Download a new copy to preserve its workspace.'),
        t('A new copy is downloaded to a separate versioned folder. The open project is preserved.')].filter(Boolean).join('\n\n');
      const choice = await vscode.window.showWarningMessage(t('Upgrade {0}: {1} \u2192 {2}', project.name, localVersion!, version),
        { modal: true, detail }, ...(inPlace ? [current, separate] : [separate]));
      if (!choice) { return; }
      assertAvailable();
      if (choice === separate) { await this.downloadAndOpen(remote.project, version); return; }
      this.busy = true; this.publish();
      let guard: vscode.Disposable | undefined;
      let result: UpdatedServerProject | undefined;
      try {
        result = await this.progress(t('Upgrade {0} to {1}', project.name, version), (signal, report) =>
          this.launcher.upgradeProject!(project, version, signal, report, async () => {
            assertAvailable(); signal.throwIfAborted();
            if (!vscode.workspace.isTrusted) { throw new Error(t('Trust the current workspace first.')); }
            guard = await this.prepareUpgrade(project, signal);
            assertAvailable(); signal.throwIfAborted();
          }, projects => this.rememberDownload(projects, project.uri)));
      } finally {
        guard?.dispose(); this.busy = false; this.publish();
        if (!this.disposed) {
          await vscode.commands.executeCommand('studio.refreshProjectView').then(undefined, error => this.output.appendLine(`Project refresh: ${String(error)}`));
          if (result || guard) { await vscode.commands.executeCommand('studio.refreshProjectView'); }
          await this.reload();
        }
      }
      if (!result) { return; }
      void this.offerOpenFolder(t('Upgraded {0} to {1}. Source backup: {2}. Reinstall dependencies if package requirements changed.', project.name, version, result.backupDirectory),
        t('Open Source Backup'), result.backupDirectory);
    } finally { this.choosing = false; this.publish(); }
  }

  private async upload(target?: { uri?: string }): Promise<void> {
    const existing = this.uploadView;
    const uri = target?.uri ?? this.preferred?.uri;
    if (existing?.panel.running || (existing?.panel.hasTab && existing.panel.acceptsUpload
      && uri === existing.session.project.uri && JSON.stringify(this.account.getConnection()) === JSON.stringify(existing.session.connection))) {
      existing.panel.reveal();
      return;
    }
    if (this.busy || this.choosing || !this.launcher.uploadProject) return;
    this.busy = true; this.publish();
    try { await this.prepareUpload(target); }
    finally { this.busy = false; this.publish(); }
  }

  private async prepareUpload(target?: { uri?: string }, offerRegistration = true): Promise<void> {
    if (!vscode.workspace.isTrusted) { throw new Error(t('Trust the current workspace first.')); }
    const project = this.localProjects.find(project => project.uri === target?.uri) ?? (!target?.uri ? this.preferred : undefined);
    if (!project) throw new Error(t('Open the SteamHarness project folder you want to upload, then choose Upload Project again.'));
    const previous = JSON.stringify(this.account.getConnection());
    await this.saveUploadDocuments(project);
    let connection: Connection | undefined, version: string, distribution: ProjectUploadSession['distribution'];
    let storeEntryId: string | undefined;
    try {
      const manifest = await this.readUploadManifest(project);
      version = manifest.version;
      if (JSON.stringify(this.account.getConnection()) !== previous) throw new Error(t('Account changed. Try again.'));
      connection = await this.account.connectForAction(t('Sign in to continue the upload check for {0}. No files will be uploaded until you confirm.', project.aggregateName || project.name), this.lifetime.signal);
      if (!connection) return;
      if (manifest.store?.origin === new URL(connection.serverUrl).origin && PROJECT_UUID_PATTERN.test(manifest.store.entryId)) {
        storeEntryId = manifest.store.entryId.toLowerCase();
      }
      const targetConnection = connection;
      distribution = await this.progress(t('Preparing upload...'), async (signal, report) => {
        await this.checkUpload(project, targetConnection, signal, version);
        const prepared = await this.launcher.prepareDistribution?.(project, false, signal, message => report({ message })) ?? { directory: project.folderPath, mode: 'source' as const };
        await this.readUploadManifest(project, version);
        this.assertUploadAvailable(project, targetConnection, signal);
        return prepared;
      });
    } catch (error) {
      if (error instanceof UploadManifestError) {
        const uri = vscode.Uri.joinPath(vscode.Uri.parse(project.uri), 'steamharness.json');
        await vscode.commands.executeCommand('vscode.open', uri);
        if (offerRegistration && error.needsRegistration && this.identities && project.distribution !== 'release' && !project.releasePreview) {
          const proceed = t('Request ID and continue checking');
          if (await vscode.window.showWarningMessage(error.message, { modal: true }, proceed) !== proceed) return;
          this.lifetime.signal.throwIfAborted();
          if (connection) this.assertUploadAvailable(project, connection, this.lifetime.signal);
          const id = await this.identities.requestForUpload(uri);
          if (!id) return;
          this.lifetime.signal.throwIfAborted();
          await vscode.commands.executeCommand('studio.refreshProjectView');
          if (!this.localProjects.some(item => item.uri === project.uri && item.id === id)) throw new Error(t('The project ID was saved. Reopen the project folder and choose Upload Project to continue.'));
          return this.prepareUpload({ uri: project.uri }, false);
        }
      }
      throw error;
    }
    const session = { project, version, connection, distribution };
    const panel = new ProjectUploadPanel({ projectId: project.id, storeEntryId, name: project.name, version, serverUrl: connection.serverUrl, directory: distribution.directory,
      distributionMode: distribution.mode === 'release' ? t('Release') : t('Source'),
      entries: (distribution.entries ?? (project.entries ?? []).map(entry => entry.entryId)).join(', '),
    }, (notes, signal, report) => this.submitUpload(session, notes, signal, report), async signal => {
      if (JSON.stringify(this.account.getConnection()) !== JSON.stringify(session.connection)) {
        return { message: t('Switch back to the account used for this upload to view its Store status.') };
      }
      const current = await this.readUploadManifest(project, version);
      if (!storeEntryId || current.store?.entryId.toLowerCase() !== storeEntryId || current.store.origin !== new URL(session.connection.serverUrl).origin) {
        return { message: t('Check the Store binding in the source project before submitting a version for review.') };
      }
      return readUploadGuidance(new ProjectServerClient(session.connection), storeEntryId, version, signal);
    });
    this.uploadView?.panel.dispose();
    this.uploadView = { session, panel };
    panel.reveal();
  }

  private async saveUploadDocuments(project: Project): Promise<void> {
    for (const document of vscode.workspace.textDocuments.filter(doc => doc.isDirty && doc.uri.toString().startsWith(`${project.uri}/`))) {
      if (!await document.save()) throw new Error(t('Save the project files before uploading.'));
    }
  }

  private assertUploadAvailable(project: Project, connection: Connection, signal: AbortSignal): void {
    signal.throwIfAborted();
    if (JSON.stringify(this.account.getConnection()) !== JSON.stringify(connection)) throw new Error(t('Account changed. Try again.'));
    if (!vscode.workspace.isTrusted) throw new Error(t('Trust the current workspace first.'));
    if (!this.localProjects.some(current => current.uri === project.uri && current.id === project.id)) throw new Error(t('The project is no longer open.'));
  }

  private async readUploadManifest(project: Project, expected?: string): Promise<{ version: string; store?: { origin: string; entryId: string } }> {
    let manifest;
    try { manifest = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(vscode.Uri.parse(project.uri), 'steamharness.json')))); }
    catch { throw new UploadManifestError(t('Declare a valid project UUID and version in steamharness.json first.')); }
    if (typeof manifest?.id !== 'string' || !PROJECT_UUID_PATTERN.test(manifest.id)) throw new UploadManifestError(t('A valid project ID is required to upload. Request a server ID in the source steamharness.json.'), true);
    if (manifest.id.toLowerCase() !== project.id.toLowerCase()) throw new UploadManifestError(t('The project manifest changed. Check the project ID again.'));
    if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(manifest.version)) throw new UploadManifestError(t('Set a version in x.y.z format in steamharness.json before uploading.'));
    if (expected !== undefined && manifest.version !== expected) throw new UploadManifestError(t('Project version changed. Try uploading again.'));
    const store = typeof manifest.store?.entryId === 'string' && typeof manifest.store.origin === 'string' ? manifest.store : undefined;
    return { version: manifest.version, store };
  }

  /** Always check the saved source and current account, never an inferred local ID or a cached project list. */
  private async checkUpload(project: Project, connection: Connection, signal: AbortSignal, expected: string): Promise<UploadRevisions | undefined> {
    this.assertUploadAvailable(project, connection, signal);
    const { version } = await this.readUploadManifest(project, expected);
    this.assertUploadAvailable(project, connection, signal);
    const client = new ProjectServerClient(connection), id = project.id.toLowerCase();
    let result;
    try { result = await client.uploadCheck(id, version, signal); }
    catch (error) {
      this.assertUploadAvailable(project, connection, signal);
      this.identities?.record(project.uri, id, connection, { state: 'failed', message: error instanceof Error ? error.message : String(error) });
      if (error instanceof AuthError && error.status === 403) throw new Error(t('The current account cannot access this project. Check which account is signed in or ask the project owner for access.'));
      throw error;
    }
    this.assertUploadAvailable(project, connection, signal);
    this.identities?.record(project.uri, id, connection, result);
    if (result.state === 'unregistered') throw new UploadManifestError(t('This project ID is not registered on this server. Open the source steamharness.json to request a server ID.'), true);
    if (!result.canUpload) throw new Error(t('Ask a system administrator for Upload projects permission and the project owner for a Developer or higher role. Then choose Upload Project again.'));
    if (result.versionExists) throw new UploadManifestError(t('Version {0} already exists. Change steamharness.json version before uploading.', version));
    await this.readUploadManifest(project, version);
    this.assertUploadAvailable(project, connection, signal);
    return result.publicationRevisions;
  }

  private async submitUpload(session: ProjectUploadSession, releaseLog: string, userSignal: AbortSignal,
    progress: (value: ProjectTransferProgress) => void): Promise<void> {
    if (this.busy || this.choosing || this.uploadView?.session !== session) throw new Error(t('Another project transfer is in progress.'));
    const controller = new AbortController();
    const signal = AbortSignal.any([userSignal, controller.signal, this.lifetime.signal]);
    const accountListener = this.account.onDidChange(state => {
      if (state.status !== 'checking' && JSON.stringify(this.account.getConnection()) !== JSON.stringify(session.connection)) {
        controller.abort(new Error(t('Account changed. Try again.')));
      }
    });
    this.busy = true; this.publish();
    try {
      await this.performUpload(session, releaseLog, signal, progress);
    } catch (error) {
      if (!userSignal.aborted) this.output.appendLine(`Project upload: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      accountListener.dispose();
      this.busy = false; this.publish();
    }
    // Updating the versions view is independent from the completed publication.
    void this.reload().catch(error => this.report(error));
  }

  private async performUpload(session: ProjectUploadSession, releaseLog: string, signal: AbortSignal,
    progress: (value: ProjectTransferProgress) => void): Promise<void> {
    const { project, connection, distribution, version } = session;
    this.assertUploadAvailable(project, connection, signal);
    await this.saveUploadDocuments(project);
    progress({ message: t('Checking upload permission and version') });
    const revisions = await this.checkUpload(project, connection, signal, version);
    const prepared = await this.launcher.prepareDistribution?.(project, false, signal, message => progress({ message })) ?? distribution;
    if (prepared.mode !== distribution.mode || prepared.directory !== distribution.directory) throw new Error(t('Distribution mode changed. Try uploading again.'));
    await this.readUploadManifest(project, version);
    this.assertUploadAvailable(project, connection, signal);
    await this.launcher.uploadProject!({ ...project, folderPath: prepared.directory, manifest: { ...project.manifest, version } }, releaseLog, signal, progress, revisions);
  }

  private async chooseDownload(): Promise<void> {
    if (this.busy || this.choosing || this.disposed) return;
    this.choosing = true; this.publish();
    try { await this.prepareDownload(); }
    finally { this.choosing = false; this.publish(); }
  }

  private async prepareDownload(): Promise<void> {
    if (!this.launcher.downloadProject) { throw new Error(t('Project transfers are unavailable in this extension host.')); }
    for (;;) {
      const credentials = await this.account.connectForAction(t('Sign in to choose a project and version to download. Your current folder will not change.'), this.lifetime.signal);
      if (!credentials) return;
      const connection = JSON.stringify(credentials), current = () => JSON.stringify(this.account.getConnection()) === connection;
      const controller = new AbortController(), listener = this.account.onDidChange(state => {
        if (state.status !== 'checking' && !current()) controller.abort(new Error(t('Account changed. Try again.')));
      });
      try {
        if (!current()) throw new Error(t('Account changed. Try again.'));
        const picked = await pickProjectDownload(new ProjectServerClient(credentials), this.launcher.projectCreationDirectory, AbortSignal.any([controller.signal, this.lifetime.signal]));
        if (!picked) return;
        if (!current()) throw new Error(t('Account changed. Try again.'));
        if (picked === 'sign-in') continue;
        await this.downloadAndOpen(picked.project, picked.version);
        return;
      } finally { listener.dispose(); }
    }
  }

  private async download(version: string): Promise<void> {
    const project = this.serverProject;
    if (this.busy || this.transferHost?.operationBusy || !project || !this.launcher.downloadProject || !this.versions.some(entry => entry.version === version)) { return; }
    if (!project.sourceDownload?.allowed) { throw new Error(t('Ask the project owner for source access. If you have a private share link, open it in your browser to request access.')); }
    await (this.transferHost ?? this).downloadAndOpen(project, version);
  }

  private async importFromLink(value?: string): Promise<void> {
    if (this.busy || this.choosing || this.disposed) { return; }
    this.choosing = true;
    try {
      const canOpenRemote = (await vscode.commands.getCommands(true)).includes('studio.internalOpenRemoteProjectLink');
      const isRemote = (content: string) => canOpenRemote && (/^(?:https:\/\/[^/?#]+|http:\/\/(?:localhost|127[.]0[.]0[.]1|\[::1\])(?::[0-9]+)?)\/remote-projects\/[a-f\d-]{36}$/u.test(content.trim()) || /^[\w-]{12}$/u.test(content.trim()));
      const link = value ?? await vscode.window.showInputBox({ title: t('Import from Link'), prompt: t('Paste the version link from Share in the Store or Console. After import, open the project from your Library.'),
        placeHolder: 'https://…/projects/…', ignoreFocusOut: true,
        validateInput: input => {
          if (!input.trim()) { return t('Enter a project share link.'); }
          if (isRemote(input) || parseStoreShareLink(input)) return undefined;
          try { parseServerProjectShareLink(input); return undefined; }
          catch (error) { return error instanceof Error ? error.message : t('Enter a valid project share link.'); }
        } });
      if (link === undefined || this.disposed) { return; }
      if (isRemote(link) && await vscode.commands.executeCommand('studio.internalOpenRemoteProjectLink', link)) return;
      const listing = parseStoreShareLink(link);
      if (listing) {
        await vscode.commands.executeCommand('studio.internalImportStoreVersion', listing.entryId, listing.version, listing.origin);
        return;
      }
      if (!this.launcher.downloadProject) throw new Error(t('Project transfers are unavailable in this extension host.'));
      const share = parseServerProjectShareLink(link);
      if (normalizeProjectServerUrl(this.account.getState().serverUrl) !== share.serverUrl) throw new Error(t('This link belongs to {0}. Sign in to that server before importing.', share.serverUrl));
      const connection = await this.account.connectForAction(t('Sign in to {0} to continue downloading this shared project.', share.serverUrl), this.lifetime.signal);
      if (!connection) return;
      if (normalizeProjectServerUrl(connection.serverUrl) !== share.serverUrl) {
        throw new Error(t('This link belongs to {0}. Sign in to that server before importing.', share.serverUrl));
      }
      const key = JSON.stringify(connection);
      this.busy = true; this.publish();
      let project;
      try {
        project = await this.progress(t('Import from Link'), signal => new ProjectServerClient(connection).sourceShare(share.id, share.version, signal));
      } catch (error) {
        if (!(error instanceof AuthError) || error.status !== 403) throw error;
        this.lifetime.signal.throwIfAborted();
        const open = t('Open share page');
        if (await vscode.window.showWarningMessage(t('This account needs access to the project source. Open the share page to request access, then import the same link after approval.'), open) === open) {
          await vscode.env.openExternal(vscode.Uri.parse(link.trim()));
        }
        return;
      }
      this.lifetime.signal.throwIfAborted();
      if (JSON.stringify(this.account.getConnection()) !== key) { throw new Error(t('Account changed. Try again.')); }
      if (project.id !== share.id || project.version !== share.version || typeof project.name !== 'string') { throw new Error(t('The server returned an invalid response.')); }
      await this.downloadAndOpen(project, share.version, globalThis.crypto.randomUUID());
    } finally { this.choosing = false; this.busy = false; this.publish(); }
  }

  private async downloadAndOpen(project: { id: string; name: string }, version: string, transferId?: string): Promise<void> {
    this.busy = true; this.publish();
    const connection = this.connectionKey, current = () => !this.disposed && this.connectionKey === connection;
    const status = (message?: string) => {
      if (this.downloadProgress === message) return;
      this.downloadProgress = message; this.operations.fire(); this.publish();
    };
    const scope = transferId && this.account.getAccountScopeKey?.();
    const owner = this.account.workspace?.()?.owner ?? null;
    const controller = new AbortController();
    const send = async (stage: NonNullable<ProjectTransferProgress['stage']> | 'complete' | 'failed' | 'cancelled', reason?: string) => {
      if (!scope || !transferId || !current()) return false;
      return vscode.commands.executeCommand<boolean>('studio.internalProjectTransfer', {
        id: transferId, scope, title: project.name, version, source: 'server', stage, received: 0, total: 0, controllable: true, reason,
      }, stage === 'downloading').then(Boolean, () => false);
    };
    const inLibrary = await send('downloading');
    if (!current()) { this.busy = false; this.publish(); return; }
    const retryDownload = () => this.downloadAndOpen(project, version, transferId);
    if (inLibrary && scope && transferId) this.sharedDownloads.set(transferId, { scope, cancel: () => controller.abort() });
    try {
      const title = t('Download {0} version {1}', project.name, version);
      const download = async (signal: AbortSignal, notify: (value: { message: string }) => void) => {
        const progress = (value: ProjectTransferProgress) => {
          if (!current() || signal.aborted) return;
          notify({ message: value.message }); status(`${title}: ${value.message}`);
          if (inLibrary && value.stage && value.stage !== 'downloading') void send(value.stage);
        };
        progress({ message: t('Preparing the download...') });
        const downloaded = await this.launcher.downloadProject!(project.id, version, signal, progress);
        if (!current()) return;
        const root = downloaded[0];
        if (!root || root.id !== project.id || root.version !== version || !root.directory) throw new Error(t('The server returned an invalid response.'));
        // The transfer has committed the copy. A history error must not turn it into a failed download.
        progress({ message: t('Adding the downloaded folder to the library') });
        try { await this.rememberDownload(downloaded); }
        catch (error) {
          this.output.appendLine(`Download history: ${String(error)}`);
          return { root, recorded: false, message: t('The files were saved to {0}, but the folder could not be added to the library. Open the folder directly or import it later.', root.directory) };
        }
        return { root, recorded: true, message: t('Downloaded {0} version {1} to {2}.', root.name, root.version, root.directory) };
      };
      const result = inLibrary ? await download(AbortSignal.any([controller.signal, this.lifetime.signal]), () => {}) : await this.progress(title, download);
      if (!result || !current()) return;
      const { root, message } = result, label = t('Open Project');
      if (inLibrary && scope && transferId) {
        const uri = vscode.Uri.file(root.directory);
        const openInWorkbench = (reveal: boolean) => vscode.commands.executeCommand<boolean>('studio.internalAddToWorkbench', owner, uri.toString(), reveal).then(Boolean, () => false);
        const ready = async () => {
          await openInWorkbench(false);
          if (!current()) return false;
          this.sharedDownloads.set(transferId, { scope, open: async () => {
            if (current() && !await openInWorkbench(true)) await openProjectFolder(uri, current);
          } });
          return send('complete');
        };
        if (result.recorded) await ready();
        else {
          this.sharedDownloads.set(transferId, { scope, retry: async () => {
            try { await this.rememberDownload([root]); if (current()) await ready(); }
            catch { await send('failed', message); }
          } });
          await send('failed', message);
        }
      } else void this.offerOpenFolder(message, label, root.directory, current);
    } catch (error) {
      if (inLibrary && scope && transferId && current()) {
        this.sharedDownloads.set(transferId, { scope, retry: retryDownload });
        await send(controller.signal.aborted ? 'cancelled' : 'failed', controller.signal.aborted ? undefined : error instanceof Error ? error.message : String(error));
        return;
      }
      if (error instanceof Error && error.name === 'AbortError') { if (current()) void vscode.window.showInformationMessage(t('Download cancelled.')); return; }
      if (this.disposed) return;
      if (!current()) throw new Error(t('Account changed. Try again.'));
      const message = t('Could not download {0} {1}: {2}', project.name, version, error instanceof Error ? error.message : String(error));
      this.output.appendLine(`Project download: ${message}`);
      const choose = t('Choose Another Version'), retry = t('Retry');
      void vscode.window.showErrorMessage(message, retry, choose).then(action => {
        if (!current() || this.busy || this.choosing) return;
        if (action === retry) void this.downloadAndOpen(project, version).catch(error => this.report(error));
        else if (action === choose) void this.chooseDownload().catch(error => this.report(error));
      });
    } finally { status(undefined); this.busy = false; this.publish(); }
  }

  private async offerOpenFolder(message: string, label: string, directory: string, current = () => !this.disposed): Promise<void> {
    try {
      const answer = await vscode.window.showInformationMessage(message, label);
      if (answer === label && current()) { await openProjectFolder(vscode.Uri.file(directory), current); }
    } catch (error) { this.report(error); }
  }

  private progress<T>(title: string, action: (signal: AbortSignal, report: (value: { message: string }) => void) => Promise<T>): Thenable<T> {
    const connection = JSON.stringify(this.account.getConnection());
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (progress, cancellation) => {
      if (JSON.stringify(this.account.getConnection()) !== connection) { throw new Error(t('Account changed. Try again.')); }
      const controller = new AbortController();
      const listener = cancellation.onCancellationRequested(() => controller.abort());
      const accountListener = this.account.onDidChange(state => {
        if (state.status !== 'checking' && JSON.stringify(this.account.getConnection()) !== connection) { controller.abort(); }
      });
      if (cancellation.isCancellationRequested) { controller.abort(); }
      try { return await action(AbortSignal.any([controller.signal, this.lifetime.signal]), value => progress.report(value)); }
      finally { listener.dispose(); accountListener.dispose(); }
    });
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    for (const listener of this.listeners.splice(0)) { listener.dispose(); }
    this.view = view;
    view.title = t('Versions');
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist')] };
    const nonce = globalThis.crypto.randomUUID().replace(/-/g, '');
    const asset = (name: string): string => view.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'dist', name)).toString();
    view.webview.html = `<!DOCTYPE html><html lang="${vscode.env.language}"><head>${webviewContextMenu(this.context, view)}<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; font-src ${view.webview.cspSource}; script-src 'nonce-${nonce}';">
      <link rel="stylesheet" href="${asset('codicons/codicon.css')}"><link rel="stylesheet" href="${asset('versions-ui.css')}"></head>
      <body><div id="versions-progress" class="transfer-status" role="status" aria-live="polite" aria-atomic="true" hidden><span class="codicon codicon-loading" aria-hidden="true"></span><span></span></div><main id="versions-app"></main>${localizationHtml(nonce)}<script nonce="${nonce}" src="${asset('versions-ui.js')}"></script></body></html>`;
    this.listeners.push(view.webview.onDidReceiveMessage(message => { void this.receive(message).catch(error => this.report(error)); }),
      view.onDidDispose(() => { if (this.view === view) { this.view = undefined; for (const listener of this.listeners.splice(0)) { listener.dispose(); } } }));
    this.publish();
  }

  private async receive(message: { type?: string; generation?: number; projectId?: string; version?: string }): Promise<void> {
    if (message.type === 'ready') { this.publish(); return; }
    if (message.type === 'sign-in') { await this.reload(true); return; }
    if (message.generation !== this.generation || this.busy || this.transferHost?.operationBusy) { return; }
    if (message.type === 'choose-download' && this.launcher.downloadProject) { await (this.transferHost ?? this).chooseDownload(); return; }
    if (message.type === 'refresh') { await this.reload(true); return; }
    if (message.projectId !== this.preferred?.id) { return; }
    if (message.type === 'upgrade') { await (this.transferHost ?? this).upgrade(this.preferred); return; }
    if (message.type === 'upload') {
      const local = this.preferred;
      if (local) { await (this.transferHost ?? this).upload(local); }
    }
    if (message.type === 'download' && message.version) { await this.download(message.version); }
  }

  private report(error: unknown): void {
    if (this.disposed || error instanceof Error && error.name === 'AbortError') { return; }
    const message = error instanceof Error ? error.message : String(error);
    this.output.appendLine(`Project transfer: ${message}`);
    void vscode.window.showErrorMessage(message);
  }

  dispose(): void {
    this.disposed = true; ++this.generation; this.reading?.abort(); this.lifetime.abort(); this.uploadView?.panel.dispose(); this.changes.dispose(); this.operations.dispose();
    for (const listener of this.listeners.splice(0)) { listener.dispose(); }
  }
}
