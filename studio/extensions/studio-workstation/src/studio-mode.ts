import * as vscode from 'vscode';
import { t } from './localization';
export interface StudioProjectIdentity { name: string; avatarUrl: string; builtinAssistant?: boolean }
export interface ReleaseStartupIssue { message: string; action?: string; installing?: boolean }

/** Publish inspected project availability and host-localized labels to the native workbench. */
export class StudioModeController {
  private available?: boolean;
  private projectUri?: string;
  private ready?: boolean;
  private releaseOnly = false;
  private projectIdentity?: string;

  constructor(context: vscode.ExtensionContext, private readonly output: vscode.OutputChannel, private readonly platform = false) {
    for (const [command, native] of [
      ['studio.toggleMode', 'studio.internalToggleMode'],
      ['studio.enterIdeMode', 'studio.internalEnterIdeMode'],
      ['studio.enterSteamMode', 'studio.internalEnterSteamMode'],
      ['studio.openSteamTools', 'studio.internalOpenSteamTools'],
    ] as const) {
      context.subscriptions.push(vscode.commands.registerCommand(command, async () => {
        if (this.releaseOnly && (command === 'studio.toggleMode' || command === 'studio.enterIdeMode')) return;
        try { await vscode.commands.executeCommand(native); }
        catch (error) {
          output.appendLine(`Studio mode: ${String(error)}`);
          void vscode.window.showErrorMessage(t('Studio: {0}', error instanceof Error ? error.message : String(error)));
        }
      }));
    }
  }

  update(available: boolean, projectUri?: string, ready = false, releaseOnly = false, project?: StudioProjectIdentity, releaseIssue?: ReleaseStartupIssue, kind: 'project' | 'folder' = 'project'): void {
    const identity = JSON.stringify([project, releaseIssue, kind]);
    if (available === this.available && projectUri === this.projectUri && ready === this.ready && releaseOnly === this.releaseOnly && identity === this.projectIdentity) { return; }
    this.available = available;
    this.projectUri = projectUri;
    this.ready = ready;
    this.releaseOnly = releaseOnly;
    this.projectIdentity = identity;
    void Promise.resolve(vscode.commands.executeCommand('studio.internalUpdateModeState', { available, kind, projectUri, ready, releaseOnly, project, releaseIssue, platform: this.platform, labels: {
      mode: t('Workspace Mode'), ide: 'IDE', steam: 'Steam',
      switchToIde: t('Switch to IDE Mode'), switchToSteam: t('Switch to Steam Mode'),
      loading: kind === 'folder' ? t('Loading folder...') : t('Loading project...'),
      unavailable: t('Open a trusted folder or SteamHarness project to use Steam Mode.'),
      folder: t('Folder'), file: t('File'), back: t('Back'), forward: t('Forward'), up: t('Up One Level'), refresh: t('Refresh'),
      filter: t('Filter this folder'), list: t('List View'), grid: t('Icon View'), showDotFiles: t('Show Dotfiles'), folderOptions: t('Folder Options'),
      name: t('Name'), modified: t('Date Modified'), type: t('Type'), size: t('Size'), sort: t('Sort By'),
      emptyFolder: t('This folder is empty.'), noMatches: t('No matching items.'), itemCount: t('{0} items'), oneItem: t('1 item'),
      open: t('Open'), openExternal: t('Open with Default Application'), copyPath: t('Copy Path'), reveal: t('Reveal in File Manager'),
      readError: t('Cannot read this folder.'), outsideFolder: t('This link does not resolve inside the workspace folder.'),
      tools: t('Open Tools'), toolsHint: t('Everything you need for your project, in one place.'),
      hideTools: t('Hide Tools'), showTools: t('Show Tools'),
      workspace: t('Tool Workspace'), addTool: t('Open Tool'), closeTab: t('Close {0}'),
      close: t('Close'), closeOthers: t('Close Others'), closeAll: t('Close All'), newToolInstance: t('New Tool Instance'),
      instances: t('Tool Instances'), newInstance: t('New {0}'), instanceActions: t('Instance Actions'),
      terminalProfiles: t('New Terminal With Profile'), terminalSplit: t('Split Terminal'), terminalRename: t('Rename Terminal'), selectProject: t('Select Project'),
      moveEditorsError: t('Unable to move tool workspace editors back to the IDE.'),
      editor: t('Editor'), editorHint: t('Browse and edit current project files'),
      git: t('Source Control'), gitHint: t('Review, stage and commit Git changes'),
      settings: t('Settings'), settingsHint: t('Manage Studio settings'),
      login: t('Sign In'), loginHint: t('Sign in to SteamHarness'),
      editorEmpty: t('Open a file from Explorer or Quick Open to start editing.'), openFile: t('Open File'),
      assistant: t('steamharness assistant'), assistantHint: t('Work with steamharness assistant'),
      versions: t('Versions'), versionsHint: t('Manage project versions and updates'),
      trace: t('Run Trace'), traceHint: t('Inspect execution history and logs'),
      terminal: t('Terminal'), terminalHint: t('Run commands in your project'),
      browser: t('Browser'), browserHint: t('Browse a website in a workspace tab'),
      project: t('Open Other Project'), projectHint: t('Run another project in a workspace tab'),
    } })).catch(error => { this.available = undefined; this.output.appendLine(`Studio mode: ${String(error)}`); });
  }
}
