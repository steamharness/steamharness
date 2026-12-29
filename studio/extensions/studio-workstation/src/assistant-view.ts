import { t } from './localization';
import * as vscode from 'vscode';
import { webviewContextMenu } from './webview-context-menu';
import { createAssistantProject, DEVELOPER_ASSISTANT_PROJECT_ID } from './assistant-workspace';
import { openProjectUserSettings } from './workflow-user-settings';
import type { AssistantWorkspaceFolder, Project } from './workflow-types';
import type { Launcher } from './workflow-cli-types';

export type BotManagementPanel = 'artifacts' | 'memory';
export interface AssistantConversation { dispose(): Promise<void>; closed: Promise<void>; openConversation?(id: string, turnId?: string): void; openBotPanel?(panel: BotManagementPanel): void }

export class AssistantViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private conversation?: AssistantConversation;
  private binding = Promise.resolve();
  private opening?: { key: string; controller: AbortController };
  private closing = Promise.resolve();
  private boundKey = '';
  private needsRetry = false;
  private targetUri = '';
  private preferredUri?: string;
  private pendingReveal?: { uri: string; id: string; turnId?: string; current: () => boolean };
  private disposed = false;
  private bindTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly runtime: Launcher,
    private readonly output: vscode.OutputChannel,
    private readonly openConversation: (project: Project, view: vscode.WebviewView, signal: AbortSignal) => Promise<AssistantConversation>,
    private readonly register = true, subscriptions: vscode.Disposable[] = context.subscriptions,
    registerView = register,
    private readonly workbench?: { folder?: AssistantWorkspaceFolder },
  ) {
    subscriptions.push(this,
      ...(registerView ? [vscode.window.registerWebviewViewProvider('studio.developerAssistant', this, { webviewOptions: { retainContextWhenHidden: true } })] : []),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.bind()),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.bind()),
      vscode.window.onDidChangeActiveTextEditor(() => {
        if (!this.register) return;
        if (vscode.window.activeTextEditor && !this.pendingReveal) this.preferredUri = undefined;
        this.scheduleBind();
      }),
      ...(register ? [vscode.commands.registerCommand('studio.openAssistant', () => this.show()),
      vscode.commands.registerCommand('studio.newAssistantConversation', () => this.command('new')),
      vscode.commands.registerCommand('studio.searchAssistantConversations', () => this.command('history'))] : []),
    );
  }

  async resolveWebviewView(view: vscode.WebviewView): Promise<void> {
    if (this.view !== view) { this.cancelOpening(); this.boundKey = ''; }
    this.view = view;
    const listener = view.webview.onDidReceiveMessage((message) => {
      if (this.disposed || this.view !== view) { return; }
      if (message?.type === 'workflow-user-settings') {
        return openProjectUserSettings(message).catch(error => this.output.appendLine(`User settings: ${String(error)}`));
      }
      if (message?.type === 'assistant-retry') { return this.retry(view); }
      if (message?.type === 'assistant-open-folder') { void vscode.commands.executeCommand('studio.openFolder'); }
    });
    view.onDidDispose(() => {
      listener.dispose();
      if (this.view === view) {
        this.view = undefined;
        this.pendingReveal = undefined;
        this.preferredUri = undefined;
        this.boundKey = '';
        this.cancelOpening();
        clearTimeout(this.bindTimer);
        void this.closeConversation();
      }
    });
    await this.bind();
  }

  private async show(): Promise<void> {
    await vscode.commands.executeCommand('studio.developerAssistant.focus');
    await this.bind(true);
    this.view?.show(false);
  }

  async reveal(uri: string, id: string, turnId: string | undefined, current: () => boolean): Promise<void> {
    if (this.disposed || !current() || !vscode.workspace.isTrusted ||
        !vscode.workspace.workspaceFolders?.some(folder => folder.uri.toString() === uri)) {
      throw new Error(t('Unable to open the resource.'));
    }
    const pending = this.pendingReveal = { uri, id, turnId, current };
    this.preferredUri = uri;
    try {
      await this.show();
      if (this.pendingReveal === pending) this.deliverReveal();
    } catch (error) {
      if (this.pendingReveal === pending) this.pendingReveal = undefined;
      throw error;
    }
  }

  private deliverReveal(): void {
    const target = this.pendingReveal;
    if (!target || !this.conversation || this.targetUri !== target.uri) return;
    this.pendingReveal = undefined;
    if (!this.disposed && target.current() && vscode.workspace.isTrusted && !this.needsRetry) {
      this.conversation.openConversation?.(target.id, target.turnId);
    }
  }

  private async command(command: 'new' | 'history'): Promise<void> {
    await this.show();
    if (this.conversation) { await this.view?.webview.postMessage({ type: 'workflow-host', command }); }
  }

  private closeConversation(): Promise<void> {
    const conversation = this.conversation;
    this.conversation = undefined;
    if (conversation) { this.closing = this.closing.catch(() => undefined).then(() => conversation.dispose()); }
    return this.closing;
  }

  private retry(view: vscode.WebviewView): Promise<void> | undefined {
    if (!this.disposed && this.view === view && this.needsRetry && !this.opening) return this.bind(true);
  }

  private scope() {
    const folders: AssistantWorkspaceFolder[] = this.workbench
      ? this.workbench.folder ? [this.workbench.folder] : []
      : (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file')
        .map(folder => ({ uri: folder.uri.toString(), folderPath: folder.uri.fsPath, name: folder.name }));
    const active = this.workbench ? undefined : vscode.window.activeTextEditor?.document.uri;
    const activeFolder = active && vscode.workspace.getWorkspaceFolder(active);
    const previous = folders.find(folder => folder.uri === this.targetUri);
    const target = folders.find(folder => folder.uri === this.preferredUri) ?? (this.register ? undefined : previous) ?? folders.find(folder => folder.uri === activeFolder?.uri.toString()) ?? previous ?? folders[0];
    const available = this.runtime.available, trusted = vscode.workspace.isTrusted;
    return { key: JSON.stringify([available, trusted, target?.uri, folders]), target, folders, available, trusted };
  }

  private cancelOpening(): void {
    this.opening?.controller.abort();
    this.opening = undefined;
  }

  private bind(retryFailed = false): Promise<void> {
    clearTimeout(this.bindTimer); this.bindTimer = undefined;
    const view = this.view;
    if (this.disposed || !view) return Promise.resolve();
    const { key, target, folders, available, trusted } = this.scope();
    if (this.opening?.key === key) return this.binding;
    this.cancelOpening();
    const retry = retryFailed && this.boundKey === key && this.needsRetry;
    if (!retry && this.boundKey === key) return this.binding;

    const controller = new AbortController();
    const opening = this.opening = { key, controller };
    const current = () => !this.disposed && this.view === view && !controller.signal.aborted;
    this.boundKey = '';
    this.needsRetry = false;
    this.targetUri = target?.uri ?? '';
    view.description = target?.name;
    const hasScope = !!target || !!this.workbench;
    if (!available) {
      renderWelcome(this.context, view, t("Node extension host is unavailable"));
    } else if (!hasScope || !trusted) {
      renderWelcome(this.context, view,
        hasScope ? t("Trust the current workspace first.") : t("Open a folder to use steamharness assistant."), hasScope ? undefined : 'assistant-open-folder');
    } else {
      renderWelcome(this.context, view, retry ? t("Retrying steamharness assistant...") : t("Starting steamharness assistant..."),
        retry ? 'assistant-retry' : undefined, undefined, true);
    }

    this.binding = this.binding.catch(() => undefined).then(async () => {
      if (!current()) return;
      await this.closeConversation();
      if (!current()) return;
      if (!available || !hasScope || !trusted) {
        this.boundKey = key;
        return;
      }
      const result = await this.runtime.inspectAssistant(target, folders, controller.signal, this.workbench ? 'workbench' : undefined);
      if (!current()) return;
      const project = result.projects.find((project) => project.id === DEVELOPER_ASSISTANT_PROJECT_ID && project.projectType === 'bot' && project.assistant?.standalone);
      if (!project) { throw new Error(result.errors.join('\n') || t("The standalone steamharness assistant project did not load correctly. Update its @steamharness/cli.")); }
      // Workbench scopes are issued by the host after resolving and trusting the real directory.
      const scoped = target && !this.workbench ? createAssistantProject(project, target, folders) : project;
      const conversation = await this.openConversation(scoped, view, controller.signal);
      if (!current()) { await conversation.dispose(); return; }
      this.conversation = conversation;
      this.deliverReveal();
      this.boundKey = key;
      void conversation.closed.then(() => {
        if (this.disposed || this.view !== view || this.conversation !== conversation || this.boundKey !== key) return;
        this.conversation = undefined;
        this.needsRetry = true;
        renderWelcome(this.context, view, t('The steamharness assistant stopped.'), 'assistant-retry');
      });
    }).catch((error) => {
      if (!current()) return;
      this.output.appendLine(`steamharness assistant: ${String(error)}`);
      this.boundKey = key;
      this.needsRetry = true;
      this.pendingReveal = undefined;
      renderWelcome(this.context, view, retry ? t("steamharness assistant retry failed") : t("Failed to load steamharness assistant"), 'assistant-retry', error instanceof Error ? error.message : String(error));
    }).finally(() => {
      if (this.opening === opening) this.opening = undefined;
    });
    return this.binding;
  }

  private scheduleBind(): void {
    if (this.disposed || !this.view) return;
    const { key, target } = this.scope();
    // Changing editors (including to the setup log) does not invalidate a launch in the same workspace scope.
    if (this.opening?.key === key) return;
    if (this.pendingReveal?.uri !== target?.uri) this.pendingReveal = undefined;
    this.cancelOpening();
    clearTimeout(this.bindTimer); this.bindTimer = undefined;
    if (this.boundKey !== key) this.bindTimer = setTimeout(() => { void this.bind(); }, 150);
  }

  dispose(): void { this.disposed = true; this.cancelOpening(); clearTimeout(this.bindTimer); void this.closeConversation(); }
}

