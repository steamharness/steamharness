import { locale, t } from './localization';
import { formatContextWindowTokens } from '../../../../shared/project-configuration/model-attributes';
import { SettingsDropdown } from './settings-dropdown';
import { ModelAttributesEditor } from './settings-model-attributes';
import { modelIcon } from './model-icons';
import { modelLongContextPrices, modelPriceLine, renderPlanOffer } from './settings-model-prices';
import { SettingsModelBilling } from './settings-model-billing';
import type { ListedModel, UserModelCapability, UserModelDetails } from '../src/user-model-catalog-types';
import type { AgentModelAttributes, UserModelEntry, UserModelsState } from '../src/user-model-types';

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className = ''): HTMLElementTagNameMap[K] {
  const result = document.createElement(tag); result.className = className;
  if (text !== undefined) result.textContent = text;
  return result;
}

function icon(name: string): HTMLElement {
  const result = node('span', undefined, `codicon codicon-${name}`); result.setAttribute('aria-hidden', 'true'); return result;
}

function modelCapabilities(details?: UserModelDetails): HTMLElement {
  const capabilityLabels: [UserModelCapability, string][] = [
    ['vision', t('Vision')], ['webSearch', t('Web search')], ['reasoning', t('Model reasoning')], ['toolCalling', t('Tool calling')],
  ];
  const capabilities = node('div', undefined, 'settings-model-capabilities');
  for (const [key, label] of capabilityLabels) {
    if (details?.capabilities?.[key]) capabilities.append(node('span', label, 'settings-model-capability'));
  }
  return capabilities;
}

const protocols = [
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'openai-completions', label: 'OpenAI Chat Completions' },
  { value: 'anthropic-messages', label: 'Anthropic Messages' },
];

