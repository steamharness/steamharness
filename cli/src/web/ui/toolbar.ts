import { t } from '../localization';
import type { Host } from './host';
import { iconHtml } from './ui';

/**
 * Toolbar buttons the conversation, workflow and kanban pages all carry, so their icons and
 * labels cannot drift apart. They are functions rather than constants because they localize at
 * the moment a page builds its markup.
 */

export function projectInfoButton(): string {
  return `<button id="project-info" class="icon-button" title="${t("Project information")}" aria-label="${t("Project information")}" aria-haspopup="dialog" aria-controls="project-information-dialog">${iconHtml('package')}</button>`;
}

export function projectToolbarButtons(refresh = true): string {
  if (!refresh) return projectInfoButton();
  const label = t('Reload project');
  return `<div class="project-toolbar-buttons"><button id="project-reload" type="button" class="icon-button" title="${label}" aria-label="${label}">${iconHtml('refresh')}</button>${projectInfoButton()}</div>`;
}

export function bindStoreUpdate(): void {
  const title = document.querySelector('.toolbar .project-title');
  if (!title || window.parent === window) return;
  const button = document.createElement('span');
  button.className = 'project-store-upgrade';
  button.setAttribute('role', 'button');
  button.tabIndex = 0;
  const glyph = document.createElement('span');
  glyph.setAttribute('aria-hidden', 'true');
  const label = document.createElement('span');
  const target = document.createElement('span');
  target.className = 'project-store-upgrade-version';
  const status = document.createElement('span');
  status.className = 'project-store-upgrade-status';
  status.setAttribute('role', 'status');
  button.append(glyph, label, target);
  button.hidden = true;
  const send = (apply = false, install = false) => window.parent.postMessage({ type: 'workflow-store-update', version: 1, progress: true, apply, install }, '*');
  let version: string | undefined;
  let ready = false;
  const draw = (phase?: string, legacyBusy = false) => {
    button.hidden = !version;
    if (!version) { status.textContent = ''; return; }
    ready = phase === 'ready';
    const busy = phase === 'downloading' || phase === 'installing' || phase === 'confirming' || (!phase && legacyBusy);
    const feedback = phase === 'downloading' || (!phase && legacyBusy) ? t('Downloading update…')
      : phase === 'ready' ? t('Download complete')
        : phase === 'confirming' ? t('Waiting for installation confirmation…')
          : phase === 'installing' ? t('Installing update…') : '';
    if (status.textContent !== feedback) status.textContent = feedback;
    const icon = busy ? 'loading' : ready ? 'package' : 'cloud-download';
    if (!glyph.classList.contains('codicon-' + icon)) glyph.className = 'codicon codicon-' + icon;
    const caption = ready ? t('Install update') : feedback || t('Update');
    if (label.textContent !== caption) label.textContent = caption;
    const badge = busy || ready ? '' : ' v' + version;
    if (target.textContent !== badge) target.textContent = badge;
    button.title = ready ? t('Install {0}', version) : feedback || t('Update to {0}', version);
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-disabled', String(busy));
    button.setAttribute('aria-busy', String(busy));
  };
  button.onclick = () => {
    if (button.hidden || button.getAttribute('aria-disabled') === 'true') return;
    const install = ready;
    draw(install ? 'confirming' : 'downloading');
    send(!install, install);
  };
  button.onkeydown = event => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.isComposing || event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (!event.repeat) button.click();
  };
  title.append(button, status);
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.data?.type !== 'workflow-host') return;
    if (event.data.storeUpdateProtocol === 1) send();
    if (!event.data.storeUpdate) return;
    const update = event.data.storeUpdate;
    version = typeof update.version === 'string' && /^\d+\.\d+\.\d+$/.test(update.version) ? update.version : undefined;
    draw(update.phase, update.busy === true);
  });
  send();
}

export function bindProjectReload(host: Host, showError: (message: string) => void, saveDraft?: () => Record<string, unknown> | void): void {
  const button = document.getElementById('project-reload') as HTMLButtonElement | null;
  if (!button) return;
  if (!host.reloadProject) { button.disabled = true; return; }
  const update = (busy: boolean) => {
    button.disabled = busy;
    button.setAttribute('aria-busy', String(busy));
    button.title = t(busy ? 'Reloading project...' : 'Reload project');
    button.setAttribute('aria-label', button.title);
  };
  button.onclick = async () => {
    if (button.disabled || !host.reloadProject) return;
    update(true);
    try { await host.reloadProject(saveDraft?.() ?? undefined); }
    catch (error) { showError(error instanceof Error ? error.message : String(error)); }
    finally { update(false); }
  };
}

/**
 * Narrow layouts stack the project menu above the body, so the menu reads as a popup that the
 * body or a selection dismisses. Wide layouts keep the menu as a persistent sidebar, so the
 * returned callback leaves it alone. Returns the callback so a page can both bind it to a
 * click on the body and call it directly after picking a session or pressing Escape.
 */
export function narrowMenuDismiss(narrow: MediaQueryList, isOpen: () => boolean, close: () => void): () => void {
  return () => { if (isOpen() && narrow.matches) { close(); } };
}
