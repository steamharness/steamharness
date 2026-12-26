import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { userHomeDirectory } from '@steamharness/project-manifest/filesystem';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { canonicalDirectory, folderBotId, FolderBotStore, sameFolderBot, type FolderBot, type FolderBotSource } from './folder-bot-store.ts';
import { copyFolderBotProfile, exportFolderBotTemplate, parseFolderBotTemplate } from './folder-bot-template.ts';
import { editFolderBotProfile, folderBotProfileSummary } from './folder-bot-profile-ui.ts';
import { imRecord } from './im-web-app.ts';
import type { FolderBotWorkspace } from '../project-sidebar-types.ts';
import type { InternalAccount, InternalLayerHost, LocalProject, SidebarProjectSource, VscodeQuickPickItem, VscodeUri } from './vscode-types.ts';

const assistantId = 'a3aca697-b086-459b-84e4-d357ad2d9fb2';
const trustCommand = 'studio.internalSidebarProjectTrust';
type BotTemplate = VscodeQuickPickItem & { source: FolderBotSource };
type BotAppearance = Pick<FolderBotWorkspace, 'avatarUrl' | 'artwork' | 'botSource'>;
type BotOrigin = { directory: string; appearance: BotAppearance };
type RemoveWithIm = (folder: FolderBot, remove: () => Promise<void>) => Promise<void>;
type FolderBotAccount = ReturnType<NonNullable<InternalAccount['workspace']>>;
export const folderBotLevels = ['read-only', 'workspace', 'auto'] as const;
export type FolderBotPolicy = typeof folderBotLevels[number];
export const isFolderBotPolicy = (value: unknown): value is FolderBotPolicy => folderBotLevels.some(policy => policy === value);

function localPath(uri: unknown): string | undefined {
  if (typeof uri !== 'string' || !uri.startsWith('file:')) return;
  try {
    const url = new URL(uri);
    if (!url.search && !url.hash) return fileURLToPath(url);
  } catch { /* Malformed or non-local location. */ }
}

async function localDirectory(uri: unknown): Promise<string | undefined> {
  const directory = localPath(uri);
  return directory ? canonicalDirectory(directory).catch(() => undefined) : undefined;
}

function generatedFolderBotWorkspace(uri: unknown): boolean {
  const file = localPath(uri);
  if (!file) return false;
  const [owner, group, name, ...rest] = path.relative(path.join(userHomeDirectory(), '.steamharness', 'accounts'), file).split(path.sep);
  return (owner === 'local' || /^[a-f0-9]{64}$/u.test(owner)) && group === 'folder-bots' && !rest.length
    && !!name?.endsWith('.code-workspace') && folderBotId(path.basename(name, '.code-workspace'));
}

export function resolveFolderBotPolicy(fields: unknown[], preference: FolderBotPolicy): FolderBotPolicy {
  const field = fields.map(imRecord).find(field => field.name === 'permissionPolicy');
  const declared = field?.fixedValue ?? field?.defaultValue;
  return !field?.userSetting && isFolderBotPolicy(declared) ? declared : preference;
}

export class FolderBots {
  private readonly storage: string | (() => string);
  private readonly operation = new AsyncLocalStorage<{ store: FolderBotStore; account: FolderBotAccount }>();
  get store(): FolderBotStore {
    const root = path.join(typeof this.storage === 'string' ? this.storage : this.storage(), 'folder-bots');
    const scoped = this.operation.getStore();
    if (scoped && (scoped.store.root !== root || scoped.account !== this.host.account?.workspace?.())) {
      throw new Error(this.t('账号已切换，请重新打开操作。', 'The account changed. Reopen this action.'));
    }
    return scoped?.store ?? new FolderBotStore(root);
  }
  async inCurrentAccount<T>(run: () => Promise<T>): Promise<T> {
    const scope = { store: this.store, account: this.host.account?.workspace?.() };
    return this.operation.run(scope, async () => { const result = await run(); void this.store; return result; });
  }
  private readonly host: InternalLayerHost & { projects: NonNullable<InternalLayerHost['projects']> };
  private removeWithIm?: RemoveWithIm;

  constructor(host: InternalLayerHost & { projects: NonNullable<InternalLayerHost['projects']> }, storage: string | (() => string)) {
    this.host = host;
    this.storage = storage;
  }