/** Secrets live solely in a transient password input. */
export class SettingsModels {
  private state: UserModelsState = { revision: 0, entries: [], systemAvailable: false };
  private listSignature?: string;
  private readonly list = node('div', undefined, 'settings-model-list');
  private readonly status = node('p', '', 'muted settings-model-status');
  private readonly error = node('p', '', 'setting-error');
  private readonly add = node('button', undefined, 'settings-model-add');
  private readonly dialog = node('dialog', undefined, 'settings-model-dialog');
  private readonly form = node('form', undefined, 'settings-model-form');
  private readonly fields = node('div', undefined, 'settings-model-fields');
  private readonly title = node('h2');
  private readonly description = node('p', '', 'muted');
  private readonly formError = node('p', '', 'settings-model-form-error');
  private readonly formStatus = node('span', '', 'muted');
  private readonly attributesEditor = new ModelAttributesEditor();
  private readonly importSettings = node('button', t('Import System AI settings'), 'secondary');
  private readonly close = node('button', undefined, 'icon-button');
  private readonly inputs = new Map<string, HTMLInputElement>();
  private readonly selects = new Map<string, { button: HTMLButtonElement; dropdown: SettingsDropdown; row: HTMLElement }>();
  private readonly save = node('button', t('Save'), 'primary');
  private readonly cancel = node('button', t('Cancel'), 'secondary');
  private readonly refresh = node('button', undefined, 'secondary icon-button');
  private readonly header = node('div', undefined, 'settings-model-header');
  private readonly headerActions = node('div', undefined, 'settings-model-actions');
  private readonly subtitle = node('h2', t('Your models'));
  private readonly catalogueStatus = node('p', '', 'muted');
  private readonly account = node('button', undefined, 'text-button settings-model-account');
  private readonly billing: SettingsModelBilling;
  private readonly collapsed = new Set<string>();
  private readonly expandedModels = new Set<string>();
  private catalogRequest?: string;
  private importRequest?: string;
  private pending?: { id: string; action: string; trigger: HTMLButtonElement };
  private editing?: { id: string; revision: number };
  private confirmation?: string;
  private returnFocus?: HTMLElement;
  private returnModelId?: string;
  constructor(private readonly root: HTMLElement, private readonly post: (message: unknown) => void, private readonly changed: () => void, intro: HTMLElement) {
    this.billing = new SettingsModelBilling(post, () => {
      this.expandedModels.clear();
      for (const details of this.list.querySelectorAll<HTMLDetailsElement>('.settings-priced-details[open]')) {
        details.open = false;
      }
    });
    this.add.append(icon('add'), node('span', t('Add model')));
    this.add.type = 'button'; this.add.addEventListener('click', () => this.edit(undefined, this.add));
    this.refresh.type = this.account.type = 'button';
    this.refresh.title = t('Refresh models and prices');
    this.refresh.setAttribute('aria-label', this.refresh.title);
    this.refresh.append(icon('refresh'));
    this.refresh.addEventListener('click', () => this.loadCatalog());
    this.account.title = t('Manage AI account');
    this.account.append(node('span', t('Balance and plans')), icon('chevron-right'));
    this.account.addEventListener('click', () => this.post({ type: 'settings-models-account' }));
    this.headerActions.append(this.account, this.refresh, this.add);
    this.header.append(this.subtitle, this.headerActions);
    this.status.setAttribute('role', 'status'); this.status.setAttribute('aria-live', 'polite');
    this.error.setAttribute('role', 'alert'); this.error.hidden = true;
    this.title.id = 'user-model-dialog-title'; this.description.id = 'user-model-dialog-description';
    this.dialog.setAttribute('aria-labelledby', this.title.id); this.dialog.setAttribute('aria-describedby', this.description.id);
    const heading = node('div'); heading.append(this.title, this.description);
    const dialogHeader = node('header', undefined, 'settings-model-dialog-header');
    this.close.type = 'button'; this.close.setAttribute('aria-label', t('Close')); this.close.title = t('Close'); this.close.append(icon('close'));
    this.close.addEventListener('click', () => { if (!this.pending) this.dismiss(); });
    dialogHeader.append(heading, this.close);
    this.input('name', t('Name'));
    const catalogActions = node('div', undefined, 'settings-model-catalog');
    catalogActions.hidden = true;
    this.catalogueStatus.setAttribute('role', 'status');
    catalogActions.append(this.catalogueStatus);
    this.select('apiKind', t('API protocol'), () => undefined);
    this.input('baseUrl', t('Base URL'), 'url');
    const modelId = this.input('model', t('Model ID'));
    this.importSettings.type = 'button';
    this.importSettings.addEventListener('click', () => this.importAttributes());
    modelId.parentElement!.append(this.importSettings);
    modelId.addEventListener('input', () => this.busy());
    const key = this.input('apiKey', t('API key'), 'password'); key.required = false; key.autocomplete = 'new-password';
    const note = node('p', t('API keys are saved securely. Leave the key empty when editing to keep the saved key.'), 'muted');
    note.id = 'user-model-key-note'; key.setAttribute('aria-describedby', note.id);
    key.parentElement!.append(note);
    this.fields.append(this.attributesEditor.element);
    this.save.type = 'submit'; this.cancel.type = 'button';
    this.cancel.addEventListener('click', () => this.dismiss());
    this.formError.setAttribute('role', 'alert'); this.formError.hidden = true;
    this.formStatus.setAttribute('role', 'status'); this.formStatus.setAttribute('aria-live', 'polite');
    const actions = node('div', undefined, 'settings-model-actions'); actions.append(this.cancel, this.save);
    const footer = node('footer', undefined, 'settings-model-dialog-footer'); footer.append(this.formError, this.formStatus, actions);
    this.form.append(dialogHeader, this.fields, footer); this.dialog.append(this.form);
    this.fields.addEventListener('invalid', event => {
      if (event.target instanceof Node && this.attributesEditor.element.contains(event.target)) this.attributesEditor.element.open = true;
    }, true);
    this.form.addEventListener('submit', event => { event.preventDefault(); this.submit(); });
    this.dialog.addEventListener('cancel', event => { event.preventDefault(); if (!this.pending) this.dismiss(); });
    root.append(this.header, intro, this.status, this.error, catalogActions, this.billing.element, this.list, this.dialog, this.billing.dialog);
    // Don't paint a temporary "No models" card before the host's first snapshot.
    this.refresh.hidden = this.account.hidden = true;
    this.root.setAttribute('aria-busy', 'true');
  }
  showPageTitle(title: HTMLElement, home: HTMLElement, selected: boolean): void {
    // The toolbar belongs on the title line. In search results the page keeps
    // its own heading and this section uses the smaller heading instead.
    const target = selected ? this.header : home;
    this.subtitle.hidden = selected;
    if (title.parentElement === target) return;
    if (selected) target.prepend(title);
    else target.append(title);
  }
  private input(key: string, label: string, type = 'text'): HTMLInputElement {
    const row = node('div', undefined, `settings-model-field settings-model-field-${key}`); const caption = node('label', label);
    const input = node('input'); input.type = type; input.id = `user-model-${key}`; caption.htmlFor = input.id;
    input.required = true; input.maxLength = key === 'apiKey' ? 16384 : key === 'baseUrl' ? 2048 : 200;
    input.spellcheck = false; input.autocomplete = 'off'; row.append(caption, input); this.fields.append(row); this.inputs.set(key, input);
    if (key === 'name') input.placeholder = t('e.g. My coding model');
    if (key === 'baseUrl') input.placeholder = 'https://api.example.com/v1';
    if (key === 'model') input.placeholder = t('Model identifier from your provider');
    return input;
  }
  private select(key: string, label: string, change: () => void): void {
    const row = node('div', undefined, `settings-model-field settings-model-field-${key}`); const caption = node('label', label);
    const button = node('button'); button.id = `user-model-${key}`; caption.htmlFor = button.id; button.setAttribute('aria-label', label);
    const dropdown = new SettingsDropdown(button, change, false, this.dialog); row.append(caption, button); this.fields.append(row);
    this.selects.set(key, { button, dropdown, row });
  }
  private value(key: string): string {
    return this.selects.get(key)!.button.value;
  }
  closeDropdowns(): void { for (const { dropdown } of this.selects.values()) dropdown.close(); }
  closeEditor(): void { this.dismiss(false); this.billing.closeEditor(); }
  get awaitingContent(): boolean {
    return !this.listSignature || !!this.state.catalogLoading || !!(this.state.plans?.loading && !this.state.plans.catalog);
  }
  matches(query: string): boolean {
    return !!this.state.configuredModels?.some(entry => [entry.name, entry.id, entry.source].join(' ').toLocaleLowerCase().includes(query))
      || this.state.entries.some(entry => [entry.name, entry.model,
      entry.source === 'system' ? this.state.providerNames?.[entry.id] : `${entry.apiKind} ${entry.baseUrl}`]
      .join(' ').toLocaleLowerCase().includes(query));
  }
  private dismiss(restoreFocus = true): void {
    this.closeDropdowns(); this.editing = undefined;
    this.importRequest = undefined;
    for (const input of this.inputs.values()) input.value = '';
    if (this.dialog.open) this.dialog.close();
    if (restoreFocus) {
      const edit = this.returnModelId ? this.list.querySelector<HTMLButtonElement>(`[data-model-id="${CSS.escape(this.returnModelId)}"] [aria-label="${t('Edit')}"]`) : undefined;
      (this.returnFocus?.isConnected ? this.returnFocus : edit ?? this.add).focus({ preventScroll: true });
    }
    this.returnFocus = undefined; this.returnModelId = undefined;
  }
  private edit(entry?: UserModelEntry, trigger?: HTMLElement): void {
    if (this.pending || entry?.source === 'system') return;
    this.editing = { id: entry?.id ?? crypto.randomUUID(), revision: this.state.revision };
    this.returnFocus = trigger; this.returnModelId = entry?.id; this.error.hidden = this.formError.hidden = true; this.formStatus.textContent = ''; this.confirmation = undefined;
    this.title.textContent = entry ? t('Edit model') : t('Add model');
    for (const [key, input] of this.inputs) input.value = key === 'apiKey' ? '' : String(entry && key in entry ? entry[key as keyof UserModelEntry] : '');
    this.selects.get('apiKind')!.dropdown.update(protocols, entry?.source === 'third-party' ? entry.apiKind : 'openai-responses');
    const attributes = entry ? this.state.customModelAttributes?.[entry.id] : undefined;
    this.attributesEditor.write(attributes);
    this.attributesEditor.element.open = attributes !== undefined;
    this.description.textContent = t('Connect your provider to use this model across your projects.');
    this.busy(); this.dialog.showModal(); this.fields.scrollTop = 0; this.inputs.get('name')!.focus({ preventScroll: true });
  }
  private loadCatalog(): void {
    if (this.catalogRequest) return;
    this.catalogRequest = crypto.randomUUID();
    this.busy();
    this.post({ type: 'settings-models', action: 'catalog', requestId: this.catalogRequest });
  }
  private submit(): void {
    if (!this.editing || this.pending || this.importRequest || !this.form.reportValidity()) return;
    let attributes: AgentModelAttributes;
    try { attributes = this.attributesEditor.read(); }
    catch {
      this.attributesEditor.element.open = true;
      this.fail(t('Check the model capabilities, limits, costs and thinking levels.'));
      return;
    }
    const model = { id: this.editing.id, name: this.inputs.get('name')!.value.trim(), source: 'third-party',
      apiKind: this.value('apiKind'), baseUrl: this.inputs.get('baseUrl')!.value.trim(), model: this.inputs.get('model')!.value.trim(), apiKey: this.inputs.get('apiKey')!.value };
    this.request('save', { model, attributes, revision: this.editing.revision }, this.save);
    this.inputs.get('apiKey')!.value = '';
  }
  private importAttributes(): void {
    const modelId = this.inputs.get('model')!.value.trim();
    if (!modelId || !this.editing || this.importRequest || this.pending) return;
    this.importRequest = crypto.randomUUID();
    this.formError.hidden = true;
    this.formStatus.textContent = '';
    this.closeDropdowns();
    this.busy();
    this.post({ type: 'settings-models', action: 'import-attributes', modelId, requestId: this.importRequest });
  }
  private fail(message: string): void {
    const error = this.dialog.open ? this.formError : this.error; error.textContent = message; error.hidden = false;
  }
  private request(action: string, data: object, trigger: HTMLButtonElement): void {
    if (this.pending) return;
    const requestId = crypto.randomUUID();
    this.pending = { id: requestId, action, trigger };
    trigger.setAttribute('aria-busy', 'true');
    this.status.textContent = t('Saving...');
    this.formStatus.textContent = '';
    this.error.hidden = this.formError.hidden = true;
    this.closeDropdowns();
    this.post({ type: 'settings-models', action, requestId, revision: this.state.revision, ...data }); this.busy();
  }
  private busy(): void {
    this.add.disabled = !!this.pending;
    this.importSettings.hidden = !this.state.canImportAttributes;
    for (const control of this.form.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>('input,button,select')) {
      const isDismissControl = control === this.close || control === this.cancel;
      control.disabled = !!this.pending || (!!this.importRequest && !isDismissControl) || !!control.closest('[hidden]');
    }
    if (!this.inputs.get('model')?.value.trim()) this.importSettings.disabled = true;
    this.importSettings.setAttribute('aria-busy', String(!!this.importRequest));
    const refreshing = !!this.catalogRequest || !!this.state.catalogLoading;
    this.refresh.disabled = !!this.pending || refreshing;
    this.refresh.classList.toggle('refreshing', refreshing);
    this.refresh.setAttribute('aria-busy', String(refreshing));
    this.list.querySelector('.settings-model-plans')?.setAttribute('aria-busy', String(!!this.state.plans?.loading));
    this.form.setAttribute('aria-busy', String(!!this.pending || !!this.importRequest));
    for (const button of this.list.querySelectorAll<HTMLButtonElement>('button')) {
      if (button.closest('.settings-billing-controls')) continue;
      const retry = button.dataset.modelFocus === 'plans:retry';
      if (retry) button.setAttribute('aria-busy', String(!!this.state.plans?.loading));
      button.disabled = !!this.pending || retry && !!this.state.plans?.loading;
    }
    this.root.setAttribute('aria-busy', String(!!this.pending || refreshing));
  }
  private planLink(label: string, href: string): HTMLAnchorElement | undefined {
    const url = URL.parse(href);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    const link = node('a', label); link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.dataset.modelFocus = `plan:${url.href}`;
    link.append(icon('link-external'));
    return link;
  }
  private renderBuiltInEmpty(cell: HTMLTableCellElement): void {
    const content = node('div', undefined, 'settings-model-built-in-empty');
    const plans = this.state.plans;
    const message = node('p', this.state.catalogError ?? (plans
      ? t('No built-in models available.') : t('No system AI models available. Check your signed-in account and AI subscription.')),
    this.state.catalogError ? 'setting-error' : 'muted');
    message.setAttribute('role', 'status'); content.append(message); cell.append(content);
    this.renderPlans(content);
  }

