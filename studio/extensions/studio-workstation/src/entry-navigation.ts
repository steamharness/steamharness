import type * as vscode from 'vscode';
import { t } from './localization';
import { projectConversationId } from './workflow-webview';

export interface EntryNavigation {
  requestId: string;
  projectId: string;
  entryId: string;
  runId?: string;
  conversationId?: string;
  turnId?: string;
  params?: Record<string, unknown>;
}

export function entryNavigation(message: EntryNavigation, kind: string): EntryNavigation {
  const { requestId, projectId, entryId, runId, conversationId, turnId, params } = message;
  if (
    !projectConversationId(requestId) ||
    (kind === 'bot' &&
      (!projectConversationId(conversationId) || (turnId !== undefined && !projectConversationId(turnId)))) ||
    (kind === 'workflow' && !projectConversationId(runId)) ||
    (kind !== 'bot' && (conversationId || turnId)) ||
    (kind !== 'workflow' && runId) ||
    (params !== undefined &&
      (kind !== 'kanban' ||
        !params ||
        typeof params !== 'object' ||
        Array.isArray(params) ||
        JSON.stringify(params).length > 16384))
  ) {
    throw new Error(t('Unable to open the resource.'));
  }
  return { requestId, projectId, entryId, runId, conversationId, turnId, params };
}

/** The wrapper loading is not a selection receipt. Trust only the destination webview. */
export function revealEntry(panel: vscode.WebviewPanel, target: EntryNavigation, loaded: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const listeners: vscode.Disposable[] = [];
    const finish = (ok = false) => {
      clearTimeout(timer);
      for (const listener of listeners.splice(0)) listener.dispose();
      if (ok) resolve();
      else reject(new Error(t('Unable to open the resource.')));
    };
    const timer = setTimeout(finish, 30000);
    const send = () =>
      void Promise.resolve(
        panel.webview.postMessage({
          type: 'workflow-host',
          entryNavigation: target,
          ...(target.runId && { showScheduledRun: target.runId }),
          ...(target.conversationId && { revealConversation: target.conversationId }),
        })
      ).catch(() => finish());
    listeners.push(
      panel.onDidDispose(() => finish()),
      panel.webview.onDidReceiveMessage((message) => {
        if (message?.type === 'workflow-frame-ready') {
          send();
          return;
        }
        if (
          message?.type === 'workflow-entry-ready' &&
          message.version === 1 &&
          message.requestId === target.requestId &&
          message.entryId === target.entryId &&
          message.projectId === target.projectId &&
          message.runId === target.runId &&
          message.conversationId === target.conversationId &&
          (!target.turnId || message.turnId === target.turnId) &&
          panel.visible
        )
          finish(true);
      })
    );
    if (loaded) send();
  });
}
