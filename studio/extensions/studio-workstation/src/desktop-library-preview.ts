import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import { generatedAvatarUrl } from '../../../../shared/avatar-fallback/index';
import type { AccountSessions } from './account-sessions-node';
import { normalizeProjectServerUrl } from './workflow-auth-client';

const digest = (parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

function toolbarAvatar(user: { userId: string; displayName?: string; email?: string; avatarUrl?: string }) {
  const label = user.displayName || user.email;
  const name = typeof label === 'string' ? Array.from(label.trim().slice(0, 4))[0] ?? '' : '';
  const src = user.avatarUrl;
  if (typeof src === 'string' && src.length <= 1024 * 1024 && /^data:image\/(?:png|jpe?g|webp|gif);base64,[a-z\d+/]+=*$/i.test(src)) {
    return { name, avatarUrl: src };
  }
  if (typeof src === 'string' && src.length <= 2048 && /^https?:\/\//i.test(src)) {
    try {
      const url = new URL(src);
      if (!url.username && !url.password && !url.search && !url.hash) return { name, avatarUrl: url.href };
    } catch { /* Fall back to the local account icon. */ }
  }
  return { name, avatarUrl: generatedAvatarUrl(user.userId) };
}

/** A display namespace, never an authenticated workspace or a connection. */
export function libraryPreviewScope(channel: string, platform: boolean, server: string, encoded?: string, now = Date.now()) {
  const url = normalizeProjectServerUrl(server);
  let owner = 'local', expiresAt: number | undefined;
  let avatar: ReturnType<typeof toolbarAvatar> | undefined;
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
      avatar = toolbarAvatar(session.user);
    } catch { return; }
  }
  return { key: digest([channel, platform ? url : 'offline', owner]), owner, expiresAt, avatar };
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
