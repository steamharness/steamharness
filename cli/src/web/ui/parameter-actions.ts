import { modelIconClass } from '@steamharness/model-icons';
import { t } from '../localization';
import { projectParamEffectiveValue, projectParamOptions } from '../workflow-types';
import type { Field, ParamLayout, Parameters, ParamState, ParamValues, ParamValue } from '../workflow-types';

type Action = ParamLayout['actions'][number];
type GroupAction = Extract<Action, { kind: 'quick' | 'auxiliary' }>;
interface ActionView { action: Action; button: HTMLButtonElement; label: HTMLSpanElement; summary?: HTMLSpanElement; count?: HTMLElement }
interface ParameterActionOptions {
  current(): { values: ParamValues; states: Record<string, ParamState>; disabled: boolean; loading: boolean; modelConfigurationRequired?: boolean };
  fieldRoot(name: string): HTMLElement;
  onChange(name: string, value: ParamValue): void;
  onReset(names: string[]): void;
  onConfigureModel?(): void;
  projectModel?(id: string): { name: string; model: string } | undefined;
  onOpenUserSetting?(key: string): void;
}

const icon = (name: string): HTMLSpanElement => {
  const element = document.createElement('span');
  element.className = `codicon codicon-${name}`;
  element.ariaHidden = 'true';
  return element;
};

const modelIcon = (model: string, fallback: string): HTMLElement => {
  const brand = modelIconClass(model);
  if (brand) {
    const element = document.createElement('span');
    element.className = brand;
    element.ariaHidden = 'true';
    return element;
  }
  return icon(fallback);
};

// Project-configured Bots have the same model action, without a Studio settings binding.
const isProjectModel = (field: Field, action: GroupAction): boolean =>
  !field.userSetting && field.name === 'model' && action.kind === 'quick' && action.summary?.includes(field.name) === true;

const settingsShortcut = (field: Field): boolean => field.userSetting?.mode === 'fixed' && field.userSetting.key !== 'agent.model';

export function parameterSelectionLabel(field: Field, value: ParamValue | undefined, state?: ParamState): string {
  value = projectParamEffectiveValue(field, value);
  const options = projectParamOptions(field, state);
  if (!options.length) { return field.userSetting ? String(value) : t("No options"); }
  if (Array.isArray(value)) {
    if (value.length > 1) { return t("{0} selected", value.length); }
    value = value[0];
  }
  return options.find((option) => option.value === value)?.label || value || t("Not selected");
}

export class ParameterActions {
  private parameters: Parameters = { fields: [] };
  private readonly views: ActionView[] = [];
  private readonly popup: HTMLDivElement;
  private active?: ActionView & { action: GroupAction };
  private activeParam?: string;
  private quickSignature?: string;
  private layoutFrame?: number;

