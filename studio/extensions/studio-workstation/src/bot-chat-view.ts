import * as vscode from 'vscode';
import { t } from './localization';
import type { AssistantConversation } from './assistant-view';
import type { Launcher } from './workflow-cli-types';
import type { Project, ProjectKind } from './workflow-types';
import { projectConversationId } from './workflow-webview';

export type BotChatPreview = (target: { kind: 'file'; uri: vscode.Uri; line?: number; column?: number; view?: string }
  | { kind: 'browser'; url: string } | { kind: 'panel' | 'project' } | {kind:'workbench';target:import('./entry-navigation').EntryNavigation}) => Promise<vscode.ViewColumn>;
type Mount = (project: Project, view: vscode.WebviewView, signal: AbortSignal, conversationId?: string, create?: boolean, preview?: BotChatPreview, explicitConversation?: boolean) => Promise<AssistantConversation>;

export class ChatUpgradeRequired extends Error {}

const workbenches = {
  bot: { runtime: 'botChats', view: 'studio.launchpadBotChat', list: 'studio.internalListBotChats', failed: 'studio.internalBotChatFailed', preview: 'studio.internalBotChatPreview' },
  workflow: { runtime: 'workflowWorkbench', view: 'studio.launchpadProjectRuns', list: 'studio.internalListProjectRuns', failed: 'studio.internalProjectRunFailed', preview: 'studio.internalProjectRunPreview' },
  kanban: { runtime: 'kanbanWorkbench', view: 'studio.launchpadKanban', list: 'studio.internalListKanbanBoards', failed: 'studio.internalKanbanFailed', preview: 'studio.internalKanbanPreview' },
} as const;

export function registerBotChatView(launcher: Launcher, mount: Mount, kind: ProjectKind = 'bot', remote?: ReturnType<typeof import('./remote-workbench').remoteWorkbench>): vscode.Disposable {
  const config = workbenches[kind];
  const runtime = launcher[config.runtime]!;
  return vscode.Disposable.from(vscode.commands.registerCommand(config.list, runtime.list),
    ...(kind === 'bot' && runtime.search ? [vscode.commands.registerCommand('studio.internalSearchBotChats', runtime.search)] : []),
    vscode.window.registerWebviewViewProvider(config.view, {
      async resolveWebviewView(view, context, token) {
        const input = context.state as Parameters<typeof runtime.resolve>[0] & { request: string; conversationId?: string; create?: boolean; explicitConversation?: boolean };
        if (!projectConversationId(input?.request)) return;
        const lifetime = new AbortController();
        let running: AssistantConversation | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stop = () => {
          if (lifetime.signal.aborted) return;
          lifetime.abort(); clearTimeout(timer);
          subscription.dispose(); cancelled.dispose();
          void running?.dispose();
        };
        const fail = (reason: string) => {
          if (lifetime.signal.aborted) return;
          stop();
          void Promise.resolve(vscode.commands.executeCommand(config.failed, input.request, reason)).catch(() => undefined);
        };
        const subscription = view.onDidDispose(stop);
        const cancelled = token.onCancellationRequested(stop);
        try {
          if (token.isCancellationRequested) { stop(); return; }
          if (input.conversationId !== undefined && !projectConversationId(input.conversationId)) { fail('missing'); return; }
          if (typeof input.uri === 'string' && /^https?:\/\//u.test(input.uri)) {
            if (!await remote?.mount(kind, input, view, lifetime.signal, () => fail('missing'))) fail('missing');
            return;
          }
          const target = await runtime.resolve(input, launcher.inspect, lifetime.signal);
          if (!target || target.project.projectType !== kind || lifetime.signal.aborted) { fail('missing'); return; }
          const preview: BotChatPreview = async resource => {
            if (lifetime.signal.aborted || !view.visible) throw new Error(t('Unable to open the resource.'));
            const column = await vscode.commands.executeCommand<number | 'cancelled'>(config.preview, input.request, resource);
            if (column === 'cancelled' || resource.kind === 'project' && !view.visible) {
              throw new DOMException('Navigation cancelled.', 'AbortError');
            }
            if (!column || lifetime.signal.aborted || resource.kind!=='workbench' && !view.visible) throw new Error(t('Unable to open the resource.'));
            return column;
          };
          running = await mount(target.project, view, lifetime.signal, kind === 'bot' ? input.conversationId : undefined, kind === 'bot' && input.create === true && !input.conversationId, preview, input.explicitConversation);
          if (lifetime.signal.aborted) { await running.dispose(); return; }
          void running.closed.then(() => fail('closed'));
          const recheck = async () => {
            if (!await target.check().catch(() => false)) { fail('missing'); return; }
            if (!lifetime.signal.aborted) timer = setTimeout(recheck, 4000);
          };
          await recheck();
        } catch (error) { fail(error instanceof ChatUpgradeRequired ? 'upgrade' : 'failed'); }
      },
    }, { webviewOptions: { retainContextWhenHidden: true } }));
}
