import type * as VSCode from 'vscode';
import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
import type { IStudioRemoteProject } from '../../../upstream/vscode/src/vs/platform/window/common/studioRemoteProject';
import { t } from './localization';
import { requestRemotePreview, type RemoteProjectConnection } from './remote-project-api.mjs';
import { remoteProjectFrame, remoteWindowChrome } from './remote-project-frame';
import type { ReleaseStartupIssue } from './studio-mode';
import type { AccountController } from './workflow-auth';
import type { ProjectWindowChrome } from './workflow-webview';

export type RemoteWindowTarget = IStudioRemoteProject & { projectUri: string };
type RemoteAccount = Pick<AccountController, 'getConnection' | 'connect' | 'workspace' | 'onDidChange' | 'waitForWorkspaceAccount' | 'open'>;

/** One remote project owns the primary Steam editor for the lifetime of its native window. */
export class RemoteProjectWindow implements VSCode.Disposable {
  private readonly listeners: VSCode.Disposable[];
  private connection?: RemoteProjectConnection;
  private panel?: VSCode.WebviewPanel;
  private attempt?: AbortController;
  private loading?: Promise<boolean>;
  private closed = false;
  readonly appearance: { name: string; avatarUrl: string };
  ready = false;
  issue?: ReleaseStartupIssue;

  constructor(private readonly vscode: typeof VSCode, private readonly account: RemoteAccount,
    readonly target: RemoteWindowTarget, private readonly theme: () => 'light' | 'dark',
    private readonly chrome: () => ProjectWindowChrome, private readonly changed: () => void) {
    this.appearance = { name: target.name, avatarUrl: projectAvatarDataUrl(undefined, target.type) };
    this.listeners = [
      account.onDidChange(() => {
        if (this.connection && !this.currentAccount()) this.fail(t('Sign in with the account that opened this remote project, then retry.'));
      }),
      vscode.window.onDidChangeActiveColorTheme(() => this.syncChrome()),
    ];
  }

  private currentAccount(): boolean {
    const active = this.account.getConnection();
    return !!active && !!this.connection && active.serverUrl === this.connection.serverUrl && active.accessToken === this.connection.accessToken
      && this.account.workspace()?.owner === this.target.owner;
  }

  syncChrome(): void {
    const chrome = this.chrome();
    if (!this.panel?.visible || chrome.projectUri !== this.target.projectUri) return;
    void this.panel.webview.postMessage({ type: 'workflow-host', theme: this.theme(), windowChrome: remoteWindowChrome(chrome) });
  }

  prepare(): Promise<boolean> {
    if (this.closed || this.issue) return Promise.resolve(false);
    if (this.loading) return this.loading;
    if (this.panel && this.ready && this.currentAccount()) {
      this.panel.reveal(this.vscode.ViewColumn.One);
      return Promise.resolve(true);
    }
    const attempt = this.attempt = new AbortController();
    const pending = this.open(attempt.signal).catch(error => {
      if (!attempt.signal.aborted) {
        const status = (error as { status?: number })?.status;
        this.fail(status === 503 ? t('The remote project is offline. Start it on the host and retry.')
          : status === 401 || status === 403 ? t('Sign in with the account that opened this remote project, then retry.')
          : t('Could not open the remote project. Check your connection and retry.'));
      }
      return false;
    }).finally(() => {
      if (this.attempt === attempt) { this.attempt = undefined; this.loading = undefined; }
    });
    this.loading = pending;
    return pending;
  }

  private async open(signal: AbortSignal): Promise<boolean> {
    const { vscode, target } = this;
    await this.account.waitForWorkspaceAccount();
    signal.throwIfAborted();
    const connection = this.account.getConnection() ?? await this.account.connect();
    signal.throwIfAborted();
    this.connection = connection;
    if (!connection || !this.currentAccount()) {
      this.fail(t('Sign in with the account that opened this remote project, then retry.'));
      return false;
    }
    const address = await requestRemotePreview(connection, target.id, t('Invalid remote project session.'),
      AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
    signal.throwIfAborted();
    const initial = await vscode.commands.executeCommand<ProjectWindowChrome>('studio.internalGetWindowChrome');
    signal.throwIfAborted();
    if (!this.currentAccount() || !initial?.active || initial.projectUri !== target.projectUri) throw new Error('Remote window changed');
    const panel = this.panel = vscode.window.createWebviewPanel('studio.project', target.name, vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
    panel.onDidDispose(() => {
      if (this.panel !== panel) return;
      this.panel = undefined;
      this.fail(t('The remote project was closed.'));
    });
    panel.onDidChangeViewState(() => this.syncChrome());
    return new Promise<boolean>((resolve, reject) => {
      const cancel = () => { clearTimeout(timer); resolve(false); };
      const timer = setTimeout(() => reject(new Error('Remote frame timed out')), 60_000);
      signal.addEventListener('abort', cancel, { once: true });
      panel.webview.onDidReceiveMessage(message => {
        if (this.panel !== panel || !this.currentAccount()) return;
        if (message?.type === 'workflow-frame-ready' && !this.ready) {
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
          this.ready = true;
          this.syncChrome();
          this.changed();
          resolve(true);
        } else if (message?.type === 'workflow-window-menu' && message.version === 1 && panel.visible) {
          void vscode.commands.executeCommand('studio.internalProjectMenuWidth', target.projectUri, message.menuWidth);
        } else if (message?.type === 'workflow-account' && message.version === 1 && panel.active && this.ready) {
          this.account.open();
        }
      });
      const chrome = this.chrome();
      panel.webview.html = remoteProjectFrame(address, target.name, vscode.env.language, this.theme(),
        chrome.revision > initial.revision ? chrome : initial, globalThis.crypto.randomUUID().replace(/-/g, ''));
    });
  }

  private reset(): void {
    this.attempt?.abort();
    this.loading = undefined;
    this.attempt = undefined;
    this.connection = undefined;
    this.ready = false;
    const panel = this.panel;
    this.panel = undefined;
    panel?.dispose();
    if (!this.closed) void this.vscode.commands.executeCommand('studio.internalProjectMenuWidth', this.target.projectUri);
  }

  private fail(message: string): void {
    if (this.closed) return;
    this.reset();
    this.issue = { message, action: t('Retry') };
    this.changed();
  }

  retry(): void {
    if (!this.issue || this.closed) return;
    this.issue = undefined;
    this.changed();
  }

  dispose(): void {
    this.closed = true;
    for (const listener of this.listeners) listener.dispose();
    this.reset();
  }
}
