import { t } from '../localization';
import { sessionRunning, type ConversationSession } from '../workflow-types';
import { iconHtml } from './ui';


export const runStatusLabels: Record<string, string> = {
  running: t('Running'), waiting_for_input: t('Waiting for input'), success: t('Completed'), failed: t('Failed'),
  aborted: t('Stopped'), timed_out: t('Timed out'), interrupted: t('Interrupted'),
};
export function conversationHistoryStatus(session: ConversationSession): string | undefined {
  if (session.messages.some(message => message.pendingInput)) return 'waiting_for_input';
  if (sessionRunning(session)) return 'running';
  const context = session.agent?.contexts.find(context => context.conversationId === (session.agentConversationId ?? session.agent?.conversationId));
  if (context?.backgroundCount ?? session.agent?.backgroundCount) return 'background';
  return session.messages.at(-1)?.status;
}

export function updateRunningCount(root: HTMLElement, count: number, label: string): void {
  root.hidden = count === 0;
  root.title = root.ariaLabel = label;
  root.setAttribute('role', 'img');
  if (!root.childNodes.length) {
    root.innerHTML = iconHtml('loading');
    root.append(document.createElement('span'));
  }
  const value = root.lastElementChild!;
  if (value.textContent !== String(count)) { value.textContent = String(count); }
}

export function updateConversationRunningCount(root: HTMLElement, sessions: ConversationSession[]): void {
  const count = sessions.filter(sessionRunning).length;
  updateRunningCount(root, count, t('Running conversations: {0}', count));
}
