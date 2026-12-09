import * as vscode from 'vscode';
import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
import { t } from './localization';
import { AuthError } from './workflow-auth-client';
import type { ProjectServerClient, ServerProject, ServerProjectVersion } from './steamharness-server-projects';

type Item = vscode.QuickPickItem & ({ project: ServerProject } | { version: ServerProjectVersion } | { retry: true } | { signIn: true });
interface DownloadSelection { project: ServerProject; version: string }

/** Keep the native picker and its busy indicator visible while each page is fetched. */
export function pickProjectDownload(client: Pick<ProjectServerClient, 'projects' | 'versions'>, directory: string | undefined, signal: AbortSignal): Promise<DownloadSelection | 'sign-in' | undefined> {
  signal.throwIfAborted();
  const picker = vscode.window.createQuickPick<Item>();
  picker.totalSteps = 2; picker.ignoreFocusOut = true; picker.matchOnDescription = true;
  return new Promise((resolve, reject) => {
    let current: ServerProject | undefined, read: AbortController | undefined, closed = false;
    const listeners: vscode.Disposable[] = [];
    const finish = (selection?: DownloadSelection | 'sign-in', error?: unknown) => {
      if (closed) return;
      closed = true; read?.abort(); signal.removeEventListener('abort', abort);
      for (const listener of listeners) listener.dispose();
      picker.dispose();
      if (error !== undefined) reject(error); else resolve(selection);
    };
    const abort = () => finish(undefined, signal.reason);
    const retry = (detail: string): Item => ({ label: t('Refresh list'), iconPath: new vscode.ThemeIcon('refresh'), detail, alwaysShow: true, retry: true });
    const load = async (project?: ServerProject) => {
      read?.abort(); const controller = read = new AbortController();
      current = project; picker.busy = true; picker.items = []; picker.value = '';
      picker.step = project ? 2 : 1; picker.buttons = project ? [vscode.QuickInputButtons.Back] : [];
      picker.title = project ? t('Download {0}', project.name) : t('Download Project');
      picker.placeholder = project ? t('Loading published versions...') : t('Loading downloadable projects...');
      try {
        const active = AbortSignal.any([signal, controller.signal]);
        let items: Item[], hint: string;
        if (!project) {
          const projects = await client.projects(active);
          const available = projects.filter(item => item.sourceDownload?.allowed && item.sourceDownload.available);
          items = available.map(item => ({ label: item.name, description: item.latest ?? '', detail: item.id,
            iconPath: vscode.Uri.parse(projectAvatarDataUrl(item.projectCard, item.entries[0]?.type ?? 'workflow')), project: item }));
          hint = items.length ? t('Choose a project to see its published versions.') : !projects.length ? t('No projects are visible to this account. Check the account or ask the project owner for access.')
            : projects.some(item => item.sourceDownload?.available || item.latest) ? t('No published projects can be downloaded by this account. Ask the project owner for download access.')
            : t('No projects have a published version yet. Ask the project owner to upload a version, then refresh.');
        } else {
          const result = await client.versions(project.id, active);
          if (result?.id !== project.id || !Array.isArray(result.versions) || result.versions.some(v => typeof v?.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(v.version))) throw new Error(t('The server returned an invalid response.'));
          items = result.versions.map(version => ({ label: version.version, description: version.latest ? t('Latest') : '', version }));
          hint = !items.length ? t('This project has no published versions. Go back or refresh after a version is published.')
            : directory ? t('Choose a version. A new folder will be saved under {0}.', directory) : t('Choose a version to download to a new folder.');
        }
        if (closed || controller !== read || active.aborted) return;
        picker.placeholder = hint; picker.items = items.length ? items : [retry(hint)];
      } catch (error) {
        if (closed || controller !== read || controller.signal.aborted || signal.aborted) return;
        const detail = t('Could not load the list: {0}', error instanceof Error ? error.message : String(error));
        picker.placeholder = detail;
        picker.items = error instanceof AuthError && error.status === 401
          ? [{ label: t('Sign In'), detail, iconPath: new vscode.ThemeIcon('sign-in'), alwaysShow: true, signIn: true }] : [retry(detail)];
      } finally { if (!closed && controller === read) picker.busy = false; }
    };
    listeners.push(picker.onDidHide(() => finish()), picker.onDidTriggerButton(button => { if (button === vscode.QuickInputButtons.Back) void load(); }),
      picker.onDidAccept(() => {
        const item = picker.selectedItems[0];
        if (picker.busy || !item || !picker.items.includes(item)) return;
        if ('signIn' in item) finish('sign-in');
        else if ('retry' in item) void load(current);
        else if ('project' in item) void load(item.project);
        else if (current) finish({ project: current, version: item.version.version });
      }));
    signal.addEventListener('abort', abort, { once: true });
    void load(); picker.show();
  });
}
