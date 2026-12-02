import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import type { AccountSessions } from './account-sessions-node';
import { normalizeProjectServerUrl } from './workflow-auth-client';

const digest = (parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/** A display namespace, never an authenticated workspace or a connection. */
export function libraryPreviewScope(channel: string, platform: boolean, server: string, encoded?: string, now = Date.now()) {
  const url = normalizeProjectServerUrl(server);
  let owner = 'local', expiresAt: number | undefined;
  if (platform && encoded !== undefined) {
    try {
      const session = JSON.parse(encoded);
      if (normalizeProjectServerUrl(session.serverUrl) !== url || typeof session.accessToken !== 'string' || !session.accessToken ||
        typeof session.user?.userId !== 'string' || !session.user.userId) return;
      if (session.expiresAt !== undefined) {
        expiresAt = Date.parse(session.expiresAt);
        if (!Number.isFinite(expiresAt) || expiresAt <= now) return;
      }
      owner = digest([url, session.user.userId]);
    } catch { return; }
  }
  return { key: digest([channel, platform ? url : 'offline', owner]), owner, expiresAt };
}

export function registerDesktopLibraryPreview(context: vscode.ExtensionContext, channel: string, platform: boolean, server: string, sessions?: AccountSessions): void {
  const key = `studio.project.account.${channel}`;
  let revision = 0, timer: ReturnType<typeof setTimeout> | undefined;
  let current: ReturnType<typeof libraryPreviewScope>;
  const read = async () => {
    const request = ++revision;
    let next: typeof current;
    try { next = (!platform || sessions) ? libraryPreviewScope(channel, platform, server, await sessions?.get(key)) : undefined; }
    catch { /* Unreadable local identity is not a signed-out profile. */ }
    if (request !== revision) return current;
    current = next;
    clearTimeout(timer);
    if (next?.expiresAt) timer = setTimeout(() => void read(), Math.min(2_147_483_647, Math.max(1, next.expiresAt - Date.now())));
    void vscode.commands.executeCommand('studio.internalSetLibraryPreviewScope', next ?? null).then(undefined, () => undefined);
    return next;
  };
  context.subscriptions.push(vscode.commands.registerCommand('studio.internalGetLibraryPreviewScope', read),
    { dispose() { ++revision; clearTimeout(timer); } });
  if (sessions) context.subscriptions.push(sessions.onDidChange(event => { if (event.key === key) void read(); }));
  void read();
}
