import { normalizeAuthServer } from '../../../../shared/server-auth/index';
import type { AccountState } from '../src/workflow-auth-client';
import { t } from './localization';
import './sign-in.css';

interface SignInMessage {
  state: AccountState;
  busy?: boolean;
  actionMessage?: string;
  message?: string;
  loginUrl?: string;
}

function verificationLink(server: string, value?: string): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value), target = new URL(normalizeAuthServer(server));
    if (url.origin === target.origin && url.pathname === target.pathname.replace(/\/$/, '') + '/login/device' &&
        !url.username && !url.password && !url.hash) return url.href;
  } catch { /* An invalid link must never become a navigation target. */ }
}

/** The account page in the editor opens a tab. Launchpad and that tab authorize directly. */
export function createSignIn(root: HTMLElement, host: { postMessage(message: unknown): void }, standalone = false) {
  const direct = standalone || document.body.dataset.launchpad === 'true';
  const heading = standalone ? 'h1' : 'h2';
  const icon = (name: string) => `<span class="codicon codicon-${name}" aria-hidden="true"></span>`;
  root.innerHTML = `
    <div class="sign-in-card">
      <div class="sign-in-art" aria-hidden="true">
        <svg viewBox="0 0 560 168" fill="none" preserveAspectRatio="xMidYMid slice">
          <defs>
            <linearGradient id="studio-ribbon"><stop stop-color="#44cdda"/><stop offset=".48" stop-color="#398df9"/><stop offset="1" stop-color="#8c7cf6"/></linearGradient>
          </defs>
          <g stroke="url(#studio-ribbon)" stroke-width=".85">
            ${Array.from({ length: 13 }, (_, i) => `<path d="M-8 ${48 + i * 6} C110 ${171 - i * 6}, 177 ${95 - i * 6}, 278 89 S455 ${181 - i * 10}, 568 ${42 + i * 6}"/>`).join('')}
          </g>
          <g fill="url(#studio-ribbon)">
            <path d="M155 40q1 7 7 7-6 1-7 7-1-6-7-7 6 0 7-7M387 121q1 6 6 6-5 1-6 6-1-5-6-6 5 0 6-6M416 49q1 9 9 9-8 1-9 9-1-8-9-9 8 0 9-9"/>
            <circle cx="189" cy="115" r="3"/><circle cx="366" cy="42" r="2"/><circle cx="94" cy="65" r="2"/><circle cx="473" cy="92" r="3"/>
          </g>
        </svg>
        <div class="sign-in-logo"></div>
      </div>
      <div class="sign-in-content">
        <${heading} class="sign-in-title">${t('Sign in to SteamHarness')}</${heading}>
        <p class="sign-in-description muted"></p>
        <p id="login-action" hidden></p>
        <${standalone ? 'form id="login-form"' : 'div'} class="sign-in-controls">
          <p id="login-error" role="alert" hidden></p>
          <button id="${standalone ? 'login-submit' : 'open-login'}" type="${standalone ? 'submit' : 'button'}" class="primary" disabled>
            ${icon('link-external')}<span id="login-status" role="status"></span>
          </button>
          <div class="sign-in-options" hidden>
            <a id="login-link" hidden target="_blank" rel="noopener noreferrer">${t('Reopen browser')}${icon('link-external')}</a>
            <button id="login-cancel" type="button" class="text-button">${t('Cancel sign-in')}</button>
          </div>
        </${standalone ? 'form' : 'div'}>
        ${standalone ? `<div id="login-success" hidden>
          <p id="login-account"></p><button id="open-account" type="button" class="primary">${t('View account')}</button>
        </div>` : ''}
      </div>
      <p class="sign-in-note muted">${icon('shield')}<span>${t('Studio manages project access separately from sign-in.')}</span></p>
    </div>`;
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const controls = find('.sign-in-controls');
  const submit = find<HTMLButtonElement>('.sign-in-controls .primary');
  const link = find<HTMLAnchorElement>('#login-link');
  const cancel = find<HTMLButtonElement>('#login-cancel');
  let current: SignInMessage | undefined;
  function render(message: SignInMessage) {
    current = message;
    const { state, busy, actionMessage, loginUrl } = message;
    const signedIn = state.status === 'authenticated';
    const pending = !signedIn && (busy || state.status === 'checking');
    const url = busy && !signedIn ? verificationLink(state.serverUrl, loginUrl) : undefined;
    const error = pending || signedIn ? '' : message.message || state.error ||
      (state.status === 'expired' ? t('Sign-in expired. Sign in again.') : state.status === 'error' ? t('Sign-in failed.') : '');
    const cancelled = error === t('Sign-in cancelled.');
    find('.sign-in-title').textContent = signedIn ? t('Signed in; account verified') : t('Sign in to SteamHarness');
    const description = find('.sign-in-description');
    description.hidden = signedIn;
    description.textContent = url ? t('Confirm the request in your browser. Studio will finish signing you in automatically.')
      : t('Access remote projects, system models and team messages with your account.');
    const action = find('#login-action');
    action.textContent = signedIn ? '' : actionMessage || ''; action.hidden = !action.textContent;
    const alert = find('#login-error');
    alert.textContent = error; alert.hidden = !error;
    alert.classList.toggle('cancelled', cancelled);
    controls.hidden = signedIn;
    submit.disabled = pending || signedIn;
    submit.setAttribute('aria-busy', String(pending));
    find('.sign-in-controls .primary .codicon').className = 'codicon codicon-' + (pending ? 'loading' : error && !cancelled ? 'refresh' : 'link-external');
    find('#login-status').textContent = url ? t('Waiting for browser confirmation') : busy ? t('Opening browser…')
      : pending ? t('Verifying account...') : error && !cancelled ? t('Retry sign-in') : direct ? t('Sign in with browser') : t('Sign In');
    find('.sign-in-options').hidden = !busy || signedIn;
    if (url) link.href = url; else link.removeAttribute('href');
    link.hidden = !url;
    if (standalone) {
      find('#login-success').hidden = !signedIn;
      find('#login-account').textContent = state.user?.displayName || state.user?.email || '';
    }
  }
  function start(event: Event) {
    event.preventDefault();
    if (!current || submit.disabled) return;
    if (direct) render({ ...current, busy: true });
    host.postMessage({ type: standalone ? 'login' : 'open-login' });
  }
  if (standalone) {
    controls.addEventListener('submit', start);
    find('#open-account').addEventListener('click', () => host.postMessage({ type: 'open-account' }));
  } else submit.addEventListener('click', start);
  cancel.addEventListener('click', () => host.postMessage({ type: 'cancel-login' }));
  return render;
}
