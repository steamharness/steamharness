import * as vscode from 'vscode';
import { t } from './localization';
import type { SettingItem, SettingsProvider, SettingsState, SettingsTarget, SettingsViewState, StudioRuntimeVersions } from './settings-types';

declare const __STEAMHARNESS_STUDIO_RUNTIME_VERSIONS__: StudioRuntimeVersions;
const buildRuntimeVersions = typeof __STEAMHARNESS_STUDIO_RUNTIME_VERSIONS__ === 'undefined' ? {} : __STEAMHARNESS_STUDIO_RUNTIME_VERSIONS__;

export async function readStudioRuntimeVersions(directory: string | undefined = Reflect.get(globalThis, 'process')?.env?.STEAMHARNESS_PROJECT_PACKAGE_DIR): Promise<StudioRuntimeVersions> {
  if (!directory) return buildRuntimeVersions;
  try {
    const manifestUri = vscode.Uri.joinPath(vscode.Uri.file(directory), 'runtime-packages.json');
    const manifest = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(manifestUri)));
    if (manifest?.schemaVersion !== 1 && manifest?.schemaVersion !== 2) return {};
    const version = (value: unknown) => typeof value === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(value) ? value : undefined;
    return { coreVersion: version(manifest.packages?.core?.version), cliVersion: version(manifest.packages?.cli?.version) };
  } catch {
    // An explicitly attached runtime may differ from (or be missing from) this build.
    return {};
  }
}

export const SYSTEM_THEME = '__system__';

/** Persist navigation only; never restore arbitrary webview data or account fields. */
export function settingsViewState(value: unknown): SettingsViewState {
  const state = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const section = state.section === 'previews' ? 'editor' : state.section === 'provider:system-ai' ? 'account' : state.section;
  return {
    section: typeof section === 'string' && /^(general|editor|permissions|notifications|archive|models|account|sidebar|project-dependencies|remote-access|about|provider:[\w.-]+)$/.test(section) ? section : 'general',
    query: typeof state.query === 'string' ? state.query.slice(0, 512) : '',
    target: state.target === 'workspace' ? 'workspace' : 'user',
    scroll: typeof state.scroll === 'number' && Number.isFinite(state.scroll) ? Math.min(500_000, Math.max(0, state.scroll)) : 0,
  };
}

/** Only these existing configuration keys may be written by the settings webview. */
export function settingsCatalog(): SettingItem[] {
  return [
    { key: 'workbench.colorTheme', section: 'general', group: t('Appearance'), label: t('Theme'), description: t('Choose an installed theme or follow your system appearance.'), type: 'select' },
    { key: 'studio.startPage.enabled', section: 'general', group: t('Workspace'), label: t('Show start page'), description: t('Show the Studio start page when no editor is open.'), type: 'boolean' },
    { key: 'studio.recentProjects.limit', section: 'general', group: t('Workspace'), label: t('Recent project limit'), description: t('Maximum number of projects in the recent projects list.'), type: 'number', integer: true, minimum: 1, maximum: 50 },
    { key: 'studio.browser.linkTarget', section: 'general', group: t('Browser'), label: t('Open web links in'),
      description: t('Choose where to open website links from conversations.'), type: 'select', options: [
        { value: 'internal', label: t('Built-in browser') }, { value: 'external', label: t('System default browser') },
      ] },
    { key: 'studio.terminal.name', section: 'general', group: t('Runtime'), label: t('Terminal name'), description: t('Name used when opening a new Studio terminal.'), type: 'string' },
    { key: 'studio.project.nodeSource', section: 'general', group: t('Runtime'), label: t('Node.js runtime'),
      description: t('Choose the runtime for projects, dependencies, terminals and default Node.js debugging. Restart existing sessions after changing it.'), type: 'select', options: [
        { value: 'auto', label: Reflect.get(globalThis, 'process')?.env?.STEAMHARNESS_STUDIO_NODE_RUNTIME ? t('Bundled Node.js') : t('Studio runtime') },
        { value: 'local', label: t('Local Node.js') },
      ] },
    { key: 'studio.project.nodePath', section: 'general', group: t('Runtime'), label: t('Node.js executable'), description: t('Local mode: choose an absolute executable path, or leave empty to search the original system PATH.'), type: 'string' },
    { key: 'studio.agent.permissionPolicy', section: 'permissions', group: t('Agent permissions'), label: t('Permission policy'),
      description: t('Used by agents that inherit user settings. Changes apply to subsequent tasks after active work finishes.'), type: 'radio', options: [
        { value: 'read-only', label: t('Read only'), description: t('Hide editing and command tools. File and search tools stay within the workspace and mounted directories.') },
        { value: 'workspace', label: t('Workspace'), description: t('Automatically approve edits and commands. File and search tools stay within the workspace and mounted directories; shell commands are not restricted to these paths. Sensitive permissions, including the use of saved credentials, require approval.') },
        { value: 'auto', label: t('Auto approve'), description: t('Approve all permissions that are not explicitly denied, including access to paths outside the workspace.') },
      ] },
    { key: 'studio.notifications.desktop', section: 'notifications', group: t('Notification channels'), label: t('Desktop notifications'),
      description: t('Show desktop alerts for messages and important events, including when Studio is in the background.'), type: 'boolean' },
    { key: 'studio.notifications.workbench', section: 'notifications', group: t('Notification channels'), label: t('In-app notifications'),
      description: t('Show alerts in the VS Code notification area. This follows the editor’s Do Not Disturb setting.'), type: 'boolean' },
    { key: 'editor.fontSize', section: 'editor', group: t('Text editor'), label: t('Font size'), description: t('Editor font size in pixels.'), type: 'number', minimum: 6, maximum: 100 },
    { key: 'editor.tabSize', section: 'editor', group: t('Text editor'), label: t('Indent size'), description: t('Number of spaces represented by a tab. File indentation detection can override this value.'), type: 'number', integer: true, minimum: 1 },
    { key: 'editor.insertSpaces', section: 'editor', group: t('Text editor'), label: t('Insert spaces'), description: t('Insert spaces when pressing Tab. File indentation detection can override this value.'), type: 'boolean' },
    { key: 'editor.wordWrap', section: 'editor', group: t('Text editor'), label: t('Word wrap'), description: t('Control how long lines wrap in the editor.'), type: 'select', options: [
      { value: 'off', label: t('Off') }, { value: 'on', label: t('On') },
      { value: 'wordWrapColumn', label: t('At word wrap column') }, { value: 'bounded', label: t('At viewport or word wrap column') },
    ] },
    { key: 'files.autoSave', section: 'editor', group: t('Files'), label: t('Auto save'), description: t('Choose when edited files are saved automatically.'), type: 'select', options: [
      { value: 'off', label: t('Off') }, { value: 'afterDelay', label: t('After delay') },
      { value: 'onFocusChange', label: t('On focus change') }, { value: 'onWindowChange', label: t('On window change') },
    ] },
  ];
}