  handleImRemoval(removeWithIm: RemoveWithIm): { dispose(): void } {
    this.removeWithIm = removeWithIm;
    return { dispose: () => { if (this.removeWithIm === removeWithIm) this.removeWithIm = undefined; } };
  }

  private t(zh: string, en: string) { return this.host.vscode.env.language.toLowerCase().startsWith('zh') ? zh : en; }
  private uri(directory: string) { return this.host.vscode.Uri.file(directory).toString(); }

  async fromUri(uri: unknown): Promise<FolderBot | undefined> {
    const file = localPath(uri), id = file && this.store.workspaceId(file);
    return id ? this.store.read(id) : undefined;
  }

  async usageTarget(uri: unknown) {
    const row = await this.fromUri(uri);
    if (!row) return;
    await this.store.assertWorkspace(row);
    if (await canonicalDirectory(row.directory) !== row.directory) return;
    const source = row.source;
    if (source.kind === 'project' && await canonicalDirectory(source.directory) !== source.directory) return;
    return { instanceId: row.id, directory: row.directory, name: row.name,
      ...(source.kind === 'project' ? { projectId: source.projectId, entryId: source.entryId, projectDirectory: source.directory }
        : { projectId: assistantId, entryId: 'main' }) };
  }

  isManagedUri(uri: unknown): boolean {
    const file = localPath(uri);
    return !!file && !!this.store.workspaceId(file);
  }

  private async requireTrust(directory: string, interactive = false): Promise<void> {
    void this.store;
    if (!await this.host.vscode.commands.executeCommand<boolean>(trustCommand, this.uri(directory), interactive)) {
      throw new Error(this.t('请先在 Studio 中信任文件夹和 Bot 项目。', 'Trust the folder and Bot project in Studio first.'));
    }
  }

  private async declaredSource(source: FolderBotSource, interactive = false) {
    const builtin = source.kind === 'assistant';
    const directory = builtin ? await this.host.projects.localAssistantDirectory?.() : source.directory;
    if (!directory || await canonicalDirectory(directory).catch(() => undefined) !== directory) {
      throw new Error(this.t('本机 Bot 项目不可用。', 'The local Bot project is unavailable.'));
    }
    if (!builtin) await this.requireTrust(directory, interactive);
    return this.declaration(directory, builtin ? assistantId : source.projectId, builtin ? 'main' : source.entryId);
  }

  private async declaration(directory: string, projectId?: string, entryId?: string) {
    const entry = (await this.host.projects.readSidebarEntries?.(directory))?.find(entry => entry.defaultEntry);
    if (!entry || (projectId && entry.projectId !== projectId) || (entryId && entry.entryId !== entryId) || entry.type !== 'bot' || entry.folderContext !== true) {
      throw new Error(this.t('默认 Bot 入口已变更，或没有启用文件夹上下文。', 'The default Bot entry changed or no longer supports folders.'));
    }
    return entry;
  }

  async check(row: FolderBot, interactive = false) {
    const current = await this.store.read(row.id);
    if (!current || !sameFolderBot(current, row) || await canonicalDirectory(row.directory).catch(() => undefined) !== row.directory) {
      throw new Error(this.t('这个 Bot 分身已移除，或原文件夹不可用。', 'This folder Bot was removed or its folder is unavailable.'));
    }
    await this.requireTrust(row.directory, interactive);
    return this.declaredSource(row.source, interactive);
  }

  async inspect(row: FolderBot, signal: AbortSignal, editing = false): Promise<LocalProject & { uri: string }> {
    const source = await this.check(row);
    signal.throwIfAborted();
    const { projects } = await this.host.projects.inspect([source.directory], { signal });
    const project = projects.find(p => p.id === source.projectId && p.entryId === source.entryId && p.defaultEntry === p.entryId &&
      p.projectType === 'bot' && p.folderPath === source.directory && p.entries.some(e => e.entryId === p.entryId && e.folderContext === true));
    if (!project) throw new Error(this.t('无法启动这个 Bot。请检查项目及其 CLI、Core 版本。', 'Could not load this Bot. Check the project and its CLI and Core versions.'));
    await this.check(row);
    signal.throwIfAborted();
    const current = await this.store.read(row.id);
    if (!current || !sameFolderBot(current, row)) throw new Error(this.t('分身档案已变化，请刷新后重试。', 'The folder Bot changed. Refresh and try again.'));
    const supported = project.runtime?.folderBotProfileVersion === 1;
    if (!supported && current.profile && !editing) throw new Error(this.t('更新源项目的 CLI 和 Core 后即可使用分身档案。', 'Update the source project CLI and Core to use this folder Bot profile.'));
    return { ...project, id: project.id, name: row.name, aggregateName: row.name, entries: project.entries.filter(e => e.entryId === project.entryId),
      uri: this.uri(source.directory), folderBot: { id: row.id, directory: row.directory, background: false, ...(supported && { profileRecord: this.store.record(row.id) }) } };
  }