  private renderPlans(content: HTMLElement): void {
    const plans = this.state.plans;
    if (!plans) return;
    const section = node('section', undefined, 'settings-model-plans');
    const heading = node('h3', t('Available AI plans')); heading.id = 'settings-model-plans-title';
    section.setAttribute('aria-labelledby', heading.id);
    const header = node('header'); header.append(heading);
    const all = plans.catalog && this.planLink(t('View all plans'), plans.catalog.url);
    if (all) header.append(all);
    section.append(header); content.append(section);
    if (plans.loading && !plans.catalog && !plans.failed) {
      heading.classList.add('refreshing');
      heading.append(icon('loading'));
      return;
    }
    const offers = node('ul');
    for (const plan of plans.catalog?.offers ?? []) {
      const link = this.planLink(plan.name, plan.url);
      if (!link) continue;
      offers.append(renderPlanOffer(plan, link));
    }
    const hasOffers = !!offers.childElementCount;
    if (plans.failed || !hasOffers) {
      const status = node('p', plans.failed
        ? hasOffers ? t('Unable to refresh AI plans. Showing previous results.') : t('Unable to load AI plans.')
        : t('No AI plans are currently available.'), 'muted');
      status.setAttribute('role', 'status');
      if (plans.failed) {
        const retry = node('button', t('Retry'), 'text-button'); retry.type = 'button'; retry.dataset.modelFocus = 'plans:retry';
        retry.addEventListener('click', () => this.post({ type: 'retry-model-plans' }));
        const feedback = node('div', undefined, 'settings-model-plan-feedback'); feedback.append(status, retry); section.append(feedback);
      } else section.append(status);
    }
    if (hasOffers) section.append(offers);
  }
  // A public listing has no authority to select a model. Only the separate
  // runtime entry can supply the local ID for a default-model operation.
  private renderConfigured(listed: ListedModel[]): void {
    const group = node('section', undefined, 'settings-priced-models');
    group.dataset.modelGroup = 'system';
    const header = node('header');
    const toggle = node('button');
    toggle.type = 'button';
    const expanded = !this.collapsed.has('system');
    toggle.dataset.modelFocus = 'group:system';
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.append(icon(expanded ? 'chevron-down' : 'chevron-right'), node('span', t('Built-in models')), node('small', String(listed.length), 'muted'));
    toggle.addEventListener('click', () => {
      if (expanded) this.collapsed.add('system'); else this.collapsed.delete('system');
      this.render();
    });
    header.append(toggle, node('span', t('Effective prices per 1M tokens'), 'muted'));
    group.append(header);
    if (expanded && !listed.length) group.append(node('p', t('No built-in models available.'), 'muted'));
    const numbers = new Intl.NumberFormat(locale());
    const rows = node('div', undefined, 'settings-priced-rows');
    const showFactors = listed.some(model => model.price && model.price.multiplier !== 1);
    rows.classList.toggle('with-factors', showFactors);
    if (expanded && listed.length) {
      const labels = node('div', undefined, 'settings-priced-labels');
      labels.setAttribute('aria-hidden', 'true');
      const rates = node('div', undefined, 'settings-rate-labels');
      for (const label of [t('Input'), t('Output'), t('Cache read'), t('Cache write')]) rates.append(node('span', label));
      labels.append(node('span', t('Model')), rates);
      if (showFactors) labels.append(node('span', t('Multiplier'), 'settings-factor-label'));
      labels.append(node('span', t('Use balance'), 'settings-billing-label'));
      rows.append(labels);
      group.append(rows);
    }
    for (const [index, model] of (expanded ? listed : []).entries()) {
      const match = this.state.entries.find(entry => entry.source === 'system' && entry.model === model.id);
      const available = model.available && !!match;
      const card = node('article', undefined, 'settings-priced-model');
      const line = node('div', undefined, 'settings-priced-line');
      const identity = node('div', undefined, 'settings-priced-identity');
      const logo = node('span', undefined, 'settings-priced-logo');
      logo.append(modelIcon(model.id, 'sparkle'));
      const top = node('div', undefined, 'settings-priced-title');
      const name = node('strong', model.name);
      name.id = `settings-listed-model-${index}`;
      card.setAttribute('aria-labelledby', name.id);
      top.append(name);
      if (available && match) {
        card.dataset.modelId = match.id;
        if (match.id === this.state.entries[0]?.id) {
          card.classList.add('is-default');
          const badge = node('span', undefined, 'settings-model-default');
          badge.title = t('Default model');
          badge.append(icon('star-full'), node('span', t('Default')));
          top.append(badge);
        } else {
          const makeDefault = node('button', undefined, 'icon-button settings-priced-star');
          makeDefault.type = 'button'; makeDefault.dataset.modelFocus = match.id + ':default';
          makeDefault.title = t('Set as default');
          makeDefault.setAttribute('aria-label', makeDefault.title);
          makeDefault.append(icon('star-empty'));
          makeDefault.addEventListener('click', () => this.request('default', { id: match.id }, makeDefault));
          top.append(makeDefault);
        }
      }
      const source = model.balance ? t('Account balance') : model.source;
      const statusText = available ? (source ? t('Billed to: {0}', source) : t('Available'))
        : model.temporarilyUnavailable || model.available ? t('Temporarily unavailable') : t('No available quota');
      const status = node('span', statusText, 'settings-priced-status');
      status.classList.toggle('unavailable', !available);
      const plans = model.plansUrl && this.planLink(t('Find plans'), model.plansUrl);
      if (plans) plans.setAttribute('aria-label', t('Find plans for {0}', model.name));
      const byline = node('div', undefined, 'settings-priced-source muted');
      byline.append(status);
      if (!available && plans) byline.append(plans);
      identity.append(logo, top, byline);
      line.append(identity, modelPriceLine(model));
      if (showFactors) {
        const factor = node('span', undefined, 'settings-model-factor');
        factor.classList.toggle('standard', !model.price || model.price.multiplier === 1);
        factor.title = t('The prices shown already include this multiplier.');
        factor.append(node('span', t('Multiplier')), model.price ? model.price.multiplier + '×' : '—');
        line.append(factor);
      }
      line.append(this.billing.addRow(model.id, model.name));

      // Cache details by model, not by position, so a price refresh or a new
      // default cannot accidentally open a different model's specifications.
      const details = node('details', undefined, 'settings-priced-details');
      const summary = node('summary');
      summary.title = t('Model details for {0}', model.name);
      summary.setAttribute('aria-label', summary.title);
      summary.dataset.modelFocus = 'details:' + model.id;
      summary.append(icon('chevron-down'));
      const meta = node('div', undefined, 'settings-priced-meta muted');
      meta.append(node('code', model.id));
      const badges = modelCapabilities(model.details);
      if (badges.childElementCount) meta.append(badges);
      const effectiveContextWindow = model.details?.contextWindow ?? model.details?.contextWindowOptions?.[0];
      if (model.details?.contextWindowOptions && model.details.contextWindowOptions.length > 1) {
        meta.append(node('span', t('Context window') + ' ' + model.details.contextWindowOptions.map(formatContextWindowTokens).join(' / ')));
      } else if (effectiveContextWindow) {
        meta.append(node('span', t('Context window') + ' ' + numbers.format(effectiveContextWindow)));
      }
      if (model.details?.maxTokens) meta.append(node('span', t('Max output') + ' ' + numbers.format(model.details.maxTokens)));
      if (model.price && !showFactors) meta.append(node('span', t('Price multiplier: {0}×', model.price.multiplier)));
      if (available && plans) meta.append(plans);
      details.append(summary, meta);
      const longContextPrices = modelLongContextPrices(model);
      if (longContextPrices) details.append(longContextPrices);
      details.dataset.model = model.id;
      details.open = this.expandedModels.has(model.id);
      card.append(line, details);
      rows.append(card);
    }
    this.list.append(group);
  }

