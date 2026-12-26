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

// One document can only acknowledge its latest selection. Retire the previous
// listener before sending another request to an already opening tab.
const pending = new WeakMap<vscode.WebviewPanel, () => void>();

/** The wrapper loading is not a selection receipt. Trust only the destination webview. */
export function revealEntry(panel: vscode.WebviewPanel, target: EntryNavigation, loaded: boolean): Promise<void | 'cancelled'> {
  pending.get(panel)?.();
  return new Promise((resolve, reject) => {
    const listeners: vscode.Disposable[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let visible = panel.visible;
    let settled = false;
    const finish = (result: 'opened' | 'cancelled' | 'failed') => {
      if (settled) return;
      settled = true;
      pending.delete(panel);
      clearTimeout(timer);
      for (const listener of listeners.splice(0)) listener.dispose();
      if (result === 'failed') reject(new Error(t('Unable to open the resource.')));
      else resolve(result === 'cancelled' ? result : undefined);
    };
    const cancel = () => finish('cancelled');
    pending.set(panel, cancel);
    // Studio parks retained editor groups while Settings is in front. No visible
    // selection can be acknowledged there, so time only the foreground wait.
    const arm = () => {
      clearTimeout(timer);
      if (visible) timer = setTimeout(() => finish('failed'), 30000);
    };
    const send = (probe = false) => {
      const request = {
        type: 'workflow-host',
        entryNavigation: target,
        ...(probe ? { checkEntryVisibility: true } : {
          ...(target.runId && { showScheduledRun: target.runId }),
          ...(target.conversationId && { revealConversation: target.conversationId }),
        }),
      };
      void Promise.resolve(panel.webview.postMessage(request)).catch(() => {
        if (panel.visible) finish('failed');
      });
    };
    listeners.push(
      panel.onDidDispose(cancel),
      panel.onDidChangeViewState(() => {
        if (visible === panel.visible) return;
        visible = panel.visible;
        arm();
        // Ask the retained document to prove its current selection. Do not
        // navigate, select a different run, or replay any user action.
        if (visible && loaded) send(true);
      }),
      panel.webview.onDidReceiveMessage((message) => {
        if (message?.type === 'workflow-frame-ready') {
          loaded = true;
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
          finish('opened');
      })
    );
    arm();
    if (loaded) send();
  });
}
