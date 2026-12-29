import * as vscode from 'vscode';
import path from 'node:path';
import { lstat, realpath, stat } from 'node:fs/promises';
import type { CreatedProject, ProjectCreationInput, StartTemplate } from './start-page-types';
import type { AssistantWorkspaceFolder, Project } from './workflow-types';
import { projectId, rememberImportedProjects, rememberProjects } from './projects';
import { readProjectHistory, updateProjectHistory } from './project-history';
import { readProjectDocument } from './project-catalog';
import { selectProjectEntry } from '@steamharness/project-manifest';
import { readProjectDeclarationFromDirectory } from '@steamharness/project-manifest/node';
import type { StudioControlPermissionPolicy } from './studio-control-bridge';
import type { AgentModelCatalogEntry } from './user-model-types';
import { AGENT_MODELS_CONFIGURATION_KEY } from '../../../../shared/project-configuration/agent-models';
import { t } from './localization';
import { executeStoreControl, storeOperations, type StoreControlServices } from './services/store-control';

const views: Record<string, string> = {
  explorer: 'workbench.view.explorer', search: 'workbench.view.search',
  'source-control': 'workbench.view.scm', terminal: 'workbench.action.terminal.focus',
  assistant: 'studio.openAssistant',
};
const operations = ['studio.configurations.get', 'studio.configurations.manage', 'studio.configurations.open', 'studio.state.get', 'studio.entries.get', 'studio.project.create', 'studio.project.import', 'studio.file.open', 'studio.diagnostics.get', 'studio.kanban.diagnostics', 'studio.theme.set', 'studio.terminal.open', 'studio.view.show', ...Object.keys(storeOperations)];

export const STUDIO_CONTROL_ENTRY_ID = 'studio-control';