export function themeOptions(): { value: string; label: string }[] {
  const themes = new Map<string, string>();
  for (const extension of vscode.extensions.all) {
    for (const theme of extension.packageJSON.contributes?.themes ?? []) {
      const value = theme.id ?? theme.label;
      if (typeof value === 'string' && typeof theme.label === 'string') { themes.set(value, theme.label); }
    }
  }
  const current = vscode.workspace.getConfiguration('workbench').get<string>('colorTheme');
  if (current && !themes.has(current)) { themes.set(current, current); }
  return [{ value: SYSTEM_THEME, label: t('Follow system') }, ...[...themes].map(([value, label]) => ({ value, label }))];
}

export function settingsState(studioVersion: string | undefined, target: SettingsTarget, providers: SettingsProvider[], languagePreference = 'system', notifications = false,
  versions: StudioRuntimeVersions = buildRuntimeVersions): SettingsState {
  const configuration = vscode.workspace.getConfiguration();
  const workspaceAvailable = !!vscode.workspace.workspaceFolders?.length || !!vscode.workspace.workspaceFile;
  if (!workspaceAvailable) { target = 'user'; }
  const items = settingsCatalog().filter(item => notifications || item.section !== 'notifications').map(item => {
    const inspected = configuration.inspect<string | number | boolean>(item.key);
    const workspace = item.section === 'editor' && target === 'workspace';
    const inherited = inspected?.globalValue ?? inspected?.defaultValue ?? configuration.get<string | number | boolean>(item.key) ?? '';
    let value = workspace ? inspected?.workspaceValue ?? inherited : inherited;
    let configured = (workspace ? inspected?.workspaceValue : inspected?.globalValue) !== undefined;
    if (item.key === 'studio.project.nodeSource') {
      value = inspected?.globalValue ?? (configuration.get<string>('studio.project.nodePath') ? 'local' : 'auto');
    }
    if (item.key === 'workbench.colorTheme') {
      const systemTheme = configuration.inspect<boolean>('window.autoDetectColorScheme');
      if (systemTheme?.globalValue ?? systemTheme?.defaultValue ?? configuration.get<boolean>('window.autoDetectColorScheme')) { value = SYSTEM_THEME; }
      configured ||= systemTheme?.globalValue !== undefined;
      return { ...item, options: themeOptions(), value, configured, overridden: false };
    }
    return { ...item, value, configured, overridden: !workspace && item.section === 'editor' && inspected?.workspaceValue !== undefined };
  });
  return { target, workspaceAvailable, items, language: vscode.env.language, languagePreference, studioVersion,
    ...versions, vscodeVersion: vscode.version, providers };
}

export async function updateSetting(key: string, value: unknown, target: SettingsTarget, reset: boolean): Promise<void> {
  const item = settingsCatalog().find(item => item.key === key);
  if (!item || !['user', 'workspace'].includes(target)) { throw new Error(t('Unsupported setting.')); }
  if (target === 'workspace' && (item.section !== 'editor' || !vscode.workspace.workspaceFolders?.length && !vscode.workspace.workspaceFile)) {
    throw new Error(t('This setting cannot be changed for this workspace.'));
  }
  const configuration = vscode.workspace.getConfiguration();
  const destination = target === 'workspace' ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  if (!reset) {
    const options = key === 'workbench.colorTheme' ? themeOptions() : item.options;
    const valid = item.type === 'boolean' ? typeof value === 'boolean'
      : item.type === 'number' ? typeof value === 'number' && Number.isFinite(value) && (!item.integer || Number.isInteger(value)) && (item.minimum === undefined || value >= item.minimum) && (item.maximum === undefined || value <= item.maximum)
      : item.type === 'select' || item.type === 'radio' ? typeof value === 'string' && options?.some(option => option.value === value)
      : typeof value === 'string' && value.length <= 4096 && !value.includes('\0') && (key !== 'studio.terminal.name' || !!value.trim());
    if (!valid) { throw new Error(t('Enter a valid value for {0}.', item.label)); }
  }
  if (key === 'workbench.colorTheme') {
    if (reset || value !== SYSTEM_THEME) { await configuration.update(key, reset ? undefined : value, destination); }
    await configuration.update('window.autoDetectColorScheme', reset ? undefined : value === SYSTEM_THEME, destination);
  } else { await configuration.update(key, reset ? undefined : value, destination); }
}
