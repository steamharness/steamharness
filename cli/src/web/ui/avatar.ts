import { generatedAvatarUrl } from '@steamharness/avatar-fallback';
import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
import type { AccountState } from '../workflow-auth-client';
import { hostedAppearance, type AvatarProject } from './studio-project-appearance';
import { iconHtml } from './ui';
import { t } from '../localization';

const rendered = new WeakMap<HTMLElement, { src?: string }>();
let projectKey = '', projectSource = '';

export function accountAvatarUrl(account?: AccountState): string | undefined {
  if (!account?.user?.avatarUrl) { return generatedAvatarUrl(account?.user?.userId); }
  try {
    const url = new URL(account.user.avatarUrl, account.serverUrl ? `${account.serverUrl}/` : undefined);
    const imageData = /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(url.href) && url.href.length <= 1024 * 1024;
    if ((['http:', 'https:'].includes(url.protocol) || imageData) && !url.username && !url.password) { return url.href; }
  } catch { /* Missing or invalid account images use the account glyph. */ }
  return generatedAvatarUrl(account?.user?.userId);
}

function updateAvatar(root: HTMLElement, src?: string, fallbackIcon = 'account'): void {
  if (rendered.has(root) && rendered.get(root)!.src === src) { return; }
  const entry = { src }; rendered.set(root, entry);
  root.innerHTML = iconHtml(fallbackIcon);
  if (!src) { return; }
  const fallback = root.firstElementChild as HTMLElement;
  const image = document.createElement('img');
  image.alt = ''; image.hidden = true; image.referrerPolicy = 'no-referrer';
  image.addEventListener('load', () => {
    if (rendered.get(root) !== entry) { return; }
    image.hidden = false; fallback.hidden = true;
  });
  image.addEventListener('error', () => {
    if (rendered.get(root) !== entry) { return; }
    image.hidden = true; fallback.hidden = false;
  });
  root.append(image); image.src = src;
}

export function updateUserAvatar(root: HTMLElement, account?: AccountState): void {
  updateAvatar(root, accountAvatarUrl(account));
}

// Keep host presentation separate from account state used for project access.
let studioViewer: { signedIn: boolean; avatarUrl?: string } | undefined;
export function setStudioViewer(value: unknown): void {
  if (!value || typeof value !== 'object' || document.body.dataset.accountHost !== 'true' || document.body.dataset.remoteViewer === 'true') return;
  const { version, signedIn, avatarUrl } = value as Record<string, unknown>;
  if (version !== 1 || typeof signedIn !== 'boolean') return;
  if (signedIn && (typeof avatarUrl !== 'string' || avatarUrl.length > 1024 * 1024 ||
    !/^data:image\/(?:(?:png|jpe?g|gif|webp);base64,[a-z0-9+/]+=*|svg\+xml,%3Csvg%20[^\s]+)$/i.test(avatarUrl))) return;
  studioViewer = { signedIn, avatarUrl: signedIn ? avatarUrl as string : undefined };
  for (const avatar of document.querySelectorAll<HTMLElement>('.message-avatar.user-avatar')) updateConversationAvatar(avatar);
}

export function updateConversationAvatar(root: HTMLElement, account?: AccountState): void {
  if (!studioViewer || document.body.dataset.accountHost !== 'true' || document.body.dataset.remoteViewer === 'true') {
    updateUserAvatar(root, account);
    return;
  }
  updateAvatar(root, studioViewer.avatarUrl);
  root.title = root.ariaLabel = studioViewer.signedIn ? t('SteamHarness Account') : t('Sign in to SteamHarness');
}

export function updateProjectAvatar(root: HTMLElement, project: AvatarProject): void {
  const view = hostedAppearance(project.id);
  if (!project.projectCard && view) { updateAvatar(root, view.avatarUrl, 'package'); return; }
  const primary = project.entries?.find(entry => entry.entryId === project.defaultEntry);
  const kind = project.projectCard ? project.projectType : primary?.type ?? project.projectType;
  const card = project.projectCard ?? project.aggregateProjectCard ?? primary?.projectCard;
  const key = JSON.stringify([kind, card]);
  if (key !== projectKey) {
    projectKey = key;
    projectSource = projectAvatarDataUrl(card, kind);
  }
  updateAvatar(root, projectSource, 'package');
}