function contains(directory: string, filename: string): boolean {
  const relative = path.relative(directory, filename);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

export function studioControlWorkspaceAvailable(scope: NonNullable<Project['assistant']>, folders: AssistantWorkspaceFolder[]): boolean {
  return scope.roots.some(root => contains(root.folderPath, scope.workdir))
    && scope.roots.every(root => folders.some(folder => folder.uri === root.uri && folder.folderPath === root.folderPath));
}

export function createStudioControlHandler(assistant: NonNullable<Project['assistant']>, signal: AbortSignal, context: Pick<vscode.ExtensionContext, 'globalState'>, services?: {
  store?: StoreControlServices;
  checkWorkbench?(): Promise<void>;
  projectCreation?: {
    parentDirectory: string;
    templates(): Promise<StartTemplate[]>;
    create(input: ProjectCreationInput, signal: AbortSignal): Promise<CreatedProject>;
  };
  configuration(input: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  systemModelCatalog?(signal: AbortSignal): Promise<{
    entries: AgentModelCatalogEntry[]; unavailable?: boolean; defaultModel?: { credentialId: string; model: string };
  }>;
  kanban?(input: { projectDir: string; projectId: string; entryId: string; call?: unknown }, signal: AbortSignal): Promise<unknown>;
}, managedProjectDir?: string, launchpad = false) {
  // The editor registers the loaded build; local files and terminals belong to its stable project home.
  const workdir = managedProjectDir ?? assistant.workdir;
  const managedLaunchpad = launchpad && !!managedProjectDir && assistant.standalone === true && assistant.roots.length === 1
    && assistant.roots[0].folderPath === assistant.workdir;
  const creation = services?.projectCreation;
  const starters = async () => (await creation?.templates() ?? []).filter(template => template.kind === 'starter');
  const installedThemes = (): string[] => [...new Set(vscode.extensions.all.flatMap(extension =>
    (extension.packageJSON?.contributes?.themes ?? []).flatMap((theme: { id?: string; label?: string }) =>
      typeof (theme.id ?? theme.label) === 'string' ? [theme.id ?? theme.label as string] : [])))].sort();
  const assertAvailable = (): void => {
    signal.throwIfAborted();
    if (!vscode.workspace.isTrusted) { throw new Error(t('Trust the current workspace first.')); }
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file')
      .map(folder => ({ uri: folder.uri.toString(), folderPath: folder.uri.fsPath, name: folder.name }));
    // A trusted launchpad session has a synthetic root, never an editor folder that was later removed.
    if (managedLaunchpad && !vscode.workspace.workspaceFolders?.length || services?.checkWorkbench) return;
    if (!studioControlWorkspaceAvailable(assistant, folders)) { throw new Error(t('Studio Control workspace is no longer available.')); }
  };

  return async (operation: string, input: Record<string, unknown>, permissionPolicy: StudioControlPermissionPolicy = 'workspace', requestSignal = signal): Promise<unknown> => {
    await services?.checkWorkbench?.();
    assertAvailable();
    requestSignal.throwIfAborted();
    if (managedProjectDir && (await realpath(managedProjectDir) !== managedProjectDir
      || !contains(path.join(managedProjectDir, 'builds'), await realpath(assistant.workdir)))) {
      throw new Error(t('Studio Control workspace is no longer available.'));
    }
    const allowedPath = async (filename: string, base = workdir): Promise<string> => {
      const candidate = await realpath(path.resolve(base, filename));
      if (permissionPolicy !== 'auto') {
        const roots = await Promise.all(assistant.roots.map(root => realpath(root.folderPath)));
        if (managedProjectDir) { roots.push(managedProjectDir); }
        if (!roots.some(root => contains(root, candidate))) { throw new Error(t('Studio Control can only access the registered workspace folders.')); }
      }
      assertAvailable();
      return candidate;
    };
    const keys: Record<string, string[]> = {
      ...storeOperations,
      'studio.configurations.get': ['storage', 'projectDir', 'projectId', 'entryId', 'target', 'id', 'export', 'preview', 'includeModelCatalog'],
      'studio.configurations.manage': ['storage', 'projectDir', 'projectId', 'entryId', 'target', 'call'],
      'studio.configurations.open': ['storage', 'projectDir', 'projectId', 'entryId', 'target'],
      'studio.state.get': [], 'studio.entries.get': ['projectDir'], 'studio.project.import': ['projectDir', 'projectId'], 'studio.file.open': ['filePath', 'line', 'column'],
      'studio.project.create': ['templateId', 'name', 'parentDirectory'],
      'studio.diagnostics.get': ['filePath'], 'studio.theme.set': ['theme'],
      'studio.kanban.diagnostics': ['projectDir', 'entryId', 'call'],
      'studio.terminal.open': ['cwd'], 'studio.view.show': ['view'],
    };
    if (!Object.hasOwn(keys, operation) || Object.keys(input).some(key => !keys[operation].includes(key))) {
      throw new Error(t('Unsupported Studio Control operation or parameters.'));
    }
    if (Object.hasOwn(storeOperations, operation)) {
      const check = () => { requestSignal.throwIfAborted(); assertAvailable(); };
      check();
      const value = await executeStoreControl(services?.store, operation, input, {
        signal: requestSignal, policy: permissionPolicy, check,
        resolve: async path => {
          const directory = await allowedPath(path);
          if (!(await stat(directory)).isDirectory()) throw new Error(t('Studio Control requires a directory.'));
          check();
          return directory;
        },
      });
      check();
      return value;
    }
    const requiredString = (key: string): string => {
      if (typeof input[key] !== 'string' || !input[key].trim()) { throw new Error(t('Invalid Studio Control parameter: {0}', key)); }
      return input[key].trim();
    };
    const optionalString = (key: string): string | undefined => input[key] === undefined ? undefined : requiredString(key);
    // With no project argument inspect the running aggregate. Explicit paths are relative to the coding workspace.
    const projectDirectory = () => allowedPath(optionalString('projectDir') ?? assistant.workdir);
    const position = (key: string): number | undefined => {
      if (input[key] === undefined) { return undefined; }
      if (!Number.isSafeInteger(input[key]) || (input[key] as number) < 1) { throw new Error(t('Invalid Studio Control parameter: {0}', key)); }
      return input[key] as number;
    };
    switch (operation) {
      case 'studio.kanban.diagnostics': {
        const directory = await projectDirectory();
        await allowedPath(path.join(directory, 'steamharness.json'));
        const declaration = await readProjectDeclarationFromDirectory(directory);
        const entry = selectProjectEntry(declaration, requiredString('entryId'));
        if (entry.type !== 'kanban') throw new Error(t('Select a Kanban entry to read runtime diagnostics.'));
        await allowedPath(path.resolve(directory, entry.root));
        if (!services?.kanban) throw new Error(t('Kanban runtime diagnostics are unavailable.'));
        assertAvailable();
        const value = await services.kanban({ projectDir: directory, projectId: declaration.projectId, entryId: entry.entryId,
          ...(input.call === undefined ? {} : { call: input.call }) }, signal);
        assertAvailable();
        return value;
      }
      case 'studio.configurations.get': case 'studio.configurations.manage': case 'studio.configurations.open': {
        if (!['local','server'].includes(requiredString('storage'))) throw new Error(t('Invalid configuration storage.'));
        const reading = operation === 'studio.configurations.get';
        if (operation === 'studio.configurations.manage' && permissionPolicy === 'read-only') throw new Error(t('Read-only mode does not allow configuration changes.'));
        const requestedTarget=optionalString('target');
        if(input.storage==='local'&&requestedTarget!==undefined)throw new Error(t('Use target only for Server configurations.'));
        if(input.preview!==undefined&&typeof input.preview!=='boolean'||input.preview===true&&input.export===true)throw new Error(t('Invalid configuration action.'));
        if(input.export!==undefined&&typeof input.export!=='boolean')throw new Error(t('Invalid configuration action.'));
        if (input.includeModelCatalog !== undefined && (typeof input.includeModelCatalog !== 'boolean'
          || input.includeModelCatalog && (input.export === true || input.preview === true))) throw new Error(t('Invalid configuration action.'));
        const entryId = requiredString('entryId');
        if (!/^[a-z][a-z0-9_-]{0,63}$/.test(entryId)) throw new Error(t('Invalid project entry identifier.'));
        const target: Record<string,unknown> = {storage:input.storage,entryId,...(requestedTarget?{target:requestedTarget}:{})};
        if(input.storage==='local') {
          if(input.projectId!==undefined) throw new Error(t('Use projectDir for local configurations.'));
          const directory=await allowedPath(requiredString('projectDir'), assistant.workdir);
          if(!(await stat(directory)).isDirectory())throw new Error(t('Studio Control requires a directory.'));
          await allowedPath(path.join(directory,'steamharness.json'));
          try { await allowedPath(path.join(directory,'configuration.json')); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          const manifest=await readProjectDocument(vscode.Uri.file(directory));
          if(!projectId((manifest as {id?:unknown}|null)?.id))throw new Error(t('Studio Control requires a Workflow project directory.'));
          selectProjectEntry(await readProjectDeclarationFromDirectory(directory), entryId);
          target.projectDir=directory;
        } else {
          if(input.projectDir!==undefined)throw new Error(t('Use projectId for Server configurations.'));
          target.target=requiredString('target');
          const id=requiredString('projectId').toLowerCase();
          if(!projectId(id))throw new Error(t('Invalid project identifier.'));
          if(permissionPolicy!=='auto') {
            const allowed=new Set<string>();
            for(const root of assistant.roots) {
              const manifest=await readProjectDocument(vscode.Uri.file(root.folderPath));
              const own=projectId((manifest as {id?:unknown}|null)?.id);if(own)allowed.add(own.toLowerCase());
            }
            if(!allowed.has(id))throw new Error(t('Server project must belong to the registered workspace.'));
          }
          target.projectId=id;
        }
        assertAvailable();
        if(!services)throw new Error(t('Project configurations are unavailable.'));
        if(operation==='studio.configurations.open')return services.configuration({...target,open:true},signal);
        const call=reading?{action:input.preview===true?'publication.preview':input.export===true?'export':'get',id:optionalString('id')}:input.call;
        if(!call||typeof call!=='object'||Array.isArray(call))throw new Error(t('Invalid configuration action.'));
        if(!reading) {
          const action=(call as Record<string,unknown>).action,revision=(call as Record<string,unknown>).revision;
          if(['get','export'].includes(String(action)))throw new Error(t('Use the configuration query tool for reads.'));
          if(!['create','duplicate','rename','save','select','delete','field.save','field.delete','import','publication.save','publication.preview'].includes(String(action)) || !Number.isSafeInteger(revision) || Number(revision)<0)throw new Error(t('Invalid configuration action.'));
        }
        const state = await services.configuration({...target,call},signal);
        if (input.includeModelCatalog !== true || !state || typeof state !== 'object' || !('fields' in state)
          || !Array.isArray(state.fields) || !state.fields.some(field => field?.name === AGENT_MODELS_CONFIGURATION_KEY && field.control === 'ai-models')) return state;
        assertAvailable();
        const catalog = await services.systemModelCatalog?.(signal).catch(() => undefined);
        assertAvailable();
        // Copy only references. The account provider and request credentials remain in the host.
        const entries = (catalog?.entries ?? []).map(({ id, name, models }) => ({ id, name, models: models.map(({ id, name }) => ({ id, name })) }));
        const preferred = catalog?.defaultModel;
        const defaultModel = preferred && entries.some(entry => entry.id === preferred.credentialId && entry.models.some(model => model.id === preferred.model))
          ? { credentialId: preferred.credentialId, model: preferred.model } : undefined;
        return { ...state, systemModelCatalog: { entries, unavailable: !catalog || catalog.unavailable === true, ...(defaultModel ? { defaultModel } : {}) } };
      }

      case 'studio.state.get': {
        let activeEditor: unknown = null;
        const editor = vscode.window.activeTextEditor;
        if (editor?.document.uri.scheme === 'file') {
          try {
            const filePath = await allowedPath(editor.document.uri.fsPath);
            activeEditor = { filePath, languageId: editor.document.languageId, dirty: editor.document.isDirty,
              line: editor.selection.active.line + 1, column: editor.selection.active.character + 1 };
          } catch { /* An editor outside this assistant's scope is not exposed. */ }
        }
        // A missing template bundle must not disable state queries or imports of existing projects.
        const projectCreation = creation && { parentDirectory: creation.parentDirectory, templates: await starters().catch(() => []) };
        assertAvailable();
        return { appName: vscode.env.appName, vscodeVersion: vscode.version, language: vscode.env.language,
          ...(projectCreation && { projectCreation }),
          workdir, folders: assistant.roots, activeEditor, permissionPolicy, pathAccess: permissionPolicy === 'auto' ? 'all' : 'workspace',
          theme: vscode.workspace.getConfiguration('workbench').get<string>('colorTheme'),
          themes: installedThemes(), views: Object.keys(views), operations };
      }
      case 'studio.project.create': {
        if (permissionPolicy === 'read-only') throw new Error(t('Read-only mode does not allow project creation.'));
        if (!creation) throw new Error(t('No project templates are available.'));
        const templateId = requiredString('templateId'), name = requiredString('name');
        const parent = optionalString('parentDirectory') ?? creation.parentDirectory;
        if (!path.isAbsolute(parent)) throw new Error(t('Choose an existing parent folder.'));
        if (!(await starters()).some(template => template.id === templateId)) throw new Error(t('Choose a starter template for the new project.'));
        // Only Studio's default parent may be missing. Authorize its nearest existing ancestor before any mkdir.
        let ancestor = parent;
        if (parent === creation.parentDirectory) {
          while (path.dirname(ancestor) !== ancestor) {
            try { await lstat(ancestor); break; }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            ancestor = path.dirname(ancestor);
          }
        }
        const resolved = await allowedPath(ancestor);
        const privatePath = (directory: string) => path.resolve(directory).split(path.sep).some(part => part.toLowerCase() === '.steamharness')
          || !!managedProjectDir && contains(managedProjectDir, directory);
        if (privatePath(parent) || privatePath(resolved)) throw new Error(t('Choose a project folder outside SteamHarness private storage.'));
        requestSignal.throwIfAborted(); assertAvailable();
        const project = await creation.create({ templateId, name, parentDirectory: ancestor === parent ? resolved : parent }, requestSignal);
        requestSignal.throwIfAborted(); assertAvailable();
        return { created: true, templateId, projectId: project.id, projectDir: project.directory, projectType: project.projectType, entryFile: project.entryFile };
      }
      case 'studio.project.import':
      case 'studio.entries.get': {
        const importing = operation === 'studio.project.import';
        if (importing && permissionPolicy === 'read-only') throw new Error(t('Read-only mode does not allow project imports.'));
        const directory = await (importing ? allowedPath(requiredString('projectDir')) : projectDirectory());
        if (!(await stat(directory)).isDirectory()) { throw new Error(t('Studio Control requires a directory.')); }
        await allowedPath(path.join(directory, 'steamharness.json'));
        const aggregate = await readProjectDeclarationFromDirectory(directory);
        const id = aggregate.projectId;
        assertAvailable();
        const result = { projectId: id, projectDir: directory, entries: aggregate.entries, defaultEntry: aggregate.defaultEntry };
        if (!importing) return result;
        const doc = await readProjectDocument(vscode.Uri.file(directory)) as Record<string, unknown>;
        if (projectId(requiredString('projectId')) !== id || doc.storeInstall !== undefined || doc.builtinRelease !== undefined || doc.distribution !== undefined
          || doc.id !== undefined && projectId(doc.id) !== id
          || (managedProjectDir && ['builds', 'entries', 'workspaces'].some(folder => contains(path.join(managedProjectDir, folder), directory)))) {
          throw new Error(t('Select a matching local source project to import.'));
        }
        const uri = vscode.Uri.file(directory).toString(), name = aggregate.name;
        await updateProjectHistory(context, history => {
          requestSignal.throwIfAborted(); assertAvailable();
          if (history.imported.some(row => row.uri === uri && row.storeRelease)) throw new Error(t('Select a matching local source project to import.'));
          return { imported: rememberImportedProjects(history.imported, [{ uri, id, name }]),
            recent: rememberProjects(history.recent, [{ uri, label: name, kind: 'folder', lastOpened: Date.now() }], 50) };
        });
        assertAvailable();
        if (!readProjectHistory(context).imported.some(row => row.uri === uri && row.id === id)) throw new Error(t('The project entry has changed or is no longer available.'));
        await vscode.commands.executeCommand('studio.refreshProjects');
        requestSignal.throwIfAborted(); assertAvailable();
        return { ...result, imported: true };
      }
      case 'studio.file.open': {
        const line = position('line'), column = position('column');
        const filename = await allowedPath(requiredString('filePath'));
        if (!(await stat(filename)).isFile()) { throw new Error(t('Studio Control requires a file.')); }
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filename));
        assertAvailable();
        const target = line !== undefined || column !== undefined
          ? document.validatePosition(new vscode.Position((line ?? 1) - 1, (column ?? 1) - 1)) : undefined;
        const editor = await vscode.window.showTextDocument(document, { preview: false,
          ...(target ? { selection: new vscode.Range(target, target) } : {}) });
        return { filePath: filename, line: editor.selection.active.line + 1, column: editor.selection.active.character + 1 };
      }
      case 'studio.diagnostics.get': {
        const requested = optionalString('filePath');
        const filename = requested === undefined ? undefined : await allowedPath(requested);
        const all = vscode.languages.getDiagnostics();
        const diagnostics = [];
        let total = 0;
        for (const [uri, entries] of all) {
          if (uri.scheme !== 'file') { continue; }
          let filePath: string;
          try { filePath = await allowedPath(uri.fsPath); } catch { continue; }
          if (filename !== undefined && filePath !== filename) { continue; }
          total += entries.length;
          for (const entry of entries.slice(0, Math.max(0, 200 - diagnostics.length))) {
            diagnostics.push({ filePath, message: entry.message.slice(0, 4_000), source: entry.source, code: entry.code,
              severity: ['error', 'warning', 'information', 'hint'][entry.severity],
              line: entry.range.start.line + 1, column: entry.range.start.character + 1,
              endLine: entry.range.end.line + 1, endColumn: entry.range.end.character + 1 });
          }
        }
        assertAvailable();
        return { diagnostics, total, truncated: total > diagnostics.length };
      }
      case 'studio.theme.set': {
        const theme = requiredString('theme');
        if (!installedThemes().includes(theme)) { throw new Error(t('Studio Control requires an installed color theme.')); }
        const update = async (configuration: vscode.WorkspaceConfiguration, key: string, value: unknown): Promise<void> => {
          assertAvailable();
          const target = configuration.inspect(key)?.workspaceValue === undefined
            ? vscode.ConfigurationTarget.Global : vscode.ConfigurationTarget.Workspace;
          await configuration.update(key, value, target);
        };
        await update(vscode.workspace.getConfiguration('workbench'), 'colorTheme', theme);
        const window = vscode.workspace.getConfiguration('window');
        for (const key of ['autoDetectColorScheme', 'autoDetectHighContrast']) {
          if (window.get<boolean>(key)) { await update(window, key, false); }
        }
        assertAvailable();
        return { theme, mode: 'manual' };
      }
      case 'studio.terminal.open': {
        const cwd = await allowedPath(optionalString('cwd') ?? '.');
        if (!(await stat(cwd)).isDirectory()) { throw new Error(t('Studio Control requires a directory.')); }
        assertAvailable();
        const terminal = vscode.window.createTerminal({ name: t('Studio terminal'), cwd });
        terminal.show(true);
        return { name: terminal.name, cwd };
      }
      case 'studio.view.show': {
        const view = requiredString('view');
        if (!Object.hasOwn(views, view)) { throw new Error(t('Unsupported Studio Control view.')); }
        await vscode.commands.executeCommand(views[view]);
        return { view };
      }
    }
  };
}
