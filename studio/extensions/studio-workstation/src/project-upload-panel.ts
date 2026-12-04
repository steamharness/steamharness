import * as vscode from 'vscode';
import { t } from './localization';
import { projectUploadHtml } from './project-upload-html';
import { isTransientProjectRead, ProjectPublishUnconfirmedError, type ProjectTransferProgress } from './steamharness-server-projects';

export interface ProjectUploadDetails {
  name: string;
  version: string;
  serverUrl: string;
  directory: string;
  distributionMode: string;
  entries: string;
}

type State = 'ready' | 'running' | 'cancelling' | 'cancelled' | 'completed' | 'failed' | 'unconfirmed';
type Upload = (notes: string, signal: AbortSignal, report: (progress: ProjectTransferProgress) => void) => Promise<void>;

export class ProjectUploadPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private status?: vscode.StatusBarItem;
  private controller?: AbortController;
  private state: State = 'ready';
  private message = '';
  private notes = '';
  private committing = false;
  private ready = false;
  private disposed = false;

  constructor(private readonly details: ProjectUploadDetails, private readonly upload: Upload) {}

  get running(): boolean { return this.state === 'running' || this.state === 'cancelling'; }
  get acceptsUpload(): boolean { return ['ready', 'failed', 'cancelled'].includes(this.state); }
  get hasTab(): boolean { return !!this.panel; }

  reveal(): void {
    if (this.disposed) return;
    if (this.panel) { this.panel.reveal(); return; }
    const panel = this.panel = vscode.window.createWebviewPanel('studio.projectUpload', t('Upload Project'), vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [],
    });
    this.ready = false;
    const messages = panel.webview.onDidReceiveMessage((input: { type?: string; notes?: string }) => {
      if (input?.type === 'ready') {
        this.ready = true;
        void panel.webview.postMessage({ type: 'upload-notes', value: this.notes });
        this.publish();
      } else if (input?.type === 'submit' && typeof input.notes === 'string') {
        return this.run(input.notes);
      } else if (input?.type === 'cancel' && this.state === 'running' && !this.committing) {
        this.state = 'cancelling';
        this.message = t('Cancelling...');
        this.controller?.abort();
        this.publish();
      }
      return undefined;
    });
    panel.onDidDispose(() => {
      messages.dispose();
      this.panel = undefined;
      this.ready = false;
    });
    panel.webview.html = projectUploadHtml(vscode.env.language, this.details);
  }

  private async run(notes: string): Promise<void> {
    if (this.disposed || !this.acceptsUpload) return;
    const controller = this.controller = new AbortController();
    this.notes = notes;
    this.state = 'running';
    this.message = t('Checking project before upload');
    this.committing = false;
    this.publish();
    try {
      await this.upload(notes, controller.signal, progress => {
        const committing = this.committing || progress.committing === true;
        if (this.state !== 'running' || (progress.message === this.message && committing === this.committing)) return;
        this.message = progress.message;
        this.committing = committing;
        this.publish();
      });
      this.state = 'completed';
      this.message = t('Uploaded {0} version {1}.', this.details.name, this.details.version);
    } catch (error) {
      if (controller.signal.aborted) {
        this.state = 'cancelled';
        this.message = t('Upload cancelled.');
      } else {
        this.state = error instanceof ProjectPublishUnconfirmedError ? 'unconfirmed' : 'failed';
        const reason = error instanceof Error ? error.message : String(error);
        this.message = isTransientProjectRead(error) ? `${this.message} — ${reason}` : reason;
      }
    } finally {
      this.controller = undefined;
      this.publish();
    }
  }

  private publish(): void {
    if (this.disposed) return;
    if (this.ready) void this.panel?.webview.postMessage({ type: 'upload-state', state: this.state, message: this.message,
      active: this.running, canSubmit: this.acceptsUpload, canCancel: this.state === 'running' && !this.committing });
    if (this.state === 'ready') return;
    if (!this.status) {
      this.status = vscode.window.createStatusBarItem('projectUploadProgress', vscode.StatusBarAlignment.Left, 110);
      this.status.name = t('Project Upload');
      this.status.command = 'studio.internalRevealProjectUpload';
    }
    const icon = this.running ? 'loading~spin' : this.state === 'completed' ? 'check' : this.state === 'cancelled' ? 'circle-slash' : 'warning';
    const label = this.running ? this.message : {
      ready: '', running: '', cancelling: '', completed: t('Project uploaded'), failed: t('Project upload failed'),
      cancelled: t('Upload cancelled.'), unconfirmed: t('Upload result unconfirmed'),
    }[this.state];
    this.status.text = `$(${icon}) ${label}`;
    this.status.tooltip = `${this.details.name} · ${this.details.version}\n${this.message}\n${t('Show Project Upload')}`;
    this.status.accessibilityInformation = { label: `${label}. ${t('Show Project Upload')}`, role: 'button' };
    this.status.show();
  }

  dispose(): void {
    this.disposed = true;
    this.controller?.abort();
    this.panel?.dispose();
    this.status?.dispose();
  }
}
