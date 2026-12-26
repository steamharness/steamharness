import type { DependencyCopy, DependencyRow, DependencyState } from '../src/project-dependencies';
import type { ProjectCapabilityIssue } from '@steamharness/project-manifest';
import { SettingsDropdown } from './settings-dropdown';
import { t } from './localization';

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = '') {
  const result = document.createElement(tag);
  result.className = className;
  result.textContent = text;
  return result;
}

function action(label: string, run: () => void, primary = false) {
  const button = node('button', primary ? 'primary' : 'secondary', label);
  button.type = 'button';
  button.addEventListener('click', run);
  return button;
}

function copyName(copy: DependencyCopy) {
  return [copy.name, copy.version, copy.store === undefined ? undefined : copy.store ? 'Store' : t('Source')].filter(Boolean).join(' · ');
}

function mismatch(issue: ProjectCapabilityIssue) {
  if (issue.reason === 'not-exported') return t('{0} is not exported.', issue.entryId);
  if (issue.reason === 'missing-capabilities') return t('{0} is missing: {1}', issue.entryId, issue.missing.join(', '));
  return t('{0} has a different entry type.', issue.entryId);
}

export class SettingsDependencies {
  private readonly dropdown: SettingsDropdown;
  private readonly heading = node('div', 'dependency-heading');
  private readonly path = node('p', 'setting-description muted');
  private readonly rows = node('div', 'dependency-rows');
  private readonly feedback = node('p', 'setting-description muted');
  private readonly refresh = action('', () => this.send({action: 'refresh'}));
  private state?: DependencyState;
  private busy = false;

  constructor(private readonly root: HTMLElement, private readonly post: (message: unknown) => void) {
    const picker = node('button', '');
    picker.id = 'dependency-caller';
    picker.setAttribute('aria-label', t('Calling project'));
    this.dropdown = new SettingsDropdown(picker, () => this.render());
    this.refresh.title = t('Refresh');
    this.refresh.setAttribute('aria-label', t('Refresh'));
    this.refresh.append(node('span', 'codicon codicon-refresh'));
    this.heading.append(node('h2', '', t('Calling project')), picker, this.refresh);
    this.feedback.setAttribute('role', 'status');
    this.feedback.textContent = t('Loading...');
    root.append(this.heading, this.path, this.feedback, this.rows);
  }

  close() { this.dropdown.close(); }

  update(state?: DependencyState, error?: string) {
    const unchanged = state && state.revision === this.state?.revision && !this.busy;
    this.busy = false;
    this.root.setAttribute('aria-busy', 'false');
    this.feedback.textContent = error ?? (!state ? t('Loading...') : !state.callers.length
      ? t('No projects in your library declare dependencies.') : '');
    this.feedback.setAttribute('role', error ? 'alert' : 'status');
    if (unchanged) return;
    this.state = state;
    const callers = state?.callers ?? [];
    const selected = callers.find(copy => copy.key === this.dropdown.button.value) ?? callers[0];
    const names = new Set<string>(), duplicates = new Set<string>();
    for (const item of callers) {
      if (names.has(item.name)) duplicates.add(item.name);
      names.add(item.name);
    }
    this.dropdown.update(callers.map(copy => ({value: copy.key, label: duplicates.has(copy.name)
      ? `${copyName(copy)} · ${copy.directory}` : copyName(copy)})), selected?.key ?? '', !selected);
    this.dropdown.button.hidden = !selected;
    this.refresh.disabled = false;
    this.render();
  }

