import { resolvePrincipalAvatarUrl } from '../../../../shared/avatar-fallback/index';
import { t } from './localization';
import './account.css';
import { createSettingsView } from './settings';
import { createSignIn } from './sign-in';
import { bindAvatar } from './avatar';
import type { AccountState } from '../src/workflow-auth-client';
import { installContextMenu, type ContextAction } from './context-menu';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState?(): import('../src/settings-types').SettingsViewState | undefined; setState?(state: import('../src/settings-types').SettingsViewState): void };

const vscode = acquireVsCodeApi();
const settings = createSettingsView(document.querySelector<HTMLElement>('#account-app')!, vscode);
const app = settings.accountRoot;
const icon = (name: string): string => `<span class="codicon codicon-${name}" aria-hidden="true"></span>`;
const copyButton = (field: string, label: string): string => `<button type="button" class="icon-button copy-button" data-copy="${field}" title="${label}" aria-label="${label}">${icon('copy')}</button>`;
app.innerHTML = `
  <div id="account-status" role="status" hidden></div>
  <section id="account-sign-in" hidden></section>
  <section id="profile" hidden>
    <div class="identity"><div class="avatar">${icon('account')}<img id="avatar-image" alt="" hidden></div><div class="identity-text"><h2 id="display-name"></h2><div class="inline-value"><span id="user-email" class="muted"></span>${copyButton('email', t("Copy email"))}</div><div class="inline-value user-id"><span class="muted">${t("User ID")}</span><span id="user-id" class="mono"></span>${copyButton('userId', t("Copy user ID"))}</div></div>
      <div class="account-actions">
        <button id="edit-profile" class="secondary">${icon('edit')}<span>${t("Edit profile")}</span></button>
        <button id="verify-login" class="icon-button" title="${t("Refresh account")}" aria-label="${t("Refresh account")}">${icon('refresh')}</button>
        <button id="manage-sessions" class="text-button">${icon('shield')}<span>${t("Manage sessions")}</span></button>
        <button id="logout" class="text-button">${icon('sign-out')}<span>${t("Sign out")}</span></button>
      </div>
    </div>
    <div id="copy-status" class="muted" role="status"></div>
  </section>
  <div id="account-error" role="alert" hidden></div>`;

const signIn = document.querySelector<HTMLElement>('#account-sign-in')!;
const renderSignIn = createSignIn(signIn, vscode);
const error = document.querySelector<HTMLDivElement>('#account-error')!;
const status = document.querySelector<HTMLDivElement>('#account-status')!;
const updateAvatar = bindAvatar(document.querySelector<HTMLImageElement>('#avatar-image')!, app.querySelector<HTMLElement>('.avatar > .codicon')!);
const verify = document.querySelector<HTMLButtonElement>('#verify-login')!;
let state: AccountState | undefined;
let pending = false;
let copyTimer: ReturnType<typeof setTimeout> | undefined;
installContextMenu(vscode, target => {
  if (!target.closest('#settings-account')) { return []; }
  const actions: ContextAction[] = [];
  const copy = target.closest('.inline-value')?.querySelector<HTMLButtonElement>('[data-copy]');
  if (copy && !copy.disabled) { actions.push({ id: 'copy', run: () => copy.click() }); }
  if (state?.user && !pending) {
    actions.push({ id: 'editProfile', run: () => vscode.postMessage({ type: 'open-profile' }) },
      { id: 'manageSessions', run: () => vscode.postMessage({ type: 'open-sessions' }) },
      { id: 'refresh', run: () => verify.click() }, { id: 'signOut', run: () => vscode.postMessage({ type: 'logout' }) });
  }
  return actions;
}, () => JSON.stringify([state?.status, state?.user?.userId, state?.serverUrl, pending]));

function render(message: Parameters<typeof renderSignIn>[0]): void {
  const next = message.state;
  state = next;
  settings.setAccount(next);
  updateAvatar(resolvePrincipalAvatarUrl(next.user));
  pending = next.status === 'checking' || !!message.busy;
  const signedIn = !!next.user && ['authenticated', 'checking', 'error'].includes(next.status);
  signIn.hidden = signedIn;
  renderSignIn(message);
  document.querySelector<HTMLElement>('#profile')!.hidden = !signedIn;
  document.querySelectorAll<HTMLButtonElement>('#verify-login, #logout, #edit-profile, #manage-sessions').forEach((button) => { button.disabled = pending; });
  status.textContent = signedIn && next.status === 'error' && !next.error ? t("Connection not verified") : '';
  status.hidden = !status.textContent;
  verify.classList.toggle('refreshing', pending);
  verify.setAttribute('aria-busy', String(pending));
  verify.title = pending ? t('Verifying account...') : t('Refresh account');
  error.textContent = signedIn ? message.message || next.error || '' : '';
  error.hidden = !error.textContent;
  if (next.user) {
    document.querySelector('#display-name')!.textContent = next.user.displayName || next.user.email;
    document.querySelector('#user-email')!.textContent = next.user.email;
    document.querySelector('#user-id')!.textContent = next.user.userId;
  }
}

for (const [id, type] of [['verify-login', 'verify'], ['logout', 'logout'], ['edit-profile', 'open-profile'], ['manage-sessions', 'open-sessions']]) {
  document.getElementById(id)!.addEventListener('click', () => { if (!pending) { vscode.postMessage({ type }); } });
}
document.querySelectorAll<HTMLButtonElement>('[data-copy]').forEach(button => {
  button.addEventListener('click', () => { vscode.postMessage({ type: 'copy', field: button.dataset.copy }); });
});
window.addEventListener('message', (event) => {
  if (event.data.type === 'account') { render(event.data); }
  else if (event.data.type === 'copied') {
    clearTimeout(copyTimer);
    document.querySelector('#copy-status')!.textContent = t("Copied");
    copyTimer = setTimeout(() => { document.querySelector('#copy-status')!.textContent = ''; }, 2500);
  } else if (event.data.type === 'error') {
    if (state) render({ state, message: event.data.message });
  }
});
vscode.postMessage({ type: 'ready' });
