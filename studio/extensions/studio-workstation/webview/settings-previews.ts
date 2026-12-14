import type { PreviewExtension, PreviewExtensionState } from '../src/settings-types';
import { t } from './localization';
import { element } from './document-preview/view';

export class SettingsPreviews {
  private visible = false;
  private busy = false;
  private requestId = 0;
  private readonly list = element('div', 'settings-card');
  private readonly status = element('p', 'muted');
  private readonly refresh = element('button', 'secondary', t('Refresh'));

  constructor(root: HTMLElement, private send: (message: object) => void) {
    const builtins = element('section','settings-group'), professional = element('section','settings-group');
    const card = element('div','settings-card');
    card.append(element('div','setting-row setting-radio-row',t('Images, PDF, Office documents and LaTeX')));
    builtins.append(element('h2','',t('Built-in previews')),card);
    this.status.setAttribute('role','status'); this.refresh.type = 'button';
    this.refresh.onclick = () => this.load();
    const header = element('div','settings-sidebar-heading remote-actions'); header.append(element('h2','',t('Professional previews')),this.refresh);
    professional.append(header,this.list,this.status); root.append(builtins,professional);
  }

  setActive(value: boolean) {
    if (this.visible === value) return;
    this.visible = value;
    if (value && !this.busy) this.load();
  }

  private load(action = 'list', item?: PreviewExtension) {
    if (this.busy) return;
    this.busy = this.refresh.disabled = true;
    this.status.textContent = t('Loading...');
    for (const button of this.list.querySelectorAll('button')) button.disabled = true;
    this.send({ type: 'settings-previews', action, requestId: ++this.requestId, entryId: item?.entryId,
      releaseId: item?.releaseId, extensionId: item?.extensionId, capability: item?.capability });
  }

  receive(id: number, result: PreviewExtensionState) {
    if (id !== this.requestId) return;
    this.busy = this.refresh.disabled = false;
    this.status.textContent = result.error || result.notice || (!result.items.length ? t('No professional previews configured.') : '');
    this.list.replaceChildren(); this.list.hidden = !result.items.length;
    for (const item of result.items) {
      const row = element('div','setting-row'), copy = element('div','setting-copy'), actions = element('div','setting-controls settings-sidebar-controls');
      const details = [item.formats.join(' · '), item.installed && t('Installed: {0}',item.installed),
        item.version && t('Store version: {0}',item.version), item.size && `${Math.ceil(item.size/1024)} KB`].filter(Boolean);
      copy.append(element('strong','setting-label',item.title),element('p','muted setting-description',details.join(' · ')));
      if (item.blocked) copy.append(element('p','muted setting-description',item.blocked));
      const action = (text: string, name: string) => {
        const button = element('button','secondary',text); button.type = 'button';
        button.onclick = () => this.load(name,item); actions.append(button);
      };
      if (item.version && item.installed !== item.version && !item.blocked) action(item.installed ? t('Switch to {0}',item.version) : t('Install'),'preview');
      if (item.installed) action(t('Uninstall'),'uninstall');
      row.append(copy,actions); this.list.append(row);
    }
  }
}
