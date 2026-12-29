import * as vscode from 'vscode';
import { t } from './localization';
import type { WebSession } from './workflow-cli-types';
import type { GitAction } from '../../../../cli/src/web/bot-git-types';

function label(action: GitAction) {
  switch (action) {
    case 'fetch': return t('Fetch changes');
    case 'pull': return t('Pull changes');
    case 'push': return t('Push commits');
    case 'publish': return t('Publish branch');
    case 'sync': return t('Sync changes');
  }
}

/** The frame can request a confirmation. Only this trusted handler can send the confirmed command. */
export function bindWorkbenchGit(session: WebSession, entryId: string, webview: vscode.Webview, active: () => boolean) {
  let pending = false;
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  return async (message: { ticket: string; action: GitAction; requestId: string }) => {
    const { ticket, action, requestId } = message;
    if (!uuid.test(requestId) || !uuid.test(ticket) || !['fetch', 'pull', 'push', 'publish', 'sync'].includes(action)) return;
    const reply = (status: 'done' | 'cancelled' | 'failed') =>
      webview.postMessage({ type: 'workflow-host', gitResult: { requestId, status } });
    if (pending || !active() || !session.gitCommand || !vscode.workspace.isTrusted) { await reply('failed'); return; }
    pending = true;
    try {
      const plan = await session.gitCommand(entryId, { ticket, action }) as Record<string, unknown> | undefined;
      if (!plan || !active()) { await reply('failed'); return; }
      const fields = [plan.directory, plan.branch, plan.head, plan.remote, plan.target];
      if (fields.some(value => typeof value !== 'string' || !value || value.length > 4096 || /[\0\r\n\u202a-\u202e\u2066-\u2069]/.test(value))) {
        await reply('failed'); return;
      }
      const confirm = label(action);
      const detail = [String(plan.directory), String(plan.remote),
        t('Local branch {0} at {1}', plan.branch, String(plan.head).slice(0, 10)), t('Remote branch {0}', plan.target),
        action === 'sync' ? t('Fetch and fast-forward, then push local commits. Uncommitted files stay local.') : undefined,
      ].filter(Boolean).join('\n');
      if (await vscode.window.showWarningMessage(t('Git · {0}', confirm), { modal: true, detail }, confirm) !== confirm
        || !active() || !vscode.workspace.isTrusted) {
        await reply('cancelled'); return;
      }
      const result = await session.gitCommand?.(entryId, { ticket, action, confirmed: true }) as { ok?: boolean } | undefined;
      await reply(result?.ok === true ? 'done' : 'failed');
    } catch { await reply('failed'); }
    finally { pending = false; }
  };
}
