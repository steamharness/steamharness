import { renderBalanceAmount } from './balance-amount';
import { t, locale } from './localization';
import type { AccountSection, AccountSectionState } from '../src/account-section-types';

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) { node.textContent = text; }
  return node;
}

function button(label: string, icon: string, action: () => void, iconOnly = false): HTMLButtonElement {
  const node = element('button', iconOnly ? 'icon-button' : 'text-button');
  node.type = 'button'; node.title = label; node.setAttribute('aria-label', label);
  node.append(element('span', `codicon codicon-${/^[a-z-]+$/.test(icon) ? icon : 'link-external'}`));
  node.firstElementChild!.setAttribute('aria-hidden', 'true');
  if (!iconOnly) { node.append(element('span', '', label)); }
  node.addEventListener('click', action);
  return node;
}

type PostMessage = (message: unknown) => void;
type DisplaySection = AccountSection & { placeholder?: boolean };

function displaySections(state: AccountSectionState): DisplaySection[] {
  if (state.id !== 'system-ai' || state.updatedAt || state.failed || (!state.loading && state.sections.length)) return state.sections;
  const slot = (id: string, title: string) => state.sections.find(item => item.id === id) ?? { id, title, placeholder: true };
  return [
    slot('overview', t('Account balance')),
    slot('usage', t('Usage · last 30 days')),
    slot('plans', t('My plans')),
    ...state.sections.filter(item => item.plan),
    slot('orders', t('Recent orders')),
  ];
}

export function renderAccountSections(root: HTMLElement, states: AccountSectionState[], postMessage: PostMessage): void {
  const ids = new Set(states.map(state => state.id));
  for (const child of [...root.children] as HTMLElement[]) { if (!ids.has(child.dataset.provider!)) { child.remove(); } }
  for (const state of states) {
    let provider = [...root.children].find(child => (child as HTMLElement).dataset.provider === state.id) as HTMLElement | undefined;
    if (!provider) {
      provider = element('section', 'account-extension'); provider.dataset.provider = state.id;
      const header = element('header', 'section-heading');
      header.append(element('h2', '', state.id === 'system-ai' ? t('Balance and usage') : state.title), element('span', 'section-updated muted'));
      header.append(button(t("Refresh"), 'refresh', () => postMessage({ type: 'refresh-sections', providerId: state.id }), true));
      const message = element('div', 'section-message'); message.setAttribute('role', 'status');
      provider.append(header, message, element('div', 'section-content'));
      root.append(provider);
    }
    provider.setAttribute('aria-busy', String(state.loading));
    const refresh = provider.querySelector<HTMLButtonElement>('header button')!;
    refresh.disabled = state.loading;
    refresh.setAttribute('aria-busy', String(state.loading));
    refresh.classList.toggle('refreshing', state.loading);
    const updated = provider.querySelector('.section-updated')!;
    const stamp = state.updatedAt ? t("Updated {0}", new Date(state.updatedAt).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })) : '';
    if (updated.textContent !== stamp) updated.textContent = stamp;
    const message = provider.querySelector<HTMLElement>('.section-message')!;
    message.textContent = state.failed ? t("Unable to refresh this section. Try again.") : '';
    message.hidden = !message.textContent;
    message.classList.toggle('warning', state.failed);
    const content = provider.querySelector<HTMLElement>('.section-content')!;
    const visible = displaySections(state);
    const sectionIds = new Set(visible.map(section => section.id));
    for (const child of [...content.children] as HTMLElement[]) { if (!sectionIds.has(child.dataset.section!)) { child.remove(); } }
    for (const [index, section] of visible.entries()) {
      let node = [...content.children].find(child => (child as HTMLElement).dataset.section === section.id) as HTMLElement | undefined;
      const signature = JSON.stringify(section);
      if (node && content.children[index] !== node) content.insertBefore(node, content.children[index] ?? null);
      if (node?.dataset.signature === signature) { continue; }
      const oldInput = node?.querySelector('input');
      const filter = oldInput?.value ?? '';
      const active = document.activeElement;
      const focusedAction = active instanceof HTMLButtonElement && node?.contains(active) ? active.dataset.sectionAction : undefined;
      const selection = [oldInput?.selectionStart ?? 0, oldInput?.selectionEnd ?? 0];
      const next = renderSection(section, state.id === 'system-ai', action => postMessage({ type: 'section-action', providerId: state.id, action }), filter);
      next.dataset.section = section.id; next.dataset.signature = signature;
      if (node) { node.replaceWith(next); } else { content.insertBefore(next, content.children[index] ?? null); }
      node = next;
      if (oldInput && oldInput === active) {
        const input = node.querySelector('input'); input?.focus({ preventScroll: true }); input?.setSelectionRange(selection[0], selection[1]);
      } else if (focusedAction) {
        Array.from(node.querySelectorAll('button')).find(item => item.dataset.sectionAction === focusedAction)?.focus({ preventScroll: true });
      }
    }
  }
}

