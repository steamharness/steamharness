import type * as VSCode from 'vscode';
import type { TargetInput } from './bot-management-target';
import type { ChatSummary } from './bot-chat-history';
import { t } from './localization';
import { remoteProjectIdPattern, requestRemotePreview, requestRemoteProject } from './remote-project-api.mjs';
import { remoteProjectFrame } from './remote-project-frame';
import type { AccountController } from './workflow-auth';
import type { ProjectKind } from './workflow-types';

type Target = TargetInput & { owner: string | null; conversationId?: string; explicitConversation?: boolean };
type Account = Pick<AccountController, 'getConnection' | 'workspace' | 'onDidChange'>;

// Workbench targets are untrusted renderer input. Never derive a server, actor or file path from the URI.
function resolveTarget(account: Account, kind: ProjectKind, target: Target) {
  const connection = account.getConnection(), workspace = account.workspace();
  if (!connection || !workspace || workspace.owner === 'local' || workspace.owner !== target?.owner) return;
  const { uri, projectId, entryId } = target;
  if (!projectId || !remoteProjectIdPattern.test(projectId) || !entryId || !/^[a-z][a-z0-9_-]{0,63}$/u.test(entryId)) return;
  const project = workspace.readRemoteProjects().find(item => item.id === projectId && item.link === uri
    && item.entries?.some(entry => entry.entryId === entryId && entry.type === kind));
  if (!project) return;
  const current = () => {
    const active = account.getConnection();
    return active?.serverUrl === connection.serverUrl && active.accessToken === connection.accessToken
      && account.workspace()?.owner === workspace.owner && workspace.readRemoteProjects().some(item => item.id === projectId
        && item.link === uri && item.entries?.some(entry => entry.entryId === entryId && entry.type === kind));
  };
  return { connection, project, entryId, current };
}

export function remoteWorkbench(vscode: typeof VSCode, account: Account, theme: () => 'light' | 'dark') {
  // The relay has two independent history slots per project and actor. Do not
  // let a multi-entry restore repeatedly starve the entries at the end of the list.
  const reads = new Map<string, { active: number; waiting: (() => void)[] }>();
  const list = async (kind: ProjectKind, input: Target) => {
    const target = resolveTarget(account, kind, input);
    if (!target) return;
    const { connection, project, entryId, current } = target;
    const key = JSON.stringify([input.owner, project.id]);
    const queue = reads.get(key) ?? { active: 0, waiting: [] };
    reads.set(key, queue);
    const queued = queue.active >= 2;
    if (queued) await new Promise<void>(resume => queue.waiting.push(resume));
    else queue.active++;
    try {
      if (queued && !current()) return;
      const tasks = await requestRemoteProject<ChatSummary[]>(connection, `/${project.id}/workbench/${entryId}`, undefined, AbortSignal.timeout(15000));
      if (!current() || !Array.isArray(tasks)) return;
      // Only presentation fields may enter the local history, even when connected to a custom server.
      const sessions = tasks.flatMap(task => {
        if (typeof task?.id !== 'string' || !remoteProjectIdPattern.test(task.id) || typeof task.title !== 'string') return [];
        const { id, title, pinnedAt, updatedAt, status, createdAt, endedAt, activeSince, durationMs, messageCount } = task;
        return [{ id, title: title.slice(0, 512), im: task.im === true, pinnedAt, updatedAt, status, createdAt, endedAt, activeSince, durationMs, messageCount }];
      });
      sessions.sort((a, b) => b.pinnedAt - a.pinnedAt || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
      return { sessions };
    } catch (error) {
      if (!current()) return;
      const { status } = error as { status?: number };
      const retryable = status === undefined || status === 408 || status === 429 || status >= 500;
      return { unavailable: true, retryable, offline: status === 503, sessions: [] };
    } finally {
      const resume = queue.waiting.shift();
      if (resume) resume();
      else if (--queue.active === 0) reads.delete(key);
    }
  };
  const mount = async (kind: ProjectKind, input: Target, view: VSCode.WebviewView, signal: AbortSignal, fail: () => void) => {
    const target = resolveTarget(account, kind, input);
    if (!target) return false;
    const { connection, project, entryId, current } = target;
    const url = await requestRemotePreview(connection, project.id, t('Invalid remote project session.'),
      AbortSignal.any([signal, AbortSignal.timeout(12000)]), { kind, entryId, taskId: input.conversationId, explicit: input.explicitConversation });
    if (signal.aborted || !current()) return false;
    const listeners = [
      account.onDidChange(() => { if (!current()) fail(); }),
      vscode.window.onDidChangeActiveColorTheme(() => {
        if (current()) void view.webview.postMessage({ type: 'workflow-host', theme: theme() });
      }),
    ];
    signal.addEventListener('abort', () => { for (const listener of listeners) listener.dispose(); }, { once: true });
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.html = remoteProjectFrame(url, project.name, vscode.env.language, theme(),
      { active: false, left: 0, right: 0, height: 0, revision: 0 }, globalThis.crypto.randomUUID().replace(/-/g, ''), kind);
    return true;
  };
  return { list, mount };
}