  permission(project: Pick<LocalProject, 'fields'>): FolderBotPolicy {
    const setting = this.host.vscode.workspace.getConfiguration?.().inspect<string>('studio.agent.permissionPolicy');
    const value = setting?.globalValue ?? setting?.defaultValue ?? 'auto';
    if (!isFolderBotPolicy(value)) throw new Error(this.t('请在 Studio 中选择有效的工具权限。', 'Select a valid tool permission policy in Studio.'));
    return resolveFolderBotPolicy(project.fields, value);
  }

  async approve(row: FolderBot, policy: FolderBotPolicy): Promise<boolean> {
    const confirm = this.t('授权 IM 运行', 'Allow IM execution');
    const permission = {
      'read-only': this.t('只读：内置工具不能写入或执行命令。', 'Read only: built-in tools cannot write or run commands.'),
      workspace: this.t('工作区：内置文件工具可修改目录，Shell 命令不受目录限制。', 'Workspace: built-in file tools can edit the folder; shell commands are not confined to it.'),
      auto: this.t('自动批准：工具可访问原文件夹之外的路径。', 'Auto approve: tools can access paths outside the folder.'),
    }[policy];
    return await this.host.vscode.window.showWarningMessage(this.t(`允许 IM 在本机运行「${row.name}」？`, `Allow IM to run “${row.name}” on this device?`), {
      modal: true, detail: `${row.directory}\n\n${permission}\n\n${this.t('请只绑定你信任的 Bot。项目源码和发行产物不会上传；对话回复会发送到 IM，群聊回复对群成员可见。', 'Only link Bots you trust. Source and build artifacts are not uploaded. Replies go to IM; group replies are visible to all members.')}`,
    }, confirm) === confirm;
  }

  private assistantDirectories(): VscodeUri[] {
    const { context, vscode } = this.host;
    if (!context?.extensionUri) return [];
    // Use the packaged declaration without starting or preparing a Bot runtime.
    const assistant = vscode.Uri.joinPath(context.extensionUri, 'dist', 'developer-assistant');
    return [vscode.Uri.joinPath(assistant, 'project'), assistant];
  }

  private async templateIcon(...directories: VscodeUri[]) {
    const { projects, vscode } = this.host;
    for (const directory of directories) {
      try {
        const avatar = await projects.avatar?.(directory.toString());
        if (avatar) return vscode.Uri.parse(avatar);
      } catch { /* An unreadable avatar must not hide the template. */ }
    }
    return new vscode.ThemeIcon('steamharness-bot');
  }