  private send(input: {action: 'refresh' | 'revoke' | 'bind'; alias?: string; target?: string} | {action:'history';alias:string;entryId:string;enabled:boolean}) {
    if (this.busy) return;
    this.busy = true;
    this.root.setAttribute('aria-busy', 'true');
    for (const control of this.root.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button,input')) control.disabled = true;
    this.feedback.textContent = input.action === 'refresh' ? t('Loading...') : t('Saving...');
    this.post({type: 'settings-dependencies', revision: this.state?.revision, caller: this.dropdown.button.value, ...input});
  }

  private render() {
    const caller = this.state?.callers.find(copy => copy.key === this.dropdown.button.value);
    this.path.textContent = caller?.directory ?? '';
    this.rows.replaceChildren();
    if (!caller || !this.state) return;
    const providers = new Map(this.state.providers.map(copy => [copy.key, copy]));
    for (const row of caller.dependencies) this.rows.append(this.dependency(row, providers));
  }

  private dependency(row: DependencyRow, providers: Map<string, DependencyCopy>) {
    const status = {unbound: t('Not bound'), bound: t('Authorized'), review: t('New permissions requested'),
      incompatible: t('Incompatible exports'), unavailable: t('Copy unavailable'), removed: t('Declaration unavailable')};
    const card = node('section', 'settings-card');
    const summary = node('div', 'setting-row dependency-summary');
    const copy = node('div', 'setting-copy');
    const heading = node('h2', 'dependency-name', row.alias);
    const state = node('span', 'dependency-status', status[row.status]);
    state.dataset.status = row.status;
    heading.append(state);
    copy.append(heading);
    if (row.target) copy.append(node('strong', 'setting-label', copyName(row.target)), node('p', 'muted setting-description', row.target.directory));
    const controls = node('div', 'dependency-actions');
    const picker = node('div', 'setting-row dependency-picker');
    picker.hidden = true;
    const toggle = action(row.target ? t('Change copy') : t('Choose a copy'), () => {
      picker.hidden = !picker.hidden;
      toggle.setAttribute('aria-expanded', String(!picker.hidden));
    });
    toggle.setAttribute('aria-expanded', 'false');
    if (row.required) controls.append(toggle);
    if (row.target) controls.append(action(t('Revoke access'), () => this.send({action:'revoke',alias:row.alias})));
    summary.append(copy, controls);
    card.append(summary);
    if (!row.required) return card;
    const permissions = node('div', 'setting-row dependency-permissions');
    permissions.append(node('h3', '', t('Requested permissions')));
    for (const [id, entry] of Object.entries(row.required.entries)) {
      const line = node('div', 'dependency-entry');
      line.append(node('code','', `${entry.type} · ${id}`));
      const change = row.changes?.find(item => item.entryId === id);
      for (const capability of entry.allow) {
        if (capability === 'readAllHistory') continue;
        const added = change && (change.reason !== 'missing-capabilities' || change.missing.includes(capability));
        line.append(node('code', added ? 'dependency-added' : '', added ? `+ ${capability}` : capability));
      }
      permissions.append(line);
      if (entry.allow.some(value=>value==='readAllHistory') || row.history.includes(id)) {
        const label = node('label','dependency-history');
        const toggle = node('input','');
        toggle.type = 'checkbox'; toggle.setAttribute('role','switch');
        toggle.checked = row.history.includes(id);
        toggle.disabled = !toggle.checked && row.status !== 'bound';
        toggle.addEventListener('change',()=>this.send({action:'history',alias:row.alias,entryId:id,enabled:toggle.checked}));
        const control = node('span','setting-controls');
        control.append(toggle);
        label.append(node('span','',t('Read other local history for {0} on this copy (excluding IM)',id)),control);
        permissions.append(label);
      }
    }
    if (row.status === 'incompatible') {
      for (const issue of row.candidates.find(candidate => candidate.key === row.target?.key)?.issues ?? []) {
        permissions.append(node('p', 'dependency-warning', mismatch(issue)));
      }
    }
    if (row.status === 'review') permissions.append(action(t('Authorize new permissions'), () =>
      this.send({action:'bind', alias:row.alias, target:row.target!.key}), true));
    card.append(permissions, picker);
    const choices = row.candidates.filter(item => item.key !== row.target?.key && providers.has(item.key));
    if (!choices.length) {
      picker.append(node('p', 'muted', t('No other projects in your library export entries.')));
      return card;
    }
    const group = node('div', 'settings-radio-group');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', t('Choose a copy'));
    let selected: string | undefined;
    const authorize = action(row.target ? t('Change and authorize') : t('Bind and authorize'), () => {
      if (selected) this.send({action:'bind', alias:row.alias, target:selected});
    }, true);
    authorize.disabled = true;
    for (const item of choices.sort((a,b) => a.issues.length - b.issues.length)) {
      const provider = providers.get(item.key)!;
      const label = node('label', 'settings-radio-choice');
      const radio = node('input', '');
      radio.type = 'radio'; radio.name = `copy-${row.alias}`; radio.disabled = !!item.issues.length;
      radio.addEventListener('change', () => { if (radio.checked) { selected = item.key; authorize.disabled = false; } });
      const details = node('span', 'settings-radio-copy');
      details.append(node('strong', '', copyName(provider)), node('span', 'muted', provider.directory));
      for (const issue of item.issues) details.append(node('span', 'dependency-warning', mismatch(issue)));
      label.append(radio, details); group.append(label);
    }
    picker.append(group, authorize);
    return card;
  }
}