function renderSection(section: DisplaySection, billing: boolean, onAction: (id: string) => void, filter: string): HTMLElement {
  const node = element('section', 'extension-section');
  const heading = element('div', 'section-heading');
  const title = element('h3', '', section.title);
  const wallet = billing && section.id === 'overview' && (section.placeholder || section.actions?.some(action => action.id === 'balance'));
  if (wallet) node.classList.add('billing-wallet');
  heading.append(title);
  if (section.placeholder) {
    node.setAttribute('aria-busy', 'true');
    const lines = element('div', 'billing-placeholder');
    lines.setAttribute('aria-hidden', 'true');
    lines.append(element('span'), element('span'));
    node.append(heading, lines);
    return node;
  }
  if (section.summary) title.append(element('span', 'billing-summary muted', section.summary));
  if (section.plan) {
    const { kind, label, expiry, status } = section.plan;
    const icon = element('span', 'codicon codicon-' + (kind === 'pack' ? 'package' : 'calendar'));
    icon.setAttribute('aria-hidden', 'true');
    node.dataset.kind = kind;
    title.prepend(icon);
    title.append(element('span', 'section-plan-kind muted', label));
    title.append(element('span', section.warning ? 'plan-state warning' : 'plan-state active', status));
    heading.append(element('span', 'section-expiry muted', expiry));
  }
  if (section.actions?.length) {
    const actions = element('div', 'section-actions');
    for (const action of section.actions) {
      const control = button(action.label, action.icon ?? 'link-external', () => onAction(action.id));
      control.dataset.sectionAction = action.id;
      if (action.disabledReason) {
        control.disabled = true;
        control.title = action.disabledReason;
        const reason = element('p', 'billing-note muted', action.disabledReason);
        reason.id = 'settings-recharge-unavailable';
        control.setAttribute('aria-describedby', reason.id);
        node.append(reason);
      }
      actions.append(control);
    }
    heading.append(actions);
  }
  node.prepend(heading);
  if (section.description) { node.append(element('p', 'muted section-description', section.description)); }
  if (section.message) { node.append(element('p', section.warning ? 'section-message warning' : 'section-message muted', section.message)); }
  if (section.metrics?.length) {
    const stats = element('dl', 'metrics');
    for (const [index, metric] of section.metrics.entries()) {
      const item = element('div');
      const value = element('dd', 'metric-value');
      if (billing && section.id === 'overview' && index === 0) renderBalanceAmount(value, metric.value);
      else value.textContent = metric.value;
      const label = element('dt', '', metric.label);
      label.hidden = !!wallet;
      item.append(label, value);
      if (metric.detail) item.append(element('dd', 'muted metric-detail', metric.detail));
      stats.append(item);
    }
    if (wallet) heading.after(stats);
    else node.append(stats);
  }
  if (section.rows?.length) {
    const details = element('dl', 'section-details');
    for (const row of section.rows) { details.append(element('dt', '', row.label), element('dd', '', row.value)); }
    node.append(details);
  }
  if (section.meters?.length) {
    const meters = element('div', 'meters');
    for (const meter of section.meters) {
      const item = element('div', 'quota');
      const used = section.plan?.kind === 'subscription' && meter.max !== null ? t('Used {0}', meter.text) : meter.text;
      const reading = element('div', 'quota-value', used);
      if (meter.max === null) reading.classList.add('muted');
      item.append(element('div', 'muted', meter.label), reading);
      if (meter.max !== null) {
        const progress = element('progress'); progress.max = 100;
        progress.value = meter.max <= 0 ? 100 : Math.min(100, Math.max(0, meter.value / meter.max * 100));
        progress.setAttribute('aria-label', meter.label); progress.setAttribute('aria-valuetext', used);
        if (progress.value >= 90) { item.classList.add('warning'); }
        item.append(progress);
      }
      if (meter.detail) item.append(element('div', 'muted quota-detail', meter.detail));
      meters.append(item);
    }
    node.append(meters);
  }
  if (section.recentOrders?.length) {
    const list = element('ul', 'recent-orders');
    list.setAttribute('aria-label', section.title);
    for (const order of section.recentOrders) {
      const item = element('li');
      const glyph = order.kind === 'balance_recharge' ? 'credit-card' : order.kind === 'pack' ? 'package' : 'calendar';
      const icon = element('span', 'codicon codicon-' + glyph);
      icon.setAttribute('aria-hidden', 'true');
      const detail = element('div', 'order-description');
      const name = element('strong', '', order.name);
      name.title = order.name;
      detail.append(name, element('span', 'muted', order.createdAt));
      item.append(icon, detail, element('span', 'order-state', order.status), element('strong', 'order-amount', order.amount));
      list.append(item);
    }
    node.append(list);
  }
  if (section.table) {
    const data = section.table;
    const input = element('input', 'table-filter'); input.type = 'search'; input.placeholder = data.filterLabel;
    input.setAttribute('aria-label', data.filterLabel); input.value = filter;
    const viewport = element('div', 'table-viewport'); viewport.tabIndex = 0; viewport.setAttribute('role', 'region'); viewport.setAttribute('aria-label', section.title);
    const table = element('table'); table.setAttribute('aria-label', section.title);
    const head = element('thead'), labels = element('tr'), body = element('tbody');
    for (const column of data.columns) { const th = element('th', '', column); th.scope = 'col'; labels.append(th); }
    head.append(labels); table.append(head, body); viewport.append(table);
    const empty = element('p', 'section-message muted'); empty.setAttribute('role', 'status');
    const renderRows = (): void => {
      const query = input.value.toLocaleLowerCase().trim();
      const rows = data.rows.filter(row => row.some(cell => cell.toLocaleLowerCase().includes(query)));
      body.replaceChildren();
      for (const row of rows) {
        const tr = element('tr');
        row.forEach((value, index) => { const cell = element('td', '', value); cell.dataset.label = data.columns[index]; tr.append(cell); });
        body.append(tr);
      }
      empty.textContent = data.rows.length ? t("No matching results") : data.emptyMessage; empty.hidden = rows.length > 0;
    };
    input.addEventListener('input', renderRows); renderRows();
    if (data.filterLabel) node.append(input);
    node.append(viewport, empty);
  }
  return node;
}