  private async create(uri: unknown) {
    const directory = await localDirectory(uri), { vscode, projects } = this.host;
    if (!directory || !projects.localAssistantDirectory || !vscode.window.showQuickPick) return;
    const directories = this.assistantDirectories();
    const assistantIcon = this.templateIcon(...directories);
    // Once history is account-scoped, native/browser history can still contain the previous account's projects.
    const history = this.host.account?.workspace?.() ? [] : await vscode.commands.executeCommand<string[]>('studio.internalSidebarHistory');
    void this.store;
    const locations = [...new Set([this.uri(directory), ...(projects.recentFolderUris?.() ?? []), ...(history ?? [])])];
    const candidates = new Map<string, BotTemplate>();
    for (let offset = 0; offset < locations.length; offset += 12) {
      const batch = await Promise.all(locations.slice(offset, offset + 12).map(async item => {
        const candidate = await localDirectory(item);
        const source = candidate && await this.declaration(candidate).catch(() => undefined);
        if (!source || source.projectId === assistantId) return;
        return { label: source.title, detail: source.directory, iconPath: await this.templateIcon(vscode.Uri.file(source.directory)),
          source: { kind: 'project' as const, directory: source.directory, projectId: source.projectId, entryId: source.entryId } };
      }));
      for (const template of batch) if (template) candidates.set(template.source.directory, template);
    }
    const templates: BotTemplate[] = [
      { label: this.t('steamharness 助手', 'steamharness assistant'), detail: localPath(directories.at(-1)?.toString()),
        iconPath: await assistantIcon, source: { kind: 'assistant' } }, ...candidates.values(),
    ];
    const nameCounts = new Map<string, number>();
    for (const { label } of templates) nameCounts.set(label, (nameCounts.get(label) ?? 0) + 1);
    void this.store;
    const choice = await vscode.window.showQuickPick(templates.map(template =>
      nameCounts.get(template.label) === 1 ? { ...template, detail: undefined } : template), {
      title: this.t('选择 Bot 模板', 'Choose a Bot template'), matchOnDetail: true,
    });
    if (!choice) return;
    void this.store;
    const name = await vscode.window.showInputBox({ title: this.t('命名 Bot 分身', 'Name the folder Bot'), value: `${(path.basename(directory) || directory).slice(0, 60)} · ${choice.label}`.slice(0, 80),
      validateInput: (value: string) => !value.trim() || value.trim().length > 80 ? this.t('请输入 1–80 个字符。', 'Enter a name of 1–80 characters.') : undefined });
    if (!name?.trim()) return;
    await this.requireTrust(directory, true);
    await this.declaredSource(choice.source, true);
    const row = await this.store.create(directory, name, choice.source);
    await this.refreshLibrary();
    return { workspace: this.uri(this.store.workspace(row.id)) };
  }

  private refreshLibrary() {
    return Promise.resolve(this.host.vscode.commands.executeCommand('studio.internalLibraryProjectCategoryChanged')).catch(() => undefined);
  }

  private async editProfile(row: FolderBot) {
    const source = await this.check(row, true);
    while (true) {
      const current = await this.store.read(row.id);
      if (!current || !sameFolderBot(current, row)) return;
      const project = await this.inspect(current, AbortSignal.timeout(35_000), true);
      const profile = await editFolderBotProfile(this.host.vscode, current, project, source.title, this.permission(project), (zh, en) => this.t(zh, en));
      if (profile === undefined) return;
      await this.store.saveProfile(current, profile);
    }
  }

  private async copy(row: FolderBot) {
    const { window } = this.host.vscode;
    if (!window.showQuickPick || !window.showInputBox) return;
    await this.check(row, true);
    await this.store.assertWorkspace(row);
    const choice = await window.showQuickPick([
      { label: this.t('只复制限制', 'Copy restrictions only'), carry: false },
      { label: this.t('复制档案和限制', 'Copy profile and restrictions'), carry: true },
    ], { title: this.t('复制 Bot 分身', 'Duplicate folder Bot') });
    if (!choice) return;
    const name = await window.showInputBox({ title: this.t('新分身名称', 'New instance name'), value: `${row.name} ${this.t('副本', 'copy')}`.slice(0, 80) });
    if (!name?.trim()) return;
    const current = await this.store.read(row.id);
    if (!current || !sameFolderBot(current, row) || JSON.stringify(current.profile) !== JSON.stringify(row.profile)) throw new Error(this.t('分身档案已变化，请重试。', 'The folder Bot profile changed. Try again.'));
    await this.check(current, true);
    const created = await this.store.create(row.directory, name, row.source, copyFolderBotProfile(row.profile, choice.carry));
    await this.refreshLibrary();
    return { workspace: this.uri(this.store.workspace(created.id)) };
  }