  private applyState(state: UserModelsState): void {
    // A focus check can send both the model and plan snapshots. Keep the
    // existing controls, text selection and scroll anchors until data changes.
    const { catalogLoading, plans, ...content } = state;
    const initialLoad = !!catalogLoading && !state.configuredModels &&
      !state.entries.some(entry => entry.source === 'system') && !plans?.catalog;
    const signature = JSON.stringify([content, initialLoad, plans?.catalog ? { ...plans, loading: false } : plans]);
    this.state = { ...state, catalogLoading: initialLoad };
    if (signature === this.listSignature) {
      this.busy();
      return;
    }
    this.listSignature = signature;
    this.render();
    this.changed();
  }

  private render(): void {
    const focused = this.list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.modelFocus : undefined;
    const previousScroll = this.list.querySelector('.settings-model-table-viewport')?.scrollLeft ?? 0;
    this.refresh.hidden = !this.state.systemAvailable;
    this.billing.setDefaultModel(this.state.entries[0]?.name);
    const listed = this.state.systemAvailable ? this.state.configuredModels : undefined;
    const hasBuiltIns = !!listed || this.state.entries.some(entry => entry.source === 'system');
    this.catalogueStatus.textContent = hasBuiltIns ? this.state.catalogError ?? '' : '';
    this.catalogueStatus.classList.toggle('setting-error', !!this.state.catalogError);
    this.account.hidden = !this.state.systemAvailable || (hasBuiltIns && !listed);
    this.catalogueStatus.parentElement!.hidden = !this.catalogueStatus.textContent;
    // The native toggle event is queued. Read the actual disclosure state
    // before repainting, even when fresh prices arrive in the same task.
    for (const details of this.list.querySelectorAll<HTMLDetailsElement>('.settings-priced-details')) {
      if (details.open) this.expandedModels.add(details.dataset.model!);
      else this.expandedModels.delete(details.dataset.model!);
    }
    this.billing.clearRows();
    this.list.replaceChildren();
    if (this.state.catalogLoading && !this.state.entries.length) {
      this.busy(); return;
    }
    if (!this.state.entries.length && !this.state.systemAvailable) {
      const empty = node('div', undefined, 'settings-card settings-model-empty');
      empty.append(icon('server'), node('h3', t('No models yet')), node('p', t('No models configured. Add a model to start using the Agent.'), 'muted'));
      this.list.append(empty);
      this.busy(); return;
    }
    if (listed) {
      this.renderConfigured(listed);
      if (!this.state.entries.some(entry => entry.source === 'third-party')) {
        const custom = node('section', undefined, 'settings-custom-empty');
        custom.dataset.modelGroup = 'third-party';
        const title = node('h3', t('Custom models'));
        title.prepend(icon('plug'));
        custom.append(title, node('p', t('Add a model to connect your own API key.'), 'muted'));
        this.list.append(custom);
        this.renderPlans(this.list);
        this.busy();
        this.restoreFocus(focused);
        return;
      }
    }
    const viewport = node('div', undefined, 'settings-card settings-model-table-viewport'); viewport.tabIndex = 0;
    if (listed) viewport.classList.add('settings-model-custom-list');
    viewport.setAttribute('role', 'region'); viewport.setAttribute('aria-label', t('Your models'));
    const table = node('table', undefined, 'settings-model-table'); table.setAttribute('aria-label', t('Your models'));
    const head = node('thead'), headings = node('tr');
    const columns = [
      [t('Model'), 'settings-model-column-name'],
      [t('Capabilities'), 'settings-model-column-capabilities'],
      [t('Provider'), 'settings-model-column-provider'],
      [t('Context window')],
      [t('Max output')],
      [t('Actions'), 'settings-model-column-actions'],
    ];
    const numbers = new Intl.NumberFormat(locale());
    for (const [label, className] of columns) {
      const cell = node('th', label, className);
      cell.scope = 'col';
      headings.append(cell);
    }
    head.append(headings); table.append(head); viewport.append(table); this.list.append(viewport);
    const defaultId = this.state.entries[0]?.id;
    for (const sourceKind of this.state.systemAvailable && !listed && !this.state.catalogLoading ? ['system', 'third-party'] : ['third-party']) {
      const body = node('tbody'); body.dataset.modelGroup = sourceKind;
      const group = node('tr', undefined, 'settings-model-group'); const heading = node('th'); heading.colSpan = columns.length; heading.scope = 'rowgroup';
      const label = sourceKind === 'system' ? t('Built-in models') : t('Custom models');
      const entries = this.state.entries.filter(entry => entry.source === sourceKind);
      const toggle = node('button'); toggle.type = 'button'; toggle.setAttribute('aria-expanded', String(!this.collapsed.has(sourceKind)));
      toggle.dataset.modelFocus = `group:${sourceKind}`;
      toggle.append(icon(this.collapsed.has(sourceKind) ? 'chevron-right' : 'chevron-down'), node('span', label), node('small', String(entries.length), 'muted'));
      toggle.addEventListener('click', () => {
        if (this.collapsed.has(sourceKind)) this.collapsed.delete(sourceKind); else this.collapsed.add(sourceKind);
        this.render(); this.list.querySelector<HTMLButtonElement>(`[data-model-group="${sourceKind}"] .settings-model-group button`)?.focus({ preventScroll: true });
      });
      heading.append(toggle); group.append(heading); body.append(group); table.append(body);
      if (this.collapsed.has(sourceKind)) continue;
      if (!entries.length) {
        const row = node('tr'), empty = node('td');
        if (sourceKind === 'system') this.renderBuiltInEmpty(empty);
        else { empty.textContent = t('No custom models configured.'); empty.className = 'muted'; }
        empty.colSpan = columns.length; row.append(empty); body.append(row);
      }
      for (const entry of entries) {
        const row = node('tr', undefined, 'settings-model-row'); row.dataset.modelId = entry.id;
        const name = node('th'); name.scope = 'row';
        const identity = node('div', undefined, 'settings-model-identity');
        const copy = node('div', undefined, 'settings-model-copy');
        const title = node('div', undefined, 'settings-model-name');
        const label = node('strong', entry.name); label.title = entry.name; title.append(label);
        if (entry.id === defaultId) { const badge = node('span', undefined, 'settings-model-default'); badge.append(icon('check'), node('span', t('Default model'))); title.append(badge); }
        copy.append(title);
        if (entry.name !== entry.model) {
          const id = node('code', entry.model, 'settings-model-id muted');
          id.title = entry.model;
          copy.append(id);
        }
        const custom = entry.source === 'third-party' ? this.state.customModelAttributes?.[entry.id] : undefined;
        const details = entry.source === 'system' ? this.state.modelDetails?.[entry.id] : custom && {
          capabilities: { vision: custom.vision ?? custom.input?.includes('image'), reasoning: custom.reasoning, webSearch: custom.webSearch, toolCalling: custom.toolCalling },
          contextWindow: custom.contextWindow, contextWindowOptions: custom.contextWindowOptions ? [...custom.contextWindowOptions] : undefined, maxTokens: custom.maxTokens,
        };
        const capabilities = node('td');
        const badges = modelCapabilities(details);
        capabilities.dataset.label = t('Capabilities');
        capabilities.append(badges.childElementCount ? badges : node('span', '—', 'muted'));
        identity.append(modelIcon(entry.model, entry.source === 'system' ? 'sparkle' : 'plug'), copy); name.append(identity);
        const source = node('td'); const provider = node('div', undefined, 'settings-model-provider');
        if (entry.source === 'system') {
          const label = this.state.providerNames?.[entry.id] ?? t('System AI');
          const name = node('span', label, 'settings-model-source-badge'); name.title = label; provider.append(name);
        } else {
          const protocol = node('span', protocols.find(protocol => protocol.value === entry.apiKind)?.label, 'settings-model-source-badge');
          const endpoint = node('small', entry.baseUrl, 'muted'); endpoint.title = entry.baseUrl;
          provider.append(protocol, endpoint);
        }
        source.append(provider);
        const controls = node('td');
        const actions = node('div', undefined, 'settings-model-actions');
        const button = (label: string, glyph: string, action: (button: HTMLButtonElement) => void, danger = false) => {
          const result = node('button', undefined, `icon-button${danger ? ' settings-model-delete' : ''}`); result.type = 'button'; result.title = label; result.setAttribute('aria-label', label); result.append(icon(glyph));
          result.dataset.modelFocus = `${entry.id}:${glyph}`;
          result.addEventListener('click', () => action(result)); actions.append(result); return result;
        };
        if (entry.id !== defaultId) button(t('Set as default'), 'star-empty', trigger => this.request('default', { id: entry.id }, trigger));
        if (entry.source === 'third-party') {
          button(t('Edit'), 'edit', trigger => this.edit(entry, trigger));
          const deletion = button(this.confirmation === entry.id ? t('Confirm delete') : t('Delete'), 'trash', trigger => {
            if (this.confirmation === entry.id) this.request('delete', { id: entry.id }, trigger);
            else { this.confirmation = entry.id; this.render(); this.list.querySelector<HTMLButtonElement>(`[data-model-id="${CSS.escape(entry.id)}"] .settings-model-delete`)?.focus(); }
          }, true);
          if (this.confirmation === entry.id) { deletion.append(node('span', t('Confirm delete'))); deletion.classList.add('settings-model-confirm'); }
        }
        controls.append(actions); row.append(name, capabilities, source);
        const effectiveContextWindow = details?.contextWindow ?? details?.contextWindowOptions?.[0];
        for (const [index, limit] of [effectiveContextWindow, details?.maxTokens].entries()) {
          const contextLabel = index === 0 && details?.contextWindowOptions && details.contextWindowOptions.length > 1
            ? details.contextWindowOptions.map(formatContextWindowTokens).join(' / ')
            : undefined;
          const value = contextLabel !== undefined
            ? node('td', contextLabel, 'settings-model-token-limit')
            : limit === undefined ? node('td', t('Not provided'), 'muted') : node('td', numbers.format(limit), 'settings-model-token-limit');
          value.dataset.label = index === 0 ? t('Context window') : t('Max output');
          row.append(value);
        }
        row.append(controls); body.append(row);
      }
    }
    if (listed) this.renderPlans(this.list);
    viewport.scrollLeft = previousScroll;
    this.busy();
    this.restoreFocus(focused);
  }
  private restoreFocus(focused?: string): void {
    if (focused) Array.from(this.list.querySelectorAll<HTMLElement>('[data-model-focus]:not(:disabled)'))
      .find(button => button.dataset.modelFocus === focused)?.focus({ preventScroll: true });
  }
  handle(message: any): boolean {
    if (this.billing.handle(message)) {
      const target = this.billing.element.hidden ? this.headerActions : this.billing.footer;
      if (this.account.parentElement !== target) {
        if (target === this.headerActions) target.prepend(this.account);
        else target.append(this.account);
      }
      return true;
    }
    if (message.type === 'settings-models') {
      this.applyState(message.state);
      if (this.state.error) this.fail(this.state.error);
      return true;
    }
    if (message.type === 'settings-model-attributes' && this.importRequest && message.requestId === this.importRequest) {
      this.importRequest = undefined;
      this.formStatus.textContent = '';
      this.busy();
      if (message.message) this.fail(message.message);
      else if (message.attributes) {
        const attributes: AgentModelAttributes = message.attributes;
        if (attributes.name !== undefined) this.inputs.get('name')!.value = attributes.name;
        this.attributesEditor.write(attributes);
        this.attributesEditor.element.open = true;
        this.formStatus.textContent = t('System AI settings applied.');
      }
      return true;
    }
    if (message.type === 'settings-models-result' && message.requestId === this.pending?.id) {
      const { action, trigger } = this.pending!;
      trigger.setAttribute('aria-busy', 'false');
      this.pending = undefined;
      this.applyState(message.state ?? this.state);
      if (message.message) { this.fail(message.message); this.status.textContent = t('Unable to save model.'); }
      else { this.status.textContent = t('Saved'); if (action === 'save' || action === 'delete') this.dismiss(); }
      return true;
    }
    if (message.type === 'settings-model-catalog' && message.requestId === this.catalogRequest) {
      this.catalogRequest = undefined;
      this.applyState(message.state ?? this.state);
      if (!this.state.catalogError) {
        this.catalogueStatus.textContent = message.message ?? '';
        this.catalogueStatus.classList.toggle('setting-error', !!message.message);
        this.catalogueStatus.parentElement!.hidden = !message.message;
      }
      return true;
    }
    return false;
  }
}
