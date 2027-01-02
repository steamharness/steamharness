import type { PreviewExtension, PreviewExtensionState } from '../src/settings-types';
import { t } from './localization';
import { element } from './document-preview/view';

export class SettingsPreviews {
  private visible = false;
  private pending?: { action: 'list' | 'preview' | 'uninstall'; timer: ReturnType<typeof setTimeout> };
  private requestId = 0;
  private readonly list = element('div', 'settings-card');
  private readonly status = element('p', 'muted');
  private readonly refresh = element('button', 'icon-button');
  private readonly builtins = element('div', 'setting-row setting-radio-row');

  constructor(root: HTMLElement, private send: (message: object) => void) {
    this.builtins.append(element('strong', 'setting-label', t('Built-in previews')),
      element('p', 'muted setting-description', t('Images, PDF and Office documents')));
    this.list.append(this.builtins);
    this.status.setAttribute('role','status'); this.refresh.type = 'button';
    this.refresh.title = this.refresh.ariaLabel = t('Refresh');
    this.refresh.append(element('span', 'codicon codicon-refresh'));
    this.refresh.onclick = () => this.load();
    const header = element('div','settings-sidebar-heading remote-actions'); header.append(element('h2','',t('File previews')),this.refresh);
    root.append(header, this.list, this.status);
  }

  matches(query: string): boolean {
    return `${t('File previews')} ${t('Professional previews')} ${this.list.textContent} preview LaTeX .tex MATLAB Simulink Visio CAD 3D`
      .toLocaleLowerCase().includes(query);
  }

  setActive(value: boolean) {
    if (this.visible === value) return;
    this.visible = value;
    // Reads can be superseded on re-entry; never replay a user-confirmed change.
    if (!value && this.pending?.action === 'list') this.finish();
    if (value && !this.pending) this.load();
  }

  private finish() {
    clearTimeout(this.pending?.timer);
    this.list.after(this.status);
    this.pending = undefined;
    this.refresh.disabled = false;
    for (const button of this.list.querySelectorAll('button')) button.disabled = false;
  }

  private load(action: 'list' | 'preview' | 'uninstall' = 'list', item?: PreviewExtension, copy?: HTMLElement) {
    if (this.pending) return;
    const requestId = ++this.requestId;
    this.refresh.disabled = true;
    if (action === 'preview') copy?.append(this.status);
    this.status.textContent = action === 'preview' ? t('Preparing the download...') : t('Loading...');
    for (const button of this.list.querySelectorAll('button')) button.disabled = true;
    // Allow for the host's 12s read deadline and the longer confirmed installation flow.
    this.pending = { action, timer: setTimeout(() => {
      if (this.requestId !== requestId) return;
      this.finish();
      this.status.textContent = action === 'list' ? t('Loading previews timed out. Refresh to try again.')
        : t('The extension change is taking longer than expected. Refresh to check its status.');
    }, action === 'list' ? 15_000 : 180_000) };
    try {
      this.send({ type: 'settings-previews', action, requestId, entryId: item?.entryId,
        releaseId: item?.releaseId, extensionId: item?.extensionId, capability: item?.capability });
    } catch { this.receive(requestId, undefined); }
  }

  progress(id: number, label: string) {
    if (this.pending?.action === 'preview' && id === this.requestId) this.status.textContent = label;
  }

  receive(id: number, result: PreviewExtensionState | undefined) {
    if (!this.pending || id !== this.requestId) return;
    this.finish();
    if (!Array.isArray(result?.items) || result.items.some(item => !Array.isArray(item?.formats))) {
      this.status.textContent = t('Unable to refresh Store previews. Installed extensions are still available.');
      return;
    }
    this.status.textContent = result.error || result.notice || (!result.items.length ? t('No professional previews configured.') : '');
    if (result.error && !result.items.length) return;
    this.list.replaceChildren(this.builtins);
    for (const item of result.items) {
      const row = element('div','setting-row'), copy = element('div','setting-copy'), actions = element('div','setting-controls settings-sidebar-controls');
      const details = [item.formats.join(' · '), item.installed && t('Installed: {0}',item.installed),
        item.version && t('Store version: {0}',item.version), item.size && (item.size < 1024 ** 2
          ? `${Math.ceil(item.size / 1024)} KB` : `${(item.size / 1024 ** 2).toFixed(1)} MB`)].filter(Boolean);
      copy.append(element('strong','setting-label',item.title),element('p','muted setting-description',details.join(' · ')));
      if (item.loadedVersion) copy.append(element('p','muted setting-description',t('This window is using v{0}. Reload the window to use v{1}.',item.loadedVersion,item.installed)));
      if (item.blocked) copy.append(element('p','muted setting-description',item.blocked));
      const action = (text: string, name: 'preview' | 'uninstall') => {
        const button = element('button','secondary',text); button.type = 'button';
        button.onclick = () => this.load(name,item,copy); actions.append(button);
      };
      if (item.version && item.installed !== item.version && !item.blocked) {
        action(item.updateAvailable ? t('Update to {0}',item.version) : item.installed ? t('Switch to {0}',item.version) : t('Install'),'preview');
      }
      if (item.installed) action(t('Uninstall'),'uninstall');
      row.append(copy,actions); this.list.append(row);
    }
  }
}