  constructor(private readonly container: HTMLElement, private readonly options: ParameterActionOptions) {
    this.popup = document.createElement('div');
    this.popup.id = 'parameter-popover';
    this.popup.className = 'parameter-popover';
    this.popup.tabIndex = -1;
    this.popup.hidden = true;
    document.body.append(this.popup);
    document.addEventListener('pointerdown', (event) => {
      if (this.active && !this.popup.contains(event.target as Node) && !this.active.button.contains(event.target as Node)) { this.close(); }
    });
    document.addEventListener('focusin', (event) => {
      if (this.active && !this.popup.contains(event.target as Node) && !this.active.button.contains(event.target as Node)) { this.close(); }
    });
    this.popup.addEventListener('keydown', (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) { return; }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.close(true); return; }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || this.active?.action.kind !== 'quick') { return; }
      const buttons = Array.from(this.popup.querySelectorAll<HTMLButtonElement>('[role=menuitem]:not(:disabled), [role=option]:not(:disabled)'))
        .filter((button) => button.getClientRects().length > 0);
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      if (!buttons.length) { return; }
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next].focus();
    });
    window.addEventListener('resize', () => this.scheduleLayout());
    window.addEventListener('scroll', () => this.position(), true);
    const resize = new ResizeObserver(() => this.scheduleLayout());
    resize.observe(this.container);
    resize.observe(document.querySelector('main')!);
    void document.fonts?.ready.then(() => this.scheduleLayout());
    document.fonts?.addEventListener('loadingdone', () => this.scheduleLayout());
  }

  render(parameters: Parameters): void {
    this.close();
    this.parameters = parameters;
    this.views.length = 0;
    this.container.replaceChildren();
    for (const action of parameters.paramLayout?.actions ?? []) {
      if (action.kind === 'slash') { continue; }
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'param-action';
      button.dataset.paramAction = action.kind;
      button.dataset.actionId = action.kind === 'mode' ? action.name : action.id;
      const label = document.createElement('span');
      label.className = 'param-action-label';
      const view: ActionView = { action, button, label };
      if (action.kind === 'quick') { button.append(icon(action.icon ?? 'settings')); }
      if (action.kind === 'auxiliary') {
        button.append(icon('settings'));
        view.count = document.createElement('small');
      }
      button.append(label);
      if (action.kind === 'quick') {
        view.summary = document.createElement('span'); view.summary.className = 'param-action-summary'; button.append(view.summary);
      }
      if (view.count) { button.append(view.count); }
      if (action.kind !== 'mode') {
        if (action.kind !== 'quick') { button.append(icon('chevron-up')); }
        button.setAttribute('aria-haspopup', action.kind === 'quick' ? 'menu' : 'dialog');
        button.setAttribute('aria-controls', this.popup.id);
        button.setAttribute('aria-expanded', 'false');
      }
      button.addEventListener('click', () => {
        const fixed = action.kind === 'quick' ? this.groupFields(action).filter(settingsShortcut) : [];
        if (fixed.length === 1 && this.groupFields(action as GroupAction).length === 1) {
          this.close(); this.options.onOpenUserSetting?.(fixed[0].userSetting!.key); return;
        }
        if (action.kind === 'quick' && this.needsUserModelSetup(this.groupFields(action))) {
          this.close(); this.options.onOpenUserSetting?.('agent.model'); return;
        }
        if (action.kind === 'quick' && this.groupFields(action).some(field => field.name === 'model' && field.userSetting?.key !== 'agent.model') && this.options.current().modelConfigurationRequired && this.options.onConfigureModel) {
          this.close(); this.options.onConfigureModel(); return;
        }
        if (action.kind === 'mode') {
          const field = this.field(action.name);
          if (!field) { return; }
          const choices = this.visibleOptions(field).filter((option) => !this.options.current().states[field.name]?.options?.[option.value]?.disabled);
          const index = Math.max(0, choices.findIndex((option) => option.value === this.options.current().values[field.name]));
          if (choices.length > 1) { this.options.onChange(field.name, choices[(index + 1) % choices.length].value); }
        } else if (this.active === view) { this.close(true); }
        else { this.open(view as ActionView & { action: GroupAction }); }
      });
      this.container.append(button);
      this.views.push(view);
    }
    this.update();
  }

  private field(name: string): Field | undefined { return this.parameters.fields.find((field) => field.name === name); }
  private visibleOptions(field: Field) {
    const state = this.options.current().states[field.name];
    return projectParamOptions(field, state).filter((option) => state?.options?.[option.value]?.visible !== false);
  }
  private groupFields(action: GroupAction): Field[] {
    return action.params.map((name) => this.field(name)).filter((field): field is Field =>
      !!field && this.options.current().states[field.name]?.visible !== false);
  }
  private needsUserModelSetup(fields: readonly Field[]): boolean {
    return !!this.options.onOpenUserSetting && fields.some(field => field.userSetting?.key === 'agent.model'
      && (!this.options.current().loading || field.userSettingValue === '') && this.visibleOptions(field).length === 0);
  }

  update(): void {
    const { values, states, disabled, loading, modelConfigurationRequired } = this.options.current();
    for (const view of this.views) {
      const { action } = view;
      if (action.kind === 'mode') {
        const field = this.field(action.name);
        const choices = field ? this.visibleOptions(field) : [];
        view.button.hidden = !field || states[action.name]?.visible === false || choices.length < 2;
        view.button.disabled = disabled || loading || states[action.name]?.disabled === true;
        view.label.textContent = field ? `${field.label || field.name}: ${parameterSelectionLabel(field, values[field.name], states[field.name])}` : '';
      } else if (action.kind !== 'slash') {
        const fields = this.groupFields(action);
        const configureUserModel = action.kind === 'quick' && this.needsUserModelSetup(fields);
        const configureModel = configureUserModel || action.kind === 'quick' && fields.some(field => field.name === 'model' && field.userSetting?.key !== 'agent.model') && modelConfigurationRequired && !!this.options.onConfigureModel;
        const userModels = action.kind === 'quick' && fields.some(field => field.userSetting?.key === 'agent.model');
        const shortcut = fields.length === 1 && settingsShortcut(fields[0]);
        view.button.hidden = fields.length === 0;
        view.button.disabled = !shortcut && !userModels && (disabled || !configureModel && (action.kind === 'auxiliary' ? loading : fields.every((field) =>
          states[field.name]?.disabled === true || this.visibleOptions(field).length === 0)));
        const modelField = fields.find(field => field.userSetting?.key === 'agent.model' || isProjectModel(field, action));
        let savedLabel: string | undefined;
        if (action.kind === 'quick' && modelField) {
          const selected = projectParamEffectiveValue(modelField, values[modelField.name]);
          const option = this.visibleOptions(modelField).find(item => item.value === selected);
          // Resolution pauses in read-only views and during a run. Only use the saved
          // presentation while waiting, never turn it into selectable or submitted values.
          const saved = !userModels && typeof selected === 'string' && !states[modelField.name]?.resolvedOptions
            && !modelField.options?.length ? this.options.projectModel?.(selected) : undefined;
          savedLabel = saved?.name;
          const identifier = option?.description || saved?.model || option?.label || String(selected || '');
          const fallback = userModels ? 'sparkle' : action.icon ?? 'settings';
          const leading = view.button.children[0];
          if (leading) leading.className = modelIconClass(identifier) ?? 'codicon codicon-' + fallback;
        }
        const summaries = action.summary?.flatMap(name => {
          const field = fields.find(item => item.name === name);
          if (field && field === modelField && savedLabel) return [savedLabel];
          return field && projectParamEffectiveValue(field, values[field.name])?.length
            ? [parameterSelectionLabel(field, values[field.name], states[field.name])] : [];
        }) ?? [];
        view.label.textContent = action.label;
        view.label.hidden = action.kind === 'quick';
        if (view.summary) { view.summary.textContent = configureModel ? t('Configure model') : summaries.join(' \u00b7 ') || t("Not selected"); }
        if (view.count) { view.count.textContent = String(fields.length); }
        view.button.dataset.configureModel = String(!!configureModel);
        view.button.setAttribute('aria-haspopup', configureModel ? 'dialog' : action.kind === 'quick' ? 'menu' : 'dialog');
        view.button.setAttribute('aria-controls', configureModel ? 'project-information-dialog' : this.popup.id);
        view.button.setAttribute('aria-busy', String(loading && !configureModel && !shortcut));
      }
      const fixed = action.kind === 'quick' && this.groupFields(action).length === 1 && settingsShortcut(this.groupFields(action)[0]);
      const configureUserModel = action.kind === 'quick' && this.needsUserModelSetup(this.groupFields(action));
      if (fixed || configureUserModel) { view.button.removeAttribute('aria-haspopup'); view.button.removeAttribute('aria-controls'); view.button.removeAttribute('aria-expanded'); }
      view.button.title = view.button.ariaLabel = [view.label.textContent, view.summary?.textContent,
        configureUserModel ? t('No available models. Open Settings to add a model.') : fixed ? t('Change in user settings') : undefined].filter(Boolean).join(': ');
    }
    this.scheduleLayout();
    if (this.active) {
      const managesModels = this.active.action.kind === 'quick' && this.groupFields(this.active.action).some(field => field.userSetting?.key === 'agent.model');
      if (disabled && !managesModels || this.active.button.hidden || this.active.button.dataset.configureModel === 'true') { this.close(); }
      else if (this.active.action.kind === 'quick') { this.renderQuick(); }
      else {
        const body = this.popup.querySelector('.parameter-popover-fields')!;
        for (const field of this.groupFields(this.active.action)) {
          const root = this.options.fieldRoot(field.name);
          if (root.parentElement !== body) { body.append(root); }
        }
      }
      this.position();
    }
  }

  private scheduleLayout(): void {
    if (this.layoutFrame !== undefined) { return; }
    this.layoutFrame = requestAnimationFrame(() => {
      this.layoutFrame = undefined;
      this.fitActions();
      this.position();
    });
  }

  private fitActions(): void {
    const available = this.container.clientWidth;
    if (!available) { return; }
    const visible = this.views.filter(view => !view.button.hidden);
    const gap = Number.parseFloat(getComputedStyle(this.container).columnGap) || 0;
    for (const view of visible) { view.button.dataset.iconOnly = 'false'; }
    let width = Math.max(0, visible.length - 1) * gap + visible.reduce((sum, view) => sum + view.button.getBoundingClientRect().width, 0);
    // Measure the current labels so collapsing follows actual available space and declaration order.
    for (const view of [...visible].reverse()) {
      if (width <= available + 0.5) { break; }
      if (view.action.kind !== 'quick') { continue; }
      const expanded = view.button.getBoundingClientRect().width;
      view.button.dataset.iconOnly = 'true';
      width -= expanded - view.button.getBoundingClientRect().width;
    }
  }

  openForField(name: string): boolean {
    const view = this.views.find((view) => (view.action.kind === 'quick' || view.action.kind === 'auxiliary') && view.action.params.includes(name));
    if (!view || view.action.kind === 'mode' || view.action.kind === 'slash') { return false; }
    if (this.field(name) && settingsShortcut(this.field(name)!)) { this.options.onOpenUserSetting?.(this.field(name)!.userSetting!.key); return true; }
    if (this.field(name) && this.needsUserModelSetup([this.field(name)!])) { this.close(); this.options.onOpenUserSetting?.('agent.model'); return true; }
    if (name === 'model' && this.field(name)?.userSetting?.key !== 'agent.model' && this.options.current().modelConfigurationRequired && this.options.onConfigureModel) { view.button.focus(); return true; }
    this.open(view as ActionView & { action: GroupAction }, name);
    return true;
  }

  private open(view: ActionView & { action: GroupAction }, name?: string): void {
    this.close();
    this.active = view;
    this.activeParam = view.action.kind === 'quick' ? name ?? this.groupFields(view.action).find(field => field.userSetting?.key === 'agent.model')?.name : undefined;
    view.button.setAttribute('aria-expanded', 'true');
    this.popup.hidden = false;
    this.popup.dataset.kind = view.action.kind;
    this.popup.ariaLabel = view.action.label;
    this.popup.setAttribute('role', view.action.kind === 'quick' ? 'menu' : 'dialog');
    if (view.action.kind === 'quick') { this.renderQuick(); }
    else {
      const header = document.createElement('div');
      header.className = 'parameter-popover-heading';
      const title = document.createElement('strong');
      title.textContent = view.action.label;
      const close = document.createElement('button');
      close.type = 'button'; close.className = 'icon-button';
      close.title = close.ariaLabel = t("Close parameters");
      close.append(icon('close'));
      close.addEventListener('click', () => this.close(true));
      header.append(title, close);
      const body = document.createElement('div');
      body.className = 'parameter-popover-fields';
      for (const field of this.groupFields(view.action)) { body.append(this.options.fieldRoot(field.name)); }
      this.popup.replaceChildren(header, body);
    }
    this.position();
    if (name && view.action.kind === 'auxiliary') { this.options.fieldRoot(name).querySelector<HTMLElement>('input, select, textarea')?.focus(); }
    else {
      (this.popup.querySelector<HTMLButtonElement>('[role=option][aria-selected=true]:not(:disabled)')
        ?? this.popup.querySelector<HTMLButtonElement>('[role=menuitem]:not(:disabled), button:not(:disabled)'))?.focus();
    }
  }

  close(restoreFocus = false): void {
    const button = this.active?.button;
    button?.setAttribute('aria-expanded', 'false');
    this.active = undefined;
    this.activeParam = undefined;
    this.quickSignature = undefined;
    this.popup.hidden = true;
    if (restoreFocus) { button?.focus(); }
  }

  private renderQuick(): void {
    if (!this.active) { return; }
    const action = this.active.action;
    const fields = this.groupFields(action);
    const single = fields.length === 1;
    const { values, states, disabled, loading } = this.options.current();
    const field = single ? fields[0] : fields.find((field) => field.name === this.activeParam && states[field.name]?.disabled !== true);
    this.activeParam = single ? undefined : field?.name;
    // Conversation snapshots arrive even while the pointer is over an option.
    // Keep the live list (hover, focus and scroll) until its own inputs change.
    const signature = JSON.stringify([this.activeParam, disabled, loading, fields.map(field => {
      const state = states[field.name];
      return [field.name, projectParamEffectiveValue(field, values[field.name]), !!state?.disabled,
        projectParamOptions(field, state).map(option => [option.value, option.label, option.description,
          field.userModelSources?.[option.value], state?.options?.[option.value]?.visible !== false, !!state?.options?.[option.value]?.disabled])];
    })]);
    if (signature === this.quickSignature) return;
    this.quickSignature = signature;
    const focused = this.popup.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.focusKey : undefined;
    const previousScroll = this.popup.querySelector<HTMLElement>('.quick-options-list')?.scrollTop ?? 0;
    const menu = document.createElement('div');
    menu.className = single ? 'quick-panel quick-menu quick-direct' : 'quick-panel quick-menu';
    const title = document.createElement('div');
    title.className = 'parameter-popover-heading'; title.textContent = action.label;
    menu.append(title);
    for (const field of single ? [] : fields) {
      const row = document.createElement('button');
      row.type = 'button'; row.className = 'quick-param-row';
      row.setAttribute('role', 'menuitem'); row.setAttribute('aria-haspopup', 'listbox');
      row.dataset.param = field.name; row.dataset.focusKey = `field:${field.name}`;
      row.disabled = field.userSetting?.key !== 'agent.model' && !settingsShortcut(field)
        && (disabled || loading || states[field.name]?.disabled === true || this.visibleOptions(field).length === 0);
      row.setAttribute('aria-expanded', String(this.activeParam === field.name));
      if (settingsShortcut(field)) { row.removeAttribute('aria-haspopup'); row.removeAttribute('aria-expanded'); row.title = t('Change in user settings'); }
      const label = document.createElement('span'); label.textContent = field.label || field.name;
      const value = document.createElement('span'); value.className = 'quick-param-value';
      value.textContent = parameterSelectionLabel(field, values[field.name], states[field.name]);
      row.append(label, value, icon(settingsShortcut(field) ? 'settings-gear' : 'chevron-right'));
      row.addEventListener('click', () => {
        if (settingsShortcut(field)) { this.close(); this.options.onOpenUserSetting?.(field.userSetting!.key); return; }
        if (this.needsUserModelSetup([field])) { this.close(); this.options.onOpenUserSetting?.('agent.model'); return; }
        this.activeParam = field.name; this.renderQuick(); this.position();
        (this.popup.querySelector<HTMLButtonElement>('[role=option][aria-selected=true]:not(:disabled)')
          ?? this.popup.querySelector<HTMLButtonElement>('[role=option]:not(:disabled)'))?.focus();
      });
      menu.append(row);
    }
    const reset = document.createElement('button');
    reset.type = 'button'; reset.className = 'quick-reset'; reset.setAttribute('role', 'menuitem');
    reset.dataset.focusKey = 'reset'; reset.disabled = disabled || loading || fields.every(field => field.userSetting?.mode === 'fixed');
    reset.textContent = single && fields[0].userSetting ? t('Reset to user settings') : t("Reset options"); reset.append(icon('discard'));
    reset.addEventListener('click', () => { this.activeParam = undefined; this.options.onReset(fields.filter(field => field.userSetting?.mode !== 'fixed').map((field) => field.name)); });
    const panels: HTMLElement[] = [menu];
    if (field) {
      const detail = single ? menu : document.createElement('div');
      if (!single) {
        detail.className = 'quick-panel quick-detail';
        const back = document.createElement('button'); back.type = 'button'; back.className = 'quick-detail-heading';
        back.title = back.ariaLabel = t("Back to {0}", action.label);
        back.append(icon('arrow-left'), document.createTextNode(field.label || field.name));
        back.addEventListener('click', () => {
          this.activeParam = undefined; this.renderQuick(); this.position();
          this.popup.querySelectorAll<HTMLButtonElement>('[data-param]').forEach((button) => { if (button.dataset.param === field.name) { button.focus(); } });
        });
        detail.append(back);
      }
      const list = document.createElement('div'); list.className = 'quick-options-list';
      list.setAttribute('role', 'listbox'); list.ariaLabel = field.label || field.name;
      const multiple = field.multiple || field.control === 'checkboxes';
      if (multiple) { list.setAttribute('aria-multiselectable', 'true'); }
      if (field.userSetting?.key === 'agent.model' && this.visibleOptions(field).length === 0) {
        const hint = document.createElement('div'); hint.className = 'quick-option-row'; hint.setAttribute('role', 'status');
        hint.textContent = loading ? t('Loading...') : t('No available models. Open Settings to add a model.'); list.append(hint);
      }
      const visible = this.visibleOptions(field);
      const groupedModels = field.userSetting?.key === 'agent.model' && !!field.userModelSources;
      const choices = groupedModels ? [...visible.filter(option => field.userModelSources![option.value] === 'system'), ...visible.filter(option => field.userModelSources![option.value] !== 'system')] : visible;
      let previousGroup: 'system' | 'third-party' | undefined;
      for (const option of choices) {
        const source = field.userModelSources?.[option.value] ?? 'third-party';
        if (groupedModels && source !== previousGroup) {
          const heading = document.createElement('div'); heading.className = 'quick-model-group';
          heading.textContent = source === 'system' ? t('Built-in models') : t('Custom models'); heading.setAttribute('role', 'presentation'); list.append(heading);
          previousGroup = source;
        }
        const selected = multiple ? Array.isArray(values[field.name]) && values[field.name].includes(option.value) : projectParamEffectiveValue(field, values[field.name]) === option.value;
        const button = document.createElement('button'); button.type = 'button'; button.className = 'quick-option-row';
        button.setAttribute('role', 'option'); button.setAttribute('aria-selected', String(selected));
        button.dataset.focusKey = `option:${option.value}`;
        button.disabled = disabled || loading || field.userSetting?.mode === 'fixed' || states[field.name]?.disabled === true || states[field.name]?.options?.[option.value]?.disabled === true;
        const check = document.createElement('span'); check.className = 'quick-option-check';
        if (selected) { check.append(icon('check')); }
        const copy = document.createElement('span'); copy.className = 'quick-option-copy';
        const label = document.createElement('span'); label.textContent = option.label || option.value; copy.append(label);
        if (option.description) { const description = document.createElement('small'); description.textContent = option.description; copy.append(description); }
        if (groupedModels || isProjectModel(field, action)) {
          button.append(modelIcon(option.description || option.label || option.value, groupedModels && source === 'third-party' ? 'plug' : 'sparkle'));
        }
        button.append(copy, check);
        button.addEventListener('click', () => {
          const current = this.options.current().values[field.name];
          const next = multiple ? selected ? (Array.isArray(current) ? current : []).filter((value) => value !== option.value)
            : [...(Array.isArray(current) ? current : []), option.value] : option.value;
          if (!multiple) { if (single) { this.close(true); } else { this.activeParam = undefined; } }
          this.options.onChange(field.name, next);
          if (!multiple && !single) {
            this.popup.querySelectorAll<HTMLButtonElement>('[data-param]').forEach((row) => { if (row.dataset.param === field.name) { row.focus(); } });
          }
        });
        list.append(button);
      }
      detail.append(list);
      if (!single) { panels.push(detail); }
    }
    menu.append(reset);
    if (fields.some(field => field.userSetting?.key === 'agent.model')) {
      const manage = document.createElement('button'); manage.type = 'button'; manage.className = 'quick-reset';
      manage.setAttribute('role', 'menuitem'); manage.dataset.focusKey = 'manage-models';
      manage.textContent = t('Add model'); manage.append(icon('add'));
      manage.addEventListener('click', () => { this.close(true); this.options.onOpenUserSetting?.('agent.model'); });
      menu.append(manage);
    }
    this.popup.replaceChildren(...panels);
    const list = this.popup.querySelector<HTMLElement>('.quick-options-list');
    if (list) { list.scrollTop = previousScroll; }
    if (focused) {
      const target = Array.from(this.popup.querySelectorAll<HTMLElement>('[data-focus-key]:not(:disabled)')).find((element) => element.dataset.focusKey === focused);
      (target ?? this.popup.querySelector<HTMLElement>('[role=option][aria-selected=true]:not(:disabled)')
        ?? this.popup.querySelector<HTMLElement>('[role=option]:not(:disabled), [role=menuitem]:not(:disabled)'))?.focus();
    }
  }

  private position(): void {
    if (!this.active) { return; }
    const anchor = this.active.button.getBoundingClientRect();
    const boundary = document.querySelector('main')!.getBoundingClientRect();
    const leftEdge = Math.max(12, boundary.left + 8);
    const rightEdge = Math.min(window.innerWidth - 12, boundary.right - 8);
    const available = Math.max(0, rightEdge - leftEdge);
    const quick = this.active.action.kind === 'quick';
    const modelMenu = quick && this.groupFields(this.active.action).length === 1
      && this.groupFields(this.active.action)[0].userSetting?.key === 'agent.model';
    const width = Math.min(modelMenu ? 320 : quick ? 292 : 336, available);
    let left = Math.min(Math.max(leftEdge, quick ? anchor.right - width : anchor.left), rightEdge - width);
    let total = width;
    let compact = false;
    this.popup.dataset.detailSide = '';
    if (quick && this.activeParam && this.groupFields(this.active.action).length > 1) {
      const detailWidth = Math.min(320, available);
      const placeLeft = left - leftEdge >= detailWidth + 8;
      const placeRight = rightEdge - (left + width) >= detailWidth + 8;
      compact = !placeLeft && !placeRight;
      if (!compact) { if (placeLeft) { left -= detailWidth + 8; } total += detailWidth + 8; }
      this.popup.dataset.detailSide = placeLeft ? 'left' : 'right';
    }
    this.popup.dataset.compact = String(compact);
    // Workflow controls can sit near the top; the Bot composer normally opens upwards.
    const above = anchor.top - 20, below = window.innerHeight - anchor.bottom - 20;
    const down = below > above;
    this.popup.style.left = `${left}px`;
    this.popup.style.top = down ? `${anchor.bottom + 8}px` : '';
    this.popup.style.bottom = down ? '' : `${window.innerHeight - anchor.top + 8}px`;
    this.popup.style.alignItems = quick && down ? 'start' : '';
    this.popup.style.width = `${total}px`;
    this.popup.style.maxHeight = `${Math.max(40, Math.min(modelMenu ? 520 : 380, Math.max(above, below)))}px`;
  }
}