  private async exportTemplate(row: FolderBot) {
    const { window } = this.host.vscode;
    if (!window.showSaveDialog || !window.showQuickPick) return;
    await this.check(row, true);
    const include = row.profile?.responsibility && await window.showQuickPick([
      { label: this.t('不包含职责说明', 'Omit responsibilities'), include: false },
      { label: this.t('包含下列职责说明', 'Include these responsibilities'), detail: row.profile.responsibility, include: true },
    ], { title: this.t('导出 Bot 模板', 'Export Bot template'), matchOnDetail: true });
    if (row.profile?.responsibility && !include) return;
    const file = await window.showSaveDialog({ title: this.t('导出 Bot 模板', 'Export Bot template'), filters: { JSON: ['json'] } });
    if (file?.scheme !== 'file') return;
    await this.check(row);
    const template = exportFolderBotTemplate(row.name, row.profile, !!include && include.include);
    await writeFile(file.fsPath, JSON.stringify(template, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }

  private async importTemplate() {
    const { window } = this.host.vscode;
    if (!window.showOpenDialog || !window.showInputBox || !window.showQuickPick) return;
    const pick = async (title: string, files: boolean) => (await window.showOpenDialog!({ title, canSelectFiles: files, canSelectFolders: !files, canSelectMany: false,
      ...(files ? { filters: { JSON: ['json'] } } : {}) }))?.[0];
    const file = await pick(this.t('选择 Bot 模板', 'Choose a Bot template'), true);
    if (file?.scheme !== 'file') return;
    const info = await lstat(file.fsPath);
    if (!info.isFile() || info.size > 64 * 1024) throw new Error(this.t('Bot 模板必须是普通 JSON 文件。', 'A Bot template must be a regular JSON file.'));
    const template = parseFolderBotTemplate(JSON.parse(await readFile(file.fsPath, 'utf8')));
    const confirm = this.t('继续选择项目和目录', 'Choose project and folder');
    if (await window.showWarningMessage(`${this.t('导入 Bot 模板', 'Import Bot template')}: ${template.name}`, { modal: true,
      detail: folderBotProfileSummary(template.profile, (zh, en) => this.t(zh, en)) }, confirm) !== confirm) return;
    const sourceMode = await window.showQuickPick([{ label: this.t('本地 Bot 项目', 'Local Bot project'), kind: 'project' },
      { label: this.t('steamharness 助手', 'steamharness assistant'), kind: 'assistant' }], { title: this.t('选择源 Bot', 'Choose the source Bot') });
    if (!sourceMode) return;
    let source: FolderBotSource = { kind: 'assistant' };
    if (sourceMode.kind === 'project') {
      const uri = await pick(this.t('选择源项目目录', 'Choose the source project directory'), false);
      const directory = await localDirectory(uri?.toString()); if (!directory) return;
      await this.requireTrust(directory, true);
      const entry = await this.declaration(directory);
      source = { kind: 'project', directory, projectId: entry.projectId, entryId: entry.entryId };
    }
    const target = await pick(this.t('选择分身工作目录', 'Choose the instance working directory'), false);
    const directory = await localDirectory(target?.toString()); if (!directory) return;
    await this.requireTrust(directory, true);
    const declaration = await this.declaredSource(source, true);
    const { projects } = await this.host.projects.inspect([declaration.directory], { signal: AbortSignal.timeout(35_000) });
    if (projects.find(project => project.id === declaration.projectId && project.entryId === declaration.entryId)?.runtime?.folderBotProfileVersion !== 1) {
      throw new Error(this.t('更新源项目的 CLI 和 Core 后再导入档案。', 'Update the source project CLI and Core before importing a profile.'));
    }
    const name = await window.showInputBox({ title: this.t('新分身名称', 'New instance name'), value: template.name }); if (!name?.trim()) return;
    const row = await this.store.create(directory, name, source, template.profile);
    await this.refreshLibrary();
    return { workspace: this.uri(this.store.workspace(row.id)) };
  }

  async actions(value: unknown) {
    const row = imRecord(value);
    if (row.managed) return !row.missing && await this.fromUri(row.uri) ? [
      { id: 'edit-folder-bot-profile', label: this.t('分身档案…', 'Folder Bot profile…'), icon: 'settings-gear' },
      { id: 'copy-folder-bot', label: this.t('复制分身…', 'Duplicate Bot…'), icon: 'copy' },
      ...(this.host.vscode.window.showSaveDialog ? [{ id: 'export-folder-bot-template', label: this.t('导出模板…', 'Export template…'), icon: 'export' }] : []),
    ] : [];
    if (row.missing || !await localDirectory(row.uri)) return [];
    return [{ id: 'create-folder-bot', label: this.t('用 Bot 打开…', 'Open with Bot…') }];
  }

  async run(uri: unknown, action: unknown) {
    if (action === 'create-folder-bot') return this.create(uri);
    if (action === 'import-folder-bot-template') return this.importTemplate();
    const row = await this.fromUri(uri);
    if (!row) return;
    if (action === 'edit-folder-bot-profile') return this.editProfile(row);
    if (action === 'copy-folder-bot') return this.copy(row);
    if (action === 'export-folder-bot-template') return this.exportTemplate(row);
    if (action === 'open-folder-bot') {
      await this.store.assertWorkspace(row);
      // Even when the Bot source is missing, the workspace can display its status and be repaired.
      if (await canonicalDirectory(row.directory).catch(() => undefined) !== row.directory) throw new Error(this.t('原文件夹已不可用。', 'The original folder is unavailable.'));
      return { workspace: this.uri(this.store.workspace(row.id)) };
    }
    // IM binding keys and the worker to be stopped are owned by desktop Studio.
    if (action !== 'remove-folder-bot' || this.host.vscode.env.uiKind === 2) return;
    const remove = this.t('移除分身', 'Remove folder Bot');
    if (await this.host.vscode.window.showWarningMessage(this.t(`移除「${row.name}」？`, `Remove “${row.name}”?`), {
      modal: true, detail: this.t('分身将停止并从 IM 解绑，不能通过重新导入恢复。原文件夹、Bot 项目和历史记录会保留。', 'This stops and unlinks the folder Bot from IM. It cannot be restored by reimporting. The original folder, Bot project and history are kept.'),
    }, remove) !== remove) return;
    const removeLocal = () => this.store.remove(row.id);
    if (this.removeWithIm) await this.removeWithIm(row, removeLocal);
    else await removeLocal();
    const workspace = this.uri(this.store.workspace(row.id));
    await this.host.vscode.commands.executeCommand('studio.internalEditWorkspaceHistory', this.host.account?.workspace?.()?.owner ?? null, 'remove', [workspace]);
    await this.host.vscode.commands.executeCommand('studio.internalForgetFolderBotWindow', workspace);
    await this.refreshLibrary();
  }

  private async parentUris(rows: FolderBot[], recent: unknown): Promise<Map<string, string>> {
    const parents = new Map<string, string>();
    if (!rows.length || !Array.isArray(recent)) return parents;
    const directories = new Set(rows.map(row => row.directory));
    const aliases: string[] = [];
    for (const uri of new Set<unknown>(recent)) {
      if (typeof uri !== 'string') continue;
      const directory = localPath(uri);
      if (!directory) continue;
      if (!directories.has(directory)) { aliases.push(uri); }
      else if (!parents.has(directory)) { parents.set(directory, uri); }
    }
    // Prefer the original path when both it and an alias appear in the library.
    for (let offset = 0; parents.size < directories.size && offset < aliases.length; offset += 12) {
      const resolved = await Promise.all(aliases.slice(offset, offset + 12).map(async uri => ({ uri, directory: await localDirectory(uri) })));
      for (const { uri, directory } of resolved) {
        if (directory && directories.has(directory) && !parents.has(directory)) parents.set(directory, uri);
      }
    }
    return parents;
  }

  async list(recent?: unknown) {
    const [rows, workspaces] = await Promise.all([this.store.list(), this.store.workspaceIds()]);
    const active = new Set(rows.map(row => row.id));
    const parents = await this.parentUris(rows, recent);
    const assistant = rows.some(row => row.source.kind === 'assistant') ? this.assistantIdentity() : undefined;
    const projects = await Promise.all(rows.map(async row => ({ ...await this.workspaceDetails(row, assistant),
      parentUri: parents.get(row.directory) ?? this.uri(row.directory),
      missing: await canonicalDirectory(row.directory).catch(() => undefined) !== row.directory,
    })));
    const hiddenUris = new Set(workspaces.filter(id => !active.has(id)).map(id => this.uri(this.store.workspace(id))));
    const activeUris = new Set(projects.map(project => project.uri));
    if (Array.isArray(recent)) for (const uri of recent) {
      if (typeof uri === 'string' && generatedFolderBotWorkspace(uri) && !activeUris.has(uri)) hiddenUris.add(uri);
    }
    return { projects, hiddenUris: [...hiddenUris] };
  }

  private async workspaceDetails(row: FolderBot, assistant?: Promise<BotOrigin | undefined>): Promise<FolderBotWorkspace> {
    const source = row.source;
    const origin = source.kind === 'project'
      ? { directory: source.directory, appearance: await this.libraryIdentity(this.uri(source.directory), source.projectId, source.entryId) }
      : await (assistant ?? this.assistantIdentity());
    // Compare the actual copy locally. The source path must not travel with the display metadata.
    const appearance = origin?.appearance;
    return { uri: this.uri(this.store.workspace(row.id)), kind: 'workspace', managed: true, projectType: 'bot',
      name: row.name, path: row.directory, description: this.t('文件夹 Bot 分身', 'Folder Bot'),
      ...(source.kind === 'project' && { projectId: source.projectId }), ...appearance,
      ...(origin?.directory === row.directory && appearance?.botSource && { botSource: { ...appearance.botSource, sameDirectory: true } }) };
  }

  private async assistantIdentity(): Promise<BotOrigin | undefined> {
    for (const directory of this.assistantDirectories()) {
      const appearance = await this.libraryIdentity(directory.toString(), assistantId, 'main');
      if (appearance.botSource || appearance.avatarUrl) return { directory: directory.fsPath, appearance };
    }
  }

  private async libraryIdentity(uri: string, projectId: string, entryId: string): Promise<BotAppearance> {
    const { projects } = this.host;
    if (!projects.libraryIdentity) { return { avatarUrl: await projects.avatar?.(uri).catch(() => undefined) }; }
    const identity = await projects.libraryIdentity(uri, projectId, entryId).catch(() => undefined);
    return { avatarUrl: identity?.avatarUrl, ...(identity?.botSource && { botSource: identity.botSource }),
      ...(identity?.accentColor && { artwork: { accentColor: identity.accentColor } }) };
  }

  private async sidebarDirectories(): Promise<Set<string>> {
    const folders = (this.host.vscode.workspace.workspaceFolders ?? []).filter(({ uri }) => uri.scheme === 'file');
    const directories = await Promise.all(folders.map(({ uri }) => localDirectory(uri.toString())));
    return new Set(directories.filter(directory => directory !== undefined));
  }

  private sidebarProject(saved: FolderBot | undefined, root: string, managed?: FolderBotWorkspace): SidebarProjectSource {
    const { vscode, account } = this.host;
    const checkWorkspace = async () => {
      if (!saved || this.store.root !== root || (managed && vscode.workspace.workspaceFolders?.length !== 1) || !(await this.sidebarDirectories()).has(saved.directory)) {
        throw new Error(this.t('这个 Bot 分身已移除，或工作区已变更。', 'This folder Bot was removed or its workspace has changed.'));
      }
      await this.store.assertWorkspace(saved);
      return saved;
    };
    return { title: saved?.name ?? this.t('文件夹 Bot', 'Folder Bot'),
      workspace: () => this.store.root === root ? managed : undefined,
      check: () => this.inCurrentAccount(async () => { await this.check(await checkWorkspace()); }),
      load: signal => this.inCurrentAccount(async () => {
        const row = await checkWorkspace();
        const project = await this.inspect(row, signal);
        await checkWorkspace();
        return { ...project, uri: this.uri(this.store.workspace(row.id)), requiresLogin: false };
      }),
      onDidChange: listener => {
        const folders = vscode.workspace.onDidChangeWorkspaceFolders?.(listener);
        let owner = this.store.root;
        const scope = account?.onDidChange?.(() => {
          const next = this.store.root;
          if (owner !== next) { owner = next; listener(); }
        });
        const timer = setInterval(listener, 4000); timer.unref();
        return { dispose() { clearInterval(timer); folders?.dispose(); scope?.dispose(); } };
      },
    };
  }

  async registerSidebar() {
    const { context, output, vscode, sidebar } = this.host;
    if (!sidebar) return;
    const { workspaceFile, workspaceFolders } = vscode.workspace;
    const uri = workspaceFile?.toString();
    if (this.isManagedUri(uri) || generatedFolderBotWorkspace(uri)) {
      await this.host.account?.waitForWorkspaceAccount?.();
      const root = this.store.root;
      const bound = await this.inCurrentAccount(async () => {
        const row = await this.fromUri(uri);
        if (row) return this.sidebarProject(row, root, await this.workspaceDetails(row));
      }).catch(() => undefined);
      sidebar.overrideAssistant?.(bound && this.store.root === root ? bound : this.sidebarProject(undefined, root), { exclusive: true });
      return;
    }
    if (!sidebar.setWorkspaceProjects || !workspaceFolders?.some(({ uri }) => uri.scheme === 'file')) return;

    let revision = 0, signature = '[]';
    let store = this.store;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const report = (error: unknown) => output.appendLine(`[folder-bots] ${String(error)}`);
    const refresh = async (version: number) => {
      try {
        const current = store;
        const [directories, rows] = await Promise.all([this.sidebarDirectories(), current.list()]);
        const matching = rows.filter(row => directories.has(row.directory));
        const next = JSON.stringify(matching);
        if (revision !== version || current.root !== this.store.root || signature === next) return;
        signature = next;
        await sidebar.setWorkspaceProjects?.(matching.map(row => ({ ...this.sidebarProject(row, current.root), id: row.id, type: 'bot' })));
      } catch (error) { if (revision === version) report(error); }
    };
    const schedule = () => {
      const version = ++revision;
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(version), 75);
      timer.unref();
    };
    const folders = vscode.workspace.onDidChangeWorkspaceFolders?.(schedule);
    let watching = 0, files: { dispose(): void } | undefined;
    const watchStore = async () => {
      const version = ++watching;
      files?.dispose(); files = undefined;
      schedule();
      const next = await store.watch(() => { if (version === watching) schedule(); }, report).catch(report);
      if (version !== watching) next?.dispose(); else files = next || undefined;
    };
    const account = this.host.account?.onDidChange?.(() => {
      const next = this.store;
      if (next.root === store.root) return;
      store = next;
      if (signature !== '[]') { signature = '[]'; void sidebar.setWorkspaceProjects?.([]).catch(report); }
      void watchStore();
    });
    context.subscriptions.push({ dispose() {
      ++revision; ++watching;
      clearTimeout(timer);
      folders?.dispose();
      files?.dispose();
      account?.dispose();
    } });
    await watchStore();
    await refresh(revision);
  }
}

export function reserveUnavailableFolderBot({ vscode, sidebar }: InternalLayerHost) {
  if (!sidebar || !generatedFolderBotWorkspace(vscode.workspace.workspaceFile?.toString())) return;
  const zh = vscode.env.language.toLowerCase().startsWith('zh');
  const unavailable = async () => { throw new Error(zh ? '无法加载这个 Bot 分身。请重新打开工作区。' : 'Could not load this folder Bot. Reopen the workspace.'); };
  sidebar.overrideAssistant?.({ title: zh ? '文件夹 Bot' : 'Folder Bot', load: unavailable, check: unavailable }, { exclusive: true });
}

export async function registerFolderBots(host: InternalLayerHost,
  registerCommands: (setup: (service: InternalLayerHost) => void) => void | Promise<void> = setup => setup(host),
): Promise<FolderBots | undefined> {
  const { vscode, context, projects } = host;
  const storage = context.globalStorageUri;
  const browser = vscode.env.uiKind === 2;
  if (!projects?.localAssistantDirectory || !projects.readSidebarEntries || !storage || (storage.scheme !== 'file' && storage.scheme !== 'vscode-userdata') || !path.isAbsolute(storage.fsPath)
    || browser && !process.env.STEAMHARNESS_STUDIO_WEB_REGISTRY) return;
  const owner = () => host.account?.workspace ? host.account.workspace()?.owner : host.account?.getAccountScopeKey?.();
  // Never use an editor profile as the identity of a folder Bot.
  const bots = new FolderBots({ ...host, projects }, () => {
    const key = owner();
    if (key !== undefined && key !== 'local' && !/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid Studio account key.');
    return path.join(userHomeDirectory(), '.steamharness', 'accounts', key ?? 'local');
  });
  const inScope = async <T>(expected: unknown, run: () => Promise<T>): Promise<T | undefined> => {
    await host.account?.waitForWorkspaceAccount?.();
    if ((browser || expected !== undefined) && expected !== (owner() ?? null)) return;
    return bots.inCurrentAccount(run);
  };
  // Bind the window first. Library command conflicts can roll back independently of its Bot.
  await bots.registerSidebar();
  await registerCommands(({ context }) => {
    const register = (id: string, handler: (...args: unknown[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, handler));
    register('studio.listLibraryExtraProjects', (recent, owner) => inScope(owner, () => bots.list(recent)));
    register('studio.listFolderBotActions', (project, owner) => inScope(owner, () => bots.actions(project)));
    register('studio.runFolderBotAction', (uri, action, owner) => inScope(owner, () => bots.run(uri, action)));
    register('studio.internalResolveFolderBotUsage', uri => bots.inCurrentAccount(() => bots.usageTarget(uri)));
    register('studio.internalInspectFolderBotChat', (uri, owner) => inScope(owner, async () => {
      const row = await bots.fromUri(uri);
      if (!row || !await bots.usageTarget(uri)) return;
      const project = await bots.inspect(row, AbortSignal.timeout(45_000));
      return { ...project, uri, requiresLogin: false };
    }));
  });
  return bots;
}
