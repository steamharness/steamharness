import { renderBalanceAmount } from './balance-amount';
import { locale, t } from './localization';
import type { ModelBillingChange, ModelBillingPreference, ModelBillingState } from '../src/model-billing-types';
import './settings-model-billing.css';

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function icon(name: string): HTMLElement {
  const glyph = element('span', `codicon codicon-${name}`);
  glyph.setAttribute('aria-hidden', 'true');
  return glyph;
}

function button(text: string, className: string, run: () => void): HTMLButtonElement {
  const control = element('button', className, text);
  control.type = 'button';
  control.addEventListener('click', run);
  return control;
}

function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 8 });

export class SettingsModelBilling {
  readonly element = element('section', 'settings-model-billing');
  readonly footer = element('div', 'settings-billing-footer');
  readonly dialog = element('dialog', 'settings-model-dialog settings-billing-dialog');
  private readonly defaultModel = element('strong', 'settings-billing-model', '—');
  private readonly amount = element('strong', 'settings-billing-amount', '—');
  private readonly detail = element('span', 'settings-billing-detail muted');
  private readonly topUp = button(t('Top up'), 'primary settings-billing-topup', () => this.action('recharge'));
  private readonly plans = button(t('Browse plans'), 'secondary settings-billing-plans', () => this.action('plans'));
  private readonly rechargeNote = element('span', 'settings-billing-detail muted');
  private readonly retry = button(t('Retry'), 'secondary', () => this.action('refresh'));
  private readonly status = element('p', 'settings-billing-status muted');
  private readonly title = element('h2');
  private readonly accountDefault = element('input');
  private readonly priority = element('ol', 'settings-billing-priority');
  private readonly reset = button(t('Restore default order'), 'secondary', () => {
    if (this.draft) { this.draft.order = []; this.renderPriority(); }
  });
  private readonly save = element('button', 'primary', t('Save'));
  private readonly cancel = button(t('Cancel'), 'secondary', () => this.closeEditor(true));
  private readonly error = element('p', 'settings-model-form-error');
  private state: ModelBillingState = {};
  private notice = '';
  private pending?: { id: string; model: string; dialog: boolean };
  private readonly controls = new Map<string, { row: HTMLElement; toggle: HTMLButtonElement; settings: HTMLButtonElement }>();
  private draft?: { model: ModelBillingPreference; order: string[]; trigger: HTMLButtonElement };

