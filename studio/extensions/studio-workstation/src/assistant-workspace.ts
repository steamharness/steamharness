import type { AssistantWorkspaceFolder, Project } from './workflow-types';

export const DEVELOPER_ASSISTANT_PROJECT_ID = 'a3aca697-b086-459b-84e4-d357ad2d9fb2';

/** Keep newly created sources available to this assistant host across library refreshes. */
export function assistantResourceProjects(initial: string[] = []) {
  const created = new Set<string>();
  let registered = initial;
  let publish: ((projects: string[]) => void) | undefined;
  const refresh = () => publish?.([...new Set([...registered, ...created])]);
  return {
    created(directory: string) { created.add(directory); refresh(); },
    bind(update: (projects: string[]) => void) {
      publish = update;
      if (created.size) refresh();
      return (projects: string[]) => { registered = projects; refresh(); };
    },
  };
}

const assistantTools = new Set(['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls', 'skill', 'bot_credentials_request', 'bot_credentials_use',
  'workflow-ui_present_card',
  'workflow-studio_search_store_projects', 'workflow-studio_get_store_project', 'workflow-studio_get_store_status',
  'workflow-studio_download_store_project', 'workflow-studio_update_store_project', 'workflow-studio_publish_store_project',
  'workflow-studio_studio_state', 'workflow-studio_get_entries', 'workflow-studio_create_local_project', 'workflow-studio_import_local_project', 'workflow-studio_get_diagnostics', 'workflow-studio_get_kanban_diagnostics', 'workflow-studio_open_file',
  'workflow-studio_set_theme', 'workflow-studio_open_terminal', 'workflow-studio_show_view']);

export function createAssistantProject(
  template: Project, target: AssistantWorkspaceFolder, folders: AssistantWorkspaceFolder[],
): Project {
  const roots = [target, ...folders.filter((folder) => folder.uri !== target.uri)];
  return { ...template, uri: `studio-assistant:${encodeURIComponent(target.folderPath)}`,
    assistant: { ...template.assistant, workdir: target.folderPath, roots }, requiresLogin: false,
    fields: template.fields.map((field) => ({ ...field })),
    tools: template.tools?.filter((tool) => assistantTools.has(tool.name)),
  };
}

export function assistantWorkspaceAvailable(
  assistant: NonNullable<Project['assistant']>, folders: AssistantWorkspaceFolder[],
): boolean {
  return assistant.roots.some(root => root.folderPath === assistant.workdir)
    && assistant.roots.every(root => folders.some(folder => folder.uri === root.uri && folder.folderPath === root.folderPath));
}

export function assistantWorkspaceManifest(assistant: NonNullable<Project['assistant']>) {
  const primary = assistant.roots.find((folder) => folder.folderPath === assistant.workdir);
  if (!primary) { throw new Error('steamharness assistant working directory is not an opened workspace folder.'); }
  return { schemaVersion: 2, primaryTarget: { kind: 'folder', folderId: primary.uri }, warnings: [],
    roots: assistant.roots.map((folder) => ({ target: { kind: 'folder', folderId: folder.uri },
      name: folder.name, rootPath: folder.folderPath,
      role: folder === primary ? 'primary' : 'linked', depth: folder === primary ? 0 : 1,
    })),
  };
}