function renderWelcome(context: vscode.ExtensionContext, view: vscode.WebviewView, label: string, action?: string, detail?: string, busy = false): void {
  const webview = view.webview, extension = context.extensionUri;
  webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extension, 'dist')] };
  const nonce = globalThis.crypto.randomUUID().replace(/-/g, '');
  const escape = (text: string): string => text.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
  webview.html = `<!doctype html><html lang="${vscode.env.language}"><head>${webviewContextMenu(context, view)}<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
    <link rel="stylesheet" href="${escape(webview.asWebviewUri(vscode.Uri.joinPath(extension, 'dist/scrollbars.css')).toString())}">
    <style nonce="${nonce}">body{padding:20px 16px;color:var(--vscode-descriptionForeground);font:var(--vscode-font-size) var(--vscode-font-family)}p{white-space:pre-wrap;overflow-wrap:anywhere}button{color:var(--vscode-button-foreground);background:var(--vscode-button-background);border:0;padding:6px 10px;cursor:pointer}button:disabled{cursor:wait;opacity:.7}button[aria-busy="true"]::before{content:'';display:inline-block;width:10px;height:10px;margin-right:6px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;vertical-align:-2px;animation:spin 1s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}</style></head><body><div role="status" aria-live="polite" aria-busy="${busy}"><p id="assistant-status">${escape(label)}</p>${detail ? `<p>${escape(detail)}</p>` : ''}${action ? `<button id="assistant-action" data-action="${escape(action)}" data-busy-label="${escape(t("Retrying..."))}" data-busy-status="${escape(t("Retrying steamharness assistant..."))}" aria-busy="${busy}"${busy ? ' disabled' : ''}>${escape(action === 'assistant-open-folder' ? t("Open Folder") : busy ? t("Retrying...") : t("Retry"))}</button>` : ''}</div>
    <script nonce="${nonce}" src="${escape(webview.asWebviewUri(vscode.Uri.joinPath(extension, 'dist/welcome-ui.js')).toString())}"></script></body></html>`;
}
