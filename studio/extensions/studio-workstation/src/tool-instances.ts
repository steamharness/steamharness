import * as vscode from 'vscode';
import { t } from './localization';
import { projectWindowKey, type Project } from './workflow-types';

const toolTitles = {
  assistant: 'steamharness assistant', versions: 'Versions', trace: 'Run Trace',
} as const;
export type InstanceTool = keyof typeof toolTitles;
export interface ToolInstanceOptions {
  viewColumn?: vscode.ViewColumn;
  projectUri?: string;
  workbench?: true;
  assistantEntry?: string;
  folderPath?: string;
  folderName?: string;
}
export interface ToolInstance {
  update(projects: Project[], preferred?: Project): void | Promise<void>;
  resolve(view: vscode.WebviewView): void | Promise<void>;
  selectProject?(): Promise<void>;
}

/** Panels reuse the same tool controllers as IDE views, with a lifetime and selection per instance. */
export class ToolInstances implements vscode.Disposable {
  private projects: Project[] = [];
  private preferred?: Project;
  private readonly ordinals = new Map<InstanceTool, number>();
  private readonly panels = new Map<vscode.WebviewPanel, { tool: ToolInstance; preferred?: string; dispose(): void }>();

  constructor(context: vscode.ExtensionContext, private readonly factory: (kind: InstanceTool, subscriptions: vscode.Disposable[], restored: boolean, options?: ToolInstanceOptions) => ToolInstance, private readonly platform = false) {
    context.subscriptions.push(this,
      vscode.commands.registerCommand('studio.createToolInstance', (kind: string, options?: ToolInstanceOptions) => this.open(kind, options)),
      vscode.commands.registerCommand('studio.selectToolInstanceProject', async (kind?: string) => {
        const active = [...this.panels].find(([panel]) => panel.active && (!kind || panel.viewType === `studio.tool.${kind}`))?.[1];
        if (active?.tool.selectProject) { await active.tool.selectProject(); }
        else if (kind === 'versions') { await vscode.commands.executeCommand('studio.selectVersionsProject'); }
      }),
      // A saved secondary information tab from an older version has no view provider now.
      vscode.window.registerWebviewPanelSerializer('studio.tool.info', { deserializeWebviewPanel: async panel => panel.dispose() }),
      ...Object.keys(toolTitles).filter(kind => kind !== 'versions' || platform).map(kind => vscode.window.registerWebviewPanelSerializer(`studio.tool.${kind}`, {
        deserializeWebviewPanel: (panel, state) => this.attach(kind as InstanceTool, panel,
          state && typeof state === 'object' && 'projectUri' in state && typeof state.projectUri === 'string' ? { projectUri: state.projectUri } : undefined, true),
      })),
    );
  }

  update(projects: Project[], preferred?: Project): void {
    this.projects = projects; this.preferred = preferred;
    for (const entry of this.panels.values()) {
      void entry.tool.update(projects, projects.find(project => project.uri === entry.preferred || projectWindowKey(project) === entry.preferred));
    }
  }

  async openTrace(projectUri: string): Promise<void> {
    for (const [panel, entry] of this.panels) {
      if (panel.viewType === 'studio.tool.trace' && entry.preferred === projectUri) {
        // The workbench routes an implicit reveal to the active tool area.
        panel.reveal(vscode.ViewColumn.Active);
        return;
      }
    }
    await this.open('trace', { projectUri });
  }

  async open(kind: string, options?: ToolInstanceOptions): Promise<void> {
    if (!Object.hasOwn(toolTitles, kind) || kind === 'versions' && !this.platform) { return; }
    const tool = kind as InstanceTool;
    const ordinal = (this.ordinals.get(tool) ?? 1) + 1;
    this.ordinals.set(tool, ordinal);
    const column = typeof options?.viewColumn === 'number' && options.viewColumn > 0 ? options.viewColumn : vscode.ViewColumn.Active;
    const panel = vscode.window.createWebviewPanel(`studio.tool.${kind}`, `${t(toolTitles[tool])} ${ordinal}`,
      column, { enableScripts: true, retainContextWhenHidden: true });
    await this.attach(tool, panel, options?.projectUri ? { projectUri: options.projectUri } : undefined, false, options);
  }

  private async attach(kind: InstanceTool, panel: vscode.WebviewPanel, state?: { projectUri?: string }, restored = false, options?: ToolInstanceOptions): Promise<void> {
    const ordinal = Number(/\s(\d+)$/.exec(panel.title)?.[1]) || 1;
    this.ordinals.set(kind, Math.max(this.ordinals.get(kind) ?? 1, ordinal));
    panel.title = `${t(toolTitles[kind])} ${ordinal}`;
    const subscriptions: vscode.Disposable[] = [];
    const controller = this.factory(kind, subscriptions, restored, options);
    const target = this.projects.find(project => project.uri === state?.projectUri || projectWindowKey(project) === state?.projectUri) ?? this.preferred;
    let disposed = false;
    const entry = { tool: controller, preferred: state?.projectUri ?? target?.uri, dispose: () => {
      if (disposed) { return; }
      disposed = true; this.panels.delete(panel);
      for (const subscription of subscriptions.splice(0).reverse()) { subscription.dispose(); }
    } };
    this.panels.set(panel, entry);
    subscriptions.push(panel.onDidDispose(entry.dispose));
    // Adapt the public view surface instead of teaching every tool a second rendering path.
    const view: vscode.WebviewView = {
      viewType: panel.viewType, webview: panel.webview,
      get title() { return panel.title; }, set title(_value: string | undefined) {},
      description: undefined, badge: undefined,
      get visible() { return panel.visible; }, onDidDispose: panel.onDidDispose,
      onDidChangeVisibility: listener => panel.onDidChangeViewState(() => listener()),
      show: preserveFocus => panel.reveal(kind === 'assistant' ? vscode.ViewColumn.Active : panel.viewColumn, preserveFocus),
    };
    try {
      await controller.update(this.projects, target);
      if (!disposed) { await controller.resolve(view); }
    } catch (error) { entry.dispose(); panel.dispose(); throw error; }
  }

  dispose(): void {
    for (const [panel, entry] of [...this.panels]) { entry.dispose(); panel.dispose(); }
  }
}