  constructor(
    private readonly post: (message: unknown) => void,
    private readonly resetDetails: () => void,
  ) {
    this.element.hidden = true;
    const title = element('span', '', t('Account balance'));
    title.id = 'settings-model-balance-label';
    this.element.setAttribute('aria-label', t('Default model and billing'));
    const defaultSummary = element('div', 'settings-billing-current');
    const defaultCopy = element('div', 'settings-billing-value');
    defaultCopy.append(element('span', '', t('Studio default')), this.defaultModel);
    defaultSummary.append(icon('star-full'), defaultCopy);
    const identity = element('div', 'settings-billing-balance');
    const value = element('div', 'settings-billing-value');
    value.append(title, this.amount);
    this.rechargeNote.id = 'settings-recharge-note';
    identity.append(icon('credit-card'), value, this.detail, this.rechargeNote);
    this.topUp.append(icon('link-external'));
    this.plans.append(icon('link-external'));
    const billingActions = element('div', 'settings-billing-actions');
    billingActions.append(this.topUp, this.plans, this.retry);
    this.status.setAttribute('role', 'status');
    this.footer.append(this.status);
    this.element.append(defaultSummary, identity, billingActions, this.footer);

    this.title.id = 'settings-model-billing-title';
    this.dialog.setAttribute('aria-labelledby', this.title.id);
    const header = element('header', 'settings-model-dialog-header');
    header.append(this.title);
    const body = element('div', 'settings-model-fields settings-billing-fields');
    const defaultLabel = element('label', 'settings-billing-default');
    this.accountDefault.type = 'checkbox';
    const label = element('span');
    label.append(element('strong', '', t('AI account default model')),
      element('small', 'muted', t('Use this model by default for the AI account. Your Studio default is set in the model list.')));
    defaultLabel.append(this.accountDefault, label);
    this.accountDefault.addEventListener('change', () => this.updateSave());
    const priorities = element('section', 'settings-billing-order');
    const orderHeader = element('div', 'settings-billing-order-header');
    orderHeader.append(element('h3', '', t('Plan billing priority')), this.reset);
    priorities.append(orderHeader, element('p', 'muted', t('Plans are tried from top to bottom. Balance is used last, only when enabled.')), this.priority);
    body.append(defaultLabel, priorities);
    this.save.type = 'submit';
    this.error.setAttribute('role', 'alert');
    this.error.hidden = true;
    const footer = element('footer', 'settings-model-dialog-footer');
    const actions = element('div', 'settings-model-actions');
    actions.append(this.cancel, this.save);
    footer.append(this.error, actions);
    const form = element('form', 'settings-model-form');
    form.append(header, body, footer);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const draft = this.draft;
      if (!draft || this.save.disabled) return;
      const change: Partial<ModelBillingChange> = {};
      if (this.accountDefault.checked !== draft.model.isDefault) change.isDefault = this.accountDefault.checked;
      if (JSON.stringify(draft.order) !== JSON.stringify(draft.model.order)) change.order = draft.order;
      this.submit(draft.model.model, change, true);
    });
    this.dialog.addEventListener('cancel', event => {
      event.preventDefault();
      if (!this.pending?.dialog) this.closeEditor(true);
    });
    this.dialog.append(form);
  }

  setDefaultModel(name?: string): void {
    setText(this.defaultModel, name || '—');
    this.defaultModel.title = name || '';
  }

  clearRows(): void { this.controls.clear(); }

  addRow(model: string, name: string): HTMLElement {
    const row = element('div', 'settings-billing-controls');
    const toggle = button('', 'settings-balance-switch', () => {
      const preference = this.preference(model);
      if (!preference || toggle.getAttribute('aria-disabled') === 'true') return;
      this.submit(model, { balance: !preference.balance }, false);
    });
    toggle.dataset.modelFocus = `billing:${model}:balance`;
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-label', t('Use balance when {0} runs out of quota', name));
    toggle.append(element('span', 'settings-switch-caption', t('Use balance')), element('span', 'settings-balance-switch-track'));
    const settings = button('', 'icon-button', () => this.openEditor(model, name, settings));
    settings.title = t('Billing settings for {0}', name);
    settings.setAttribute('aria-label', settings.title);
    settings.dataset.modelFocus = `billing:${model}:settings`;
    settings.append(icon('settings-gear'), element('span', '', t('Billing settings')));
    row.append(toggle, settings);
    this.controls.set(model, { row, toggle, settings });
    this.paintRow(model);
    return row;
  }

  private preference(model: string): ModelBillingPreference | undefined {
    return this.state.snapshot?.preferences.find(item => item.model === model);
  }

  private action(action: 'recharge' | 'refresh' | 'plans'): void {
    this.notice = '';
    this.post({ type: 'settings-model-billing-action', action, scope: this.state.scope });
  }

  private submit(model: string, change: Partial<ModelBillingChange>, dialog: boolean): void {
    if (this.pending || this.state.saving || !this.state.scope) return;
    const id = crypto.randomUUID();
    this.pending = { id, model, dialog };
    this.notice = this.error.textContent = '';
    this.error.hidden = true;
    this.paint();
    this.post({ type: 'settings-model-billing-update', requestId: id, scope: this.state.scope, model, change });
  }

  private paintRow(model: string): void {
    const controls = this.controls.get(model);
    if (!controls) return;
    const { row, toggle, settings } = controls;
    const preference = this.preference(model);
    row.hidden = !preference;
    if (!preference) return;
    const saving = this.state.saving ?? this.pending?.model;
    const busy = !!saving;
    const unavailable = !preference.balanceAvailable && !preference.balance;
    toggle.setAttribute('aria-checked', String(preference.balance));
    toggle.setAttribute('aria-disabled', String(busy || unavailable));
    toggle.setAttribute('aria-busy', String(saving === model && !this.pending?.dialog));
    toggle.title = unavailable ? t('Balance billing is unavailable for this model.') : t('Use balance when out of quota');
    toggle.setAttribute('aria-description', toggle.title);
    settings.setAttribute('aria-disabled', String(busy));
  }

  private paint(): void {
    const { scope, snapshot, loading, failed } = this.state;
    this.element.hidden = !scope;
    this.element.setAttribute('aria-busy', String(!!loading));
    renderBalanceAmount(this.amount, snapshot ? dollars.format(snapshot.balance) : '—');
    const cents = snapshot?.balanceCreditCnyCents;
    const conversion = cents ? t('$1 in credits = {0}', new Intl.NumberFormat(locale(), { style: 'currency', currency: 'CNY' }).format(cents / 100)) : '';
    setText(this.detail, conversion);
    this.detail.hidden = !this.detail.textContent;
    this.topUp.disabled = !snapshot?.canRecharge;
    const note = !snapshot || snapshot.canRecharge ? '' :
      snapshot.editable && !snapshot.preferences.some(pref => pref.balanceAvailable)
        ? t('No models currently support balance billing.')
        : t('Top-ups are unavailable on this server.');
    setText(this.rechargeNote, note);
    this.rechargeNote.hidden = !note;
    this.topUp.title = note || (snapshot?.canRecharge ? t('Open the top-up form in your browser') : '');
    if (note) this.topUp.setAttribute('aria-describedby', this.rechargeNote.id);
    else this.topUp.removeAttribute('aria-describedby');
    this.retry.hidden = !failed;
    this.retry.disabled = !!loading;
    this.status.classList.toggle('setting-error', !!(failed || this.notice));
    setText(this.status, this.notice || (failed
      ? snapshot ? t('Unable to refresh AI billing. Showing previous data.') : t('Unable to load AI billing.')
      : snapshot && !snapshot.editable ? t('Billing settings are available on the Server website.')
      : t('Plans are used first. Balance billing only applies to models you enable.')));
    for (const model of this.controls.keys()) this.paintRow(model);
    this.updateSave();
  }

  private updateSave(): void {
    const draft = this.draft;
    if (!draft) return;
    const busy = !!this.pending?.dialog;
    this.accountDefault.disabled = this.cancel.disabled = busy;
    for (const control of this.priority.querySelectorAll('button')) {
      control.setAttribute('aria-disabled', String(busy || control.dataset.limit === 'true'));
    }
    this.reset.disabled = busy || !draft.order.length;
    this.save.disabled = busy || (this.accountDefault.checked === draft.model.isDefault &&
      JSON.stringify(draft.order) === JSON.stringify(draft.model.order));
    this.save.setAttribute('aria-busy', String(busy));
  }

  private openEditor(model: string, name: string, trigger: HTMLButtonElement): void {
    const preference = this.preference(model);
    if (!preference || this.pending || this.state.saving || this.dialog.open) return;
    this.draft = { model: preference, order: [...preference.order], trigger };
    this.title.textContent = t('Billing settings for {0}', name);
    this.error.hidden = true;
    this.accountDefault.checked = preference.isDefault;
    this.renderPriority();
    this.dialog.showModal();
  }

  private renderPriority(focus?: { id: string; step: number }): void {
    const draft = this.draft;
    if (!draft) return;
    const byId = new Map(draft.model.plans.map(plan => [plan.id, plan]));
    const order = Array.from(new Set([...draft.order, ...draft.model.defaultOrder, ...byId.keys()]));
    const dates = new Intl.DateTimeFormat(locale(), { dateStyle: 'medium' });
    let nextFocus: HTMLButtonElement | undefined;
    this.priority.replaceChildren();
    this.reset.hidden = order.length < 2 && !draft.order.length;
    if (!order.length) this.priority.append(element('li', 'settings-billing-empty muted', t('No plans for this model.')));
    for (const [index, id] of order.entries()) {
      const plan = byId.get(id)!;
      const item = element('li');
      const description = element('div');
      const expiry = plan.expiresAt && Number.isFinite(Date.parse(plan.expiresAt))
        ? t('Expires {0}', dates.format(new Date(plan.expiresAt))) : t('No expiry');
      description.append(element('strong', '', plan.name), element('small', 'muted', expiry));
      item.append(element('span', 'settings-billing-position', String(index + 1)), description);
      for (const step of order.length > 1 ? [-1, 1] : []) {
        const direction = step < 0 ? 'arrow-up' : 'arrow-down';
        const label = step < 0 ? t('Move {0} up', plan.name) : t('Move {0} down', plan.name);
        const control = button('', 'icon-button', () => {
          if (control.getAttribute('aria-disabled') === 'true') return;
          const sorted = [...order];
          [sorted[index], sorted[index + step]] = [sorted[index + step]!, id];
          draft.order = sorted;
          this.renderPriority({ id, step });
        });
        control.title = label;
        control.setAttribute('aria-label', label);
        control.dataset.limit = String(index + step < 0 || index + step >= order.length);
        control.append(icon(direction));
        if (focus?.id === id && focus.step === step) nextFocus = control;
        item.append(control);
      }
      this.priority.append(item);
    }
    this.updateSave();
    nextFocus?.focus({ preventScroll: true });
    nextFocus?.scrollIntoView({ block: 'nearest' });
  }

  closeEditor(restoreFocus = false): void {
    if (this.dialog.open) this.dialog.close();
    if (restoreFocus && this.draft) {
      (this.controls.get(this.draft.model.model)?.settings ?? this.draft.trigger).focus({ preventScroll: true });
    }
    this.draft = undefined;
  }

  handle(message: { type: string; state?: ModelBillingState; requestId?: string; error?: string }): boolean {
    if (message.type === 'settings-model-billing' && message.state) {
      if (message.state.scope !== this.state.scope) {
        if (this.state.scope) this.resetDetails();
        this.pending = undefined;
        this.notice = '';
        this.closeEditor();
      }
      this.state = message.state;
      if (this.draft && !this.preference(this.draft.model.model)) this.closeEditor();
      this.paint();
      return true;
    }
    if (message.type !== 'settings-model-billing-result') return false;
    if (this.pending && message.requestId === this.pending.id) {
      const { dialog } = this.pending;
      this.pending = undefined;
      this.notice = message.error ?? '';
      if (dialog && this.dialog.open) {
        if (message.error) {
          this.error.textContent = message.error;
          this.error.hidden = false;
        } else this.closeEditor(true);
      }
      this.paint();
    }
    return true;
  }
}
