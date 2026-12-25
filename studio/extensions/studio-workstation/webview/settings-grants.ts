import type { ProjectGrant } from '../src/settings-types';
import { t } from './localization';

interface GrantGroup {
  details: HTMLDetailsElement;
  grants: { terms: string; badge: HTMLElement; row: HTMLElement }[];
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export class SettingsGrants {
  private readonly labels = {
    account: t('Project account'), system: t('System AI'), custom: t('Custom models'), background: t('Background model use'),
  };
  private readonly status = element('p', 'muted setting-description', t('Loading...'));
  private readonly manage = element('button', 'secondary', t('Manage access'));
  private readonly dialog = element('dialog', 'settings-grants-dialog');
  private readonly search = element('input');
  private readonly count = element('span', 'muted');
  private readonly list = element('div', 'settings-grant-list');
  private readonly empty = element('p', 'muted settings-empty', t('No matching results'));
  private readonly pending = new Set<string>();
  private readonly projects = new Map<string, GrantGroup>();
  private rows?: ProjectGrant[];

  constructor(root: HTMLElement, private readonly send: (message: object) => void) {
    this.status.setAttribute('role', 'status');
    this.manage.type = 'button';
    this.manage.hidden = true;
    this.manage.onclick = () => {
      if (!this.rows) {
        this.reset();
        this.send({ type: 'refresh-project-grants' });
        return;
      }
      this.search.value = '';
      this.renderProjects();
      this.dialog.showModal();
      this.list.scrollTop = 0;
    };

    const header = element('header');
    const title = element('h2', '', t('Project access'));
    title.id = 'settings-grants-title';
    this.dialog.setAttribute('aria-labelledby', title.id);
    this.count.setAttribute('role', 'status');
    const close = element('button', 'icon-button');
    close.type = 'button';
    close.title = close.ariaLabel = t('Close');
    close.append(element('span', 'codicon codicon-close'));
    close.onclick = () => this.close();
    header.append(title, this.count, close);
    const field = element('div', 'settings-search');
    this.search.type = 'search';
    this.search.autofocus = true;
    this.search.placeholder = this.search.ariaLabel = t('Search projects, paths or permissions');
    let frame = 0;
    this.search.oninput = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { this.filter(); this.list.scrollTop = 0; });
    };
    field.append(element('span', 'codicon codicon-search'), this.search);
    this.dialog.onkeydown = event => {
      if (!event.isComposing && event.ctrlKey !== event.metaKey && !event.altKey && !event.shiftKey
        && !(/mac/i.test(navigator.platform || navigator.userAgent || '') && !event.metaKey)
        && event.key.toLowerCase() === 'f') {
        event.preventDefault(); event.stopPropagation();
        this.search.focus(); this.search.select();
      }
    };
    this.dialog.onclose = () => {
      if (this.dialog.open) return;
      cancelAnimationFrame(frame);
      this.search.value = '';
      this.projects.clear();
      this.list.replaceChildren();
    };
    this.dialog.append(header, field, this.list);
    root.append(element('h2', '', t('Project access')), this.status, this.manage, this.dialog);
  }

  matches(query: string): boolean {
    return [t('Project access'), t('Manage access'), ...Object.values(this.labels)].some(text => text.toLocaleLowerCase().includes(query));
  }

  close(): void {
    if (this.dialog.open) this.dialog.close();
  }

  reset(): void {
    this.close();
    this.rows = undefined;
    this.pending.clear();
    this.status.textContent = t('Loading...');
    this.manage.removeAttribute('aria-haspopup');
    this.manage.hidden = true;
  }

  update(rows?: ProjectGrant[]): void {
    if (!rows?.length) {
      this.reset();
      this.status.textContent = rows ? t('No project permissions granted.') : t('Cannot read project permissions.');
      this.manage.textContent = t('Retry');
      this.manage.hidden = !!rows;
      return;
    }
    const previous = this.rows;
    if (previous && rows.length === previous.length && rows.every((row, i) =>
      row.id === previous[i].id && row.temporary === previous[i].temporary && row.name === previous[i].name &&
      row.directory === previous[i].directory && row.capability === previous[i].capability)) return;
    this.rows = rows;
    const temporary = rows.filter(row => row.temporary).length;
    this.status.textContent = t('{0} always allowed · {1} this session', rows.length - temporary, temporary);
    this.manage.textContent = t('Manage access');
    this.manage.setAttribute('aria-haspopup', 'dialog');
    this.manage.hidden = false;
    for (const id of this.pending) if (!rows.some(row => row.id === id)) this.pending.delete(id);
    if (this.dialog.open) this.renderProjects();
  }

  revokeFailed(id: string): void {
    if (this.pending.delete(id) && this.dialog.open) this.renderProjects();
  }

  private renderProjects(): void {
    // Different builds can have the same display name. Keep their directories and grant IDs distinct.
    const groups = new Map<string, ProjectGrant[]>();
    for (const row of this.rows ?? []) {
      const key = JSON.stringify([row.name, row.directory]);
      const group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    }
    const top = this.list.scrollTop;
    const focused = document.activeElement?.closest('details');
    const previous = new Map(this.projects);
    let focusTarget: HTMLElement | undefined;
    this.projects.clear();
    const content = document.createDocumentFragment();
    for (const [key, grants] of groups) {
      const group = this.createGroup(grants);
      const old = previous.get(key)?.details;
      group.details.open = old?.open ?? groups.size === 1;
      if (focused && focused === old) focusTarget = group.details.querySelector('summary')!;
      this.projects.set(key, group);
      content.append(group.details);
    }
    this.list.replaceChildren(content, this.empty);
    this.filter();
    this.list.scrollTop = top;
    if (focused) (focusTarget?.checkVisibility() ? focusTarget : this.search).focus({ preventScroll: true });
  }

  private createGroup(grants: ProjectGrant[]): GrantGroup {
    const { name, directory } = grants[0];
    const details = element('details');
    const summary = element('summary');
    const badges = element('span', 'grant-capabilities');
    const path = element('span', 'grant-directory muted');
    path.title = directory;
    path.append(element('bdi', '', directory));
    summary.append(element('span', 'codicon codicon-chevron-right'), element('strong', '', name), badges, path);
    details.append(summary);
    const entries = grants.map(grant => {
      const label = this.labels[grant.capability];
      const scope = grant.temporary ? t('This session') : t('Always allow');
      const badge = element('span', '', label);
      const row = element('div', 'grant-permission');
      const description = element('span', '', label);
      description.id = `grant-description-${grant.id}`;
      description.append(element('span', 'muted', ` · ${scope}`));
      const revoke = element('button', 'secondary');
      revoke.type = 'button';
      revoke.setAttribute('aria-describedby', description.id);
      const setBusy = (busy: boolean) => {
        revoke.disabled = busy;
        revoke.setAttribute('aria-busy', String(busy));
        revoke.textContent = busy ? t('Revoking...') : t('Revoke access');
      };
      setBusy(this.pending.has(grant.id));
      revoke.onclick = () => {
        this.pending.add(grant.id);
        summary.focus({ preventScroll: true });
        setBusy(true);
        this.send({ type: 'revoke-project-grant', id: grant.id });
      };
      badges.append(badge);
      row.append(description, revoke);
      details.append(row);
      return { terms: `${name} ${directory} ${label} ${scope}`.toLocaleLowerCase(), badge, row };
    });
    return { details, grants: entries };
  }

  private filter(): void {
    const query = this.search.value.trim().toLocaleLowerCase();
    let matches = 0;
    for (const { details, grants } of this.projects.values()) {
      let visible = 0;
      for (const { terms, badge, row } of grants) {
        badge.hidden = row.hidden = !terms.includes(query);
        if (!row.hidden) ++visible;
      }
      details.hidden = !visible;
      matches += visible;
    }
    this.count.textContent = query ? t('{0} of {1}', matches, this.rows?.length) : String(matches);
    this.empty.hidden = matches > 0;
  }
}
