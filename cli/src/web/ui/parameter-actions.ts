import { modelIconClass } from '@steamharness/model-icons';
import { formatContextWindowTokens, longContextTokenRates, type AgentModelCost, type AgentModelTokenRates } from '@steamharness/project-configuration';
import { locale, t } from '../localization';
import { hasFreshCompaction, modelContextWindowState, projectParamEffectiveValue, projectParamOptions } from '../workflow-types';
import type { ConversationSession, Field, ParamLayout, Parameters, ParamState, ParamValues, ParamValue } from '../workflow-types';

type Action = ParamLayout['actions'][number];
type GroupAction = Extract<Action, { kind: 'quick' | 'auxiliary' }>;
interface ActionView {
  action: Action;
  button: HTMLButtonElement;
  label: HTMLSpanElement;
  summary?: HTMLSpanElement;
  count?: HTMLElement;
  compactModel?: boolean;
  configAction?: GroupAction;
  configButton?: HTMLButtonElement;
  configSummary?: HTMLSpanElement;
}
interface ParameterActionOptions {
  current(): { values: ParamValues; states: Record<string, ParamState>; disabled: boolean; loading: boolean; modelConfigurationRequired?: boolean };
  fieldRoot(name: string): HTMLElement;
  onChange(name: string, value: ParamValue): void;
  onReset(names: string[]): void;
  onConfigureModel?(): void;
  conversation?(): ConversationSession | undefined;
  compaction?(): { disabled: boolean; queued: boolean; run(): void } | undefined;
  projectModel?(id: string): { name: string; model: string } | undefined;
  onOpenUserSetting?(key: string): void;
}

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 15 });

function pricingRows(cost: AgentModelCost): HTMLElement {
  const rows: [keyof AgentModelTokenRates, string][] = [
    ['input', t('Input')], ['output', t('Output')], ['cacheRead', t('Cache read')], ['cacheWrite', t('Cache write')],
  ];
  const longRates = longContextTokenRates(cost);
  if (cost.longContext && longRates) {
    const threshold = cost.longContext.threshold.toLocaleString(locale());
    const table = document.createElement('table');
    table.className = 'quick-pricing-table';
    const header = table.createTHead().insertRow();
    header.append(document.createElement('td'));
    for (const label of [`≤ ${threshold}`, `> ${threshold}`]) {
      const term = document.createElement('th');
      term.scope = 'col';
      term.textContent = label;
      header.append(term);
    }
    const body = table.createTBody();
    for (const [key, label] of rows) {
      const row = body.insertRow();
      const term = document.createElement('th');
      term.scope = 'row';
      term.textContent = label;
      row.append(term);
      row.insertCell().textContent = dollars.format(cost[key]);
      row.insertCell().textContent = dollars.format(longRates[key]);
    }
    table.createCaption().textContent = t('Input tokens per request, including cache reads and writes');
    return table;
  }

  const list = document.createElement('dl');
  list.className = 'quick-pricing-list';
  for (const [key, label] of rows) {
    const row = document.createElement('div');
    row.className = 'quick-pricing-row';
    row.dataset.pricingRow = key;
    const term = document.createElement('dt');
    term.textContent = label;
    const value = document.createElement('dd');
    value.textContent = dollars.format(cost[key]);
    row.append(term, value);
    list.append(row);
  }
  return list;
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

const isPermissionPolicyField = (field: Field): boolean =>
  field.userSetting?.key === 'agent.permissionPolicy'
  || (field.name === 'permissionPolicy' && field.flag === '--permission-policy');

const isEffortField = (field: Field): boolean =>
  field.name === 'effort' && field.type === 'string' && field.control === 'select' && !field.multiple;

const EFFORT_LABELS: Record<string, readonly [canonical: string, aliases?: readonly string[]]> = {
  '': ['Model default', ['模型默认']],
  off: ['Off'],
  minimal: ['Minimal'],
  low: ['Low'],
  medium: ['Medium'],
  high: ['High'],
  xhigh: ['Extra high'],
  max: ['Max'],
  persistent: ['Persistent'],
};

const EFFORT_DESCRIPTIONS: Record<string, readonly [canonical: string, aliases?: readonly string[]]> = {
  '': ['Let the model decide.', ['交给模型决定。']],
  off: ['No extended reasoning.', ['不做推理。']],
  max: ['Supported by selected models only.', ['仅部分模型支持。']],
  persistent: ['GPT-6.3 Astra · OpenAI Responses · 24 h'],
};

const PERMISSION_LABELS: Record<string, readonly [canonical: string, aliases?: readonly string[]]> = {
  'read-only': ['Read only'],
  read: ['Read only'],
  workspace: ['Workspace'],
  auto: ['Auto approve'],
};

const PERMISSION_DESCRIPTIONS: Record<string, readonly [canonical: string, aliases?: readonly string[]]> = {
  'read-only': ['Hide editing and command tools.', ['隐藏写入与命令工具。']],
  read: ['Hide editing and command tools.', ['隐藏写入与命令工具。']],
  workspace: [
    'Auto-approve edits and commands in the workspace; file and search tools stay within the workspace and mounted directories, while shell commands are not restricted to these paths.',
    ['工作区内自动批准编辑和命令；读写与检索工具只能访问工作区与挂载目录，shell 命令不受此限制。'],
  ],
  auto: [
    'Approve all permissions that are not explicitly denied, including paths outside the workspace.',
    ['批准一切未被显式拒绝的权限，包括工作区之外的路径。'],
  ],
};

const PERMISSION_ICONS: Record<string, string> = {
  'read-only': 'lock',
  read: 'lock',
  workspace: 'shield',
  auto: 'zap',
};

function permissionPolicyIcon(value: ParamValue | undefined): string {
  return typeof value === 'string' ? (PERMISSION_ICONS[value] ?? 'shield') : 'shield';
}

function matchKnownText(raw: string | undefined, entry?: readonly [canonical: string, aliases?: readonly string[]]): string | undefined {
  if (!entry) return raw;
  if (!raw) return t(entry[0]);
  return raw === entry[0] || entry[1]?.includes(raw) ? t(entry[0]) : raw;
}

export function localizeParameterLabel(label: string | undefined, fallback: string): string {
  const text = label || fallback;
  if (text === 'Permission' || text === 'Effort' || text === 'Model') return t(text);
  return text;
}

export function effortLabel(value: string, label?: string): string {
  return matchKnownText(label, EFFORT_LABELS[value]) || value;
}

export function localizeParameterOptionLabel(field: Field, option: { value: string; label?: string }): string {
  if (isEffortField(field)) return effortLabel(option.value, option.label);
  if (isPermissionPolicyField(field)) return matchKnownText(option.label, PERMISSION_LABELS[option.value]) || option.value;
  return option.label || option.value;
}

export function localizeParameterOptionDescription(field: Field, option: { value: string; description?: string }): string | undefined {
  if (!option.description) return undefined;
  if (isEffortField(field)) return matchKnownText(option.description, EFFORT_DESCRIPTIONS[option.value]);
  if (isPermissionPolicyField(field)) return matchKnownText(option.description, PERMISSION_DESCRIPTIONS[option.value]);
  return option.description;
}

export function parameterSelectionLabel(field: Field, value: ParamValue | undefined, state?: ParamState): string {
  value = projectParamEffectiveValue(field, value);
  const options = projectParamOptions(field, state);
  if (!options.length) { return field.userSetting ? String(value) : t("No options"); }
  if (Array.isArray(value)) {
    if (value.length > 1) { return t("{0} selected", value.length); }
    value = value[0];
  }
  const matched = options.find((option) => option.value === value);
  return matched ? localizeParameterOptionLabel(field, matched) : value || t("Not selected");
}

export class ParameterActions {
  private parameters: Parameters = { fields: [] };
  private readonly views: ActionView[] = [];
  private readonly popup: HTMLDivElement;
  private active?: ActionView & { action: GroupAction };
  private activeTrigger?: HTMLButtonElement;
  private activeParam?: string;
  private modelView: 'list' | 'config' = 'list';
  private switchNotice?: { panel: HTMLElement; trigger: HTMLElement; field: string; target: string; compact: HTMLButtonElement };
  // The composer owns one values object per project, conversation and entrypoint.
  private readonly lastModelSwitch = new WeakMap<ParamValues, { field: string; from: string; to: string }>();
  private pricingExpanded = true;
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
      const target = event.target as Node;
      if (this.active && !this.popup.contains(target) && !this.ownsTriggerNode(this.active, target)) { this.close(); }
    });
    document.addEventListener('focusin', (event) => {
      const target = event.target as Node;
      if (this.active && !this.popup.contains(target) && !this.ownsTriggerNode(this.active, target)) { this.close(); }
    });
    this.popup.addEventListener('keydown', (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) { return; }
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation();
        if (this.switchNotice) this.dismissSwitchNotice(true);
        else this.close(true);
        return;
      }
      if (this.active?.compactModel) {
        const focused = document.activeElement as HTMLElement | null;
        if (this.modelView === 'list' && event.key === 'ArrowRight' && focused?.dataset.configurable === 'true') {
          event.preventDefault();
          const modelField = this.groupFields(this.active.action).find(item => item.userSetting?.key === 'agent.model' || isProjectModel(item, this.active!.action));
          const optionValue = focused.dataset.optionValue;
          if (modelField && optionValue !== undefined) {
            this.openModelConfig(modelField, optionValue, focused);
          } else {
            this.switchModelView('config');
          }
          return;
        }
        if (this.modelView === 'config') {
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            const group = focused?.closest?.('[role=listbox]');
            if (group) {
              const segments = Array.from(group.querySelectorAll<HTMLButtonElement>('[role=option]:not(:disabled)'))
                .filter(button => button.getClientRects().length > 0);
              const index = segments.indexOf(focused as HTMLButtonElement);
              if (segments.length > 1 && index >= 0) {
                event.preventDefault();
                segments[(index + (event.key === 'ArrowRight' ? 1 : -1) + segments.length) % segments.length].focus();
                return;
              }
            }
            if (event.key === 'ArrowLeft' && focused?.dataset.focusKey === 'back') {
              event.preventDefault();
              this.switchModelView('list');
              return;
            }
          }
        }
      }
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

  private ownsTriggerNode(view: ActionView, node: Node): boolean {
    return view.button.contains(node) || !!view.configButton?.contains(node);
  }

  private isCompactModelAction(action: Action): action is GroupAction {
    if (action.kind !== 'quick') return false;
    const declared = action.params.map(name => this.field(name)).filter((field): field is Field => !!field);
    const modelField = declared.find(field => field.userSetting?.key === 'agent.model' || isProjectModel(field, action));
    if (!modelField) return false;
    return declared.every(field => field === modelField || field.name === 'provider');
  }

  private isStandaloneEffortAction(action: Action): action is GroupAction {
    if (action.kind !== 'quick' || action.params.length !== 1) return false;
    const field = this.field(action.params[0]);
    return !!field && field.name === 'effort';
  }

  render(parameters: Parameters): void {
    this.close();
    this.parameters = parameters;
    this.views.length = 0;
    this.container.replaceChildren();
    const actions = parameters.paramLayout?.actions ?? [];
    const modelAction = actions.find((action): action is GroupAction => this.isCompactModelAction(action));
    const effortAction = modelAction ? actions.find((action): action is GroupAction => action !== modelAction && this.isStandaloneEffortAction(action)) : undefined;

    for (const action of actions) {
      if (action.kind === 'slash') { continue; }
      if (effortAction && action === effortAction) { continue; }
      const compactModel = action === modelAction;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = compactModel ? 'param-action param-model-trigger' : 'param-action';
      button.dataset.paramAction = action.kind;
      button.dataset.actionId = action.kind === 'mode' ? action.name : action.id;
      if (compactModel) { button.dataset.segment = 'model'; }
      const label = document.createElement('span');
      label.className = 'param-action-label';
      const view: ActionView = { action, button, label, ...(compactModel ? { compactModel: true, configAction: effortAction } : {}) };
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
        } else if (this.active === view && (!compactModel || this.modelView === 'list')) { this.close(true); }
        else { this.open(view as ActionView & { action: GroupAction }, undefined, 'list'); }
      });
      this.container.append(button);

      const modelField = compactModel ? this.field('model') : undefined;
      if (compactModel && (effortAction || modelField?.userModelContextWindows)) {
        const configButton = document.createElement('button');
        configButton.type = 'button';
        configButton.className = 'param-action param-model-config';
        configButton.dataset.paramAction = 'quick';
        configButton.dataset.actionId = effortAction?.id ?? 'contextWindow';
        configButton.dataset.segment = 'config';
        const configIcon = icon(effortAction?.icon ?? 'sliders');
        configIcon.className += ' param-model-config-icon';
        const configSummary = document.createElement('span');
        configSummary.className = 'param-action-summary';
        configButton.append(configIcon, configSummary);
        configButton.setAttribute('aria-haspopup', 'menu');
        configButton.setAttribute('aria-controls', this.popup.id);
        configButton.setAttribute('aria-expanded', 'false');
        configButton.addEventListener('click', () => {
          if (this.active === view && this.modelView === 'config') { this.close(true); }
          else { this.open(view as ActionView & { action: GroupAction }, undefined, 'config'); }
        });
        view.configButton = configButton;
        view.configSummary = configSummary;
        this.container.append(configButton);
      }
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
  private hasUnavailableUserModels(field: Field): boolean {
    return field.userSetting?.key === 'agent.model' && !!field.userUnavailableModels?.length;
  }
  private needsUserModelSetup(fields: readonly Field[]): boolean {
    return !!this.options.onOpenUserSetting && fields.some(field => field.userSetting?.key === 'agent.model'
      && (!this.options.current().loading || field.userSettingValue === '')
      && this.visibleOptions(field).length === 0
      && !this.hasUnavailableUserModels(field));
  }
  private createUnavailableModelRow(entry: { model: string; name: string; temporarilyUnavailable?: true }): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'quick-option-row quick-model-row quick-model-unavailable';
    button.setAttribute('role', 'menuitem');
    button.dataset.focusKey = `unavailable:${entry.model}`;
    button.dataset.unavailableModel = entry.model;
    button.title = entry.temporarilyUnavailable
      ? t('Temporarily unavailable. Open Settings for details.')
      : t('No available quota. Open Settings to get a plan or use balance.');
    const leading = modelIcon(entry.model, 'sparkle');
    const copy = document.createElement('span');
    copy.className = 'quick-option-copy';
    const label = document.createElement('span');
    label.className = 'quick-model-name';
    label.textContent = entry.name || entry.model;
    copy.append(label);
    const badge = document.createElement('span');
    badge.className = 'quick-model-badge';
    badge.dataset.unavailableReason = entry.temporarilyUnavailable ? 'temporary' : 'quota';
    badge.textContent = entry.temporarilyUnavailable ? t('Unavailable') : t('Get plan');
    button.append(leading, copy, badge);
    button.addEventListener('click', () => {
      this.close(true);
      this.options.onOpenUserSetting?.('agent.model');
    });
    return button;
  }

  private compactModelConfigInfo(view: ActionView) {
    const { values, states } = this.options.current();
    const effortField = view.configAction ? this.groupFields(view.configAction)[0] : undefined;
    const effortVisible = !!effortField && this.visibleOptions(effortField).length > 0;
    const effortLabel = effortVisible ? parameterSelectionLabel(effortField, values[effortField.name], states[effortField.name]) : undefined;
    const context = modelContextWindowState(this.parameters.fields, values);
    const hasContextOptions = context.options.length > 1;
    const contextLabel = context.effectiveWindow !== undefined ? formatContextWindowTokens(context.effectiveWindow) : undefined;
    const parts = [effortLabel, contextLabel].filter((part): part is string => !!part);
    return {
      effortField: effortVisible ? effortField : undefined,
      effortLabel,
      context,
      hasContextOptions,
      contextLabel,
      summary: parts.join(' \u00b7 '),
      hasConfig: effortVisible || hasContextOptions,
    };
  }

  private modelRowSummary(
    modelField: Field,
    modelValue: string,
    selected: boolean,
    info: ReturnType<ParameterActions['compactModelConfigInfo']>,
  ): { summary: string; hasContextOptions: boolean } {
    const { values, states } = this.options.current();
    let effortLabel = info.effortLabel;
    if (!selected && info.effortField) {
      const effectiveEffort = projectParamEffectiveValue(info.effortField, values[info.effortField.name]);
      if (effectiveEffort === 'persistent' && modelField.userPersistentModels && !modelField.userPersistentModels.includes(modelValue)) {
        const fallback = info.effortField.defaultValue && info.effortField.defaultValue !== 'persistent'
          ? info.effortField.defaultValue
          : 'high';
        effortLabel = parameterSelectionLabel(info.effortField, fallback, states[info.effortField.name]);
      }
    }
    const context = selected
      ? info.context
      : modelContextWindowState(this.parameters.fields, { ...values, [modelField.name]: modelValue });
    const hasContextOptions = context.options.length > 1;
    const contextLabel = context.effectiveWindow !== undefined
      ? formatContextWindowTokens(context.effectiveWindow)
      : undefined;
    const summary = [effortLabel, contextLabel].filter((part): part is string => !!part).join(' \u00b7 ');
    return { summary, hasContextOptions };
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
        const noExecutableUserModel = action.kind === 'quick' && fields.some(field => field.userSetting?.key === 'agent.model' && this.visibleOptions(field).length === 0);
        const configureModel = configureUserModel || action.kind === 'quick' && fields.some(field => field.name === 'model' && field.userSetting?.key !== 'agent.model') && modelConfigurationRequired && !!this.options.onConfigureModel;
        const userModels = action.kind === 'quick' && fields.some(field => field.userSetting?.key === 'agent.model');
        const shortcut = fields.length === 1 && settingsShortcut(fields[0]);
        view.button.hidden = fields.length === 0;
        view.button.disabled = !shortcut && !userModels && (disabled || !configureModel && (action.kind === 'auxiliary' ? loading : fields.every((field) =>
          states[field.name]?.disabled === true || this.visibleOptions(field).length === 0)));
        const modelField = fields.find(field => field.userSetting?.key === 'agent.model' || isProjectModel(field, action));
        const permissionField = fields.length === 1 && isPermissionPolicyField(fields[0]) ? fields[0] : undefined;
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
        } else if (action.kind === 'quick' && permissionField) {
          const selected = projectParamEffectiveValue(permissionField, values[permissionField.name]);
          const leading = view.button.children[0];
          if (leading) leading.className = 'codicon codicon-' + permissionPolicyIcon(selected);
        }
        const summaries = action.summary?.flatMap(name => {
          const field = fields.find(item => item.name === name);
          if (field && field === modelField && savedLabel) return [savedLabel];
          return field && projectParamEffectiveValue(field, values[field.name])?.length
            ? [parameterSelectionLabel(field, values[field.name], states[field.name])] : [];
        }) ?? [];
        view.label.textContent = localizeParameterLabel(action.label, action.id);
        view.label.hidden = action.kind === 'quick';
        if (view.summary) { view.summary.textContent = configureModel || noExecutableUserModel ? t('Configure model') : summaries.join(' \u00b7 ') || t("Not selected"); }
        if (view.count) { view.count.textContent = String(fields.length); }
        view.button.dataset.configureModel = String(!!configureModel);
        view.button.setAttribute('aria-haspopup', configureModel ? 'dialog' : action.kind === 'quick' ? 'menu' : 'dialog');
        view.button.setAttribute('aria-controls', configureModel ? 'project-information-dialog' : this.popup.id);
        view.button.setAttribute('aria-busy', String(loading && !configureModel && !shortcut));

        if (view.compactModel) {
          const info = this.compactModelConfigInfo(view);
          const showConfig = !view.button.hidden && !configureModel && !noExecutableUserModel && info.hasConfig;
          view.button.dataset.hasConfig = String(showConfig && !!view.configButton);
          if (view.configButton && view.configSummary) {
            view.configButton.hidden = !showConfig;
            const effortDisabled = !info.effortField || states[info.effortField.name]?.disabled === true;
            view.configButton.disabled = disabled || loading || (!info.hasContextOptions && effortDisabled);
            view.configSummary.textContent = info.summary;
            view.configButton.setAttribute('aria-busy', String(loading));
            const configLabel = info.effortField && info.hasContextOptions
              ? t('Effort & context')
              : info.effortField ? localizeParameterLabel(info.effortField.label, t('Effort')) : t('Context size');
            view.configButton.title = view.configButton.ariaLabel = [configLabel, info.summary].filter(Boolean).join(': ');
          }
        }
      }
      const fixed = action.kind === 'quick' && this.groupFields(action).length === 1 && settingsShortcut(this.groupFields(action)[0]);
      const configureUserModel = action.kind === 'quick' && this.needsUserModelSetup(this.groupFields(action));
      const noExecutableUserModel = action.kind === 'quick' && this.groupFields(action).some(field => field.userSetting?.key === 'agent.model' && this.visibleOptions(field).length === 0);
      if (fixed || configureUserModel) { view.button.removeAttribute('aria-haspopup'); view.button.removeAttribute('aria-controls'); view.button.removeAttribute('aria-expanded'); }
      const compactInfo = view.compactModel ? this.compactModelConfigInfo(view) : undefined;
      const compactSuffix = compactInfo?.hasConfig && !configureUserModel && !noExecutableUserModel && view.button.dataset.configureModel !== 'true'
        ? compactInfo.summary : '';
      const displaySummary = [view.summary?.textContent, compactSuffix].filter(Boolean).join(' \u00b7 ');
      view.button.title = view.button.ariaLabel = [view.label.textContent, displaySummary,
        configureUserModel ? t('No available models. Open Settings to add a model.') : fixed ? t('Change in user settings') : undefined].filter(Boolean).join(': ');
    }
    this.scheduleLayout();
    if (this.active) {
      if (this.switchNotice) {
        const session = this.options.conversation?.();
        if (!session?.messages.length || hasFreshCompaction(session)) this.dismissSwitchNotice(true);
        else this.updateCompactButton(this.switchNotice.compact);
      }
      const managesModels = this.active.action.kind === 'quick' && this.groupFields(this.active.action).some(field => field.userSetting?.key === 'agent.model');
      if (this.active.compactModel && this.modelView === 'config' && (!this.compactModelConfigInfo(this.active).hasConfig || disabled)) {
        if (managesModels && !this.active.button.hidden && this.active.button.dataset.configureModel !== 'true') {
          this.modelView = 'list';
          this.syncExpanded(this.active);
        } else {
          this.close();
          return;
        }
      }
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
    const controls: { button: HTMLButtonElement; collapsible: boolean; mergedRight?: boolean }[] = [];
    for (const view of this.views) {
      if (!view.button.hidden) {
        controls.push({ button: view.button, collapsible: view.action.kind === 'quick' });
      }
      if (view.configButton && !view.configButton.hidden) {
        controls.push({ button: view.configButton, collapsible: true, mergedRight: !view.button.hidden });
      }
    }
    const gap = Number.parseFloat(getComputedStyle(this.container).columnGap) || 0;
    for (const item of controls) { item.button.dataset.iconOnly = 'false'; }
    const totalGaps = controls.reduce((sum, item, index) => sum + (index === 0 || item.mergedRight ? 0 : gap), 0);
    let width = totalGaps + controls.reduce((sum, item) => sum + item.button.getBoundingClientRect().width, 0);
    // Measure the current labels so collapsing follows actual available space and declaration order.
    for (const item of [...controls].reverse()) {
      if (width <= available + 0.5) { break; }
      if (!item.collapsible) { continue; }
      const expanded = item.button.getBoundingClientRect().width;
      item.button.dataset.iconOnly = 'true';
      width -= expanded - item.button.getBoundingClientRect().width;
    }
  }

  openForField(name: string): boolean {
    if (name === 'effort' || name === 'contextWindow') {
      const compact = this.views.find(view => view.compactModel && (view.configAction?.params.includes(name) || name === 'contextWindow'));
      if (compact && this.compactModelConfigInfo(compact).hasConfig) {
        this.open(compact as ActionView & { action: GroupAction }, undefined, 'config');
        return true;
      }
    }
    const view = this.views.find((view) => (view.action.kind === 'quick' || view.action.kind === 'auxiliary') && view.action.params.includes(name));
    if (!view || view.action.kind === 'mode' || view.action.kind === 'slash') { return false; }
    if (this.field(name) && settingsShortcut(this.field(name)!)) { this.options.onOpenUserSetting?.(this.field(name)!.userSetting!.key); return true; }
    if (this.field(name) && this.needsUserModelSetup([this.field(name)!])) { this.close(); this.options.onOpenUserSetting?.('agent.model'); return true; }
    if (name === 'model' && this.field(name)?.userSetting?.key !== 'agent.model' && this.options.current().modelConfigurationRequired && this.options.onConfigureModel) { view.button.focus(); return true; }
    this.open(view as ActionView & { action: GroupAction }, name, 'list');
    return true;
  }

  private syncExpanded(view: ActionView): void {
    if (view.compactModel && view.configButton) {
      view.button.setAttribute('aria-expanded', String(this.modelView === 'list'));
      view.configButton.setAttribute('aria-expanded', String(this.modelView === 'config'));
      this.activeTrigger = this.modelView === 'config' && !view.configButton.hidden ? view.configButton : view.button;
    } else {
      view.button.setAttribute('aria-expanded', 'true');
      this.activeTrigger = view.button;
    }
  }

  private switchModelView(next: 'list' | 'config', selection?: { name: string; value: string }): void {
    if (!this.active?.compactModel || this.modelView === next) return;
    this.modelView = next;
    this.quickSignature = undefined;
    this.syncExpanded(this.active);
    if (selection) this.options.onChange(selection.name, selection.value);
    this.renderQuick();
    this.position();
    const target = this.popup.querySelector<HTMLButtonElement>('[role=option][aria-selected=true]:not(:disabled)')
      ?? this.popup.querySelector<HTMLButtonElement>('[role=option]:not(:disabled), [role=menuitem]:not(:disabled), button:not(:disabled)');
    target?.focus();
  }

  private dismissSwitchNotice(restoreFocus = false): void {
    const notice = this.switchNotice;
    if (!notice) return;
    this.switchNotice = undefined;
    notice.panel.remove();
    delete notice.trigger.dataset.pendingSwitch;
    if (restoreFocus) {
      this.position();
      notice.trigger.focus({ preventScroll: true });
    }
  }

  private updateCompactButton(button: HTMLButtonElement): void {
    const action = this.options.compaction?.();
    button.hidden = !action;
    button.disabled = !action || action.disabled;
    button.title = action?.queued ? t('Queue context compaction before later messages.') : t('Compact context');
  }

  private requestModelSwitch(field: Field, target: ParamValue, trigger: HTMLElement, apply: () => void): void {
    const { values } = this.options.current();
    const session = this.options.conversation?.();
    const selected = projectParamEffectiveValue(field, values[field.name]);
    const pending = this.switchNotice;
    this.dismissSwitchNotice();
    if (!session?.messages.length || typeof selected !== 'string' || !selected ||
        typeof target !== 'string' || !target || selected === target) {
      apply();
      return;
    }
    const commit = () => {
      apply();
      if (projectParamEffectiveValue(field, values[field.name]) === target) {
        this.lastModelSwitch.set(values, { field: field.name, from: selected, to: target });
      }
    };
    const last = this.lastModelSwitch.get(values);
    const returning = last?.field === field.name && last.to === selected && last.from === target;
    if (returning || hasFreshCompaction(session) || (pending?.field === field.name && pending.target === target)) {
      commit();
      return;
    }
    const panel = document.createElement('div');
    panel.className = 'quick-panel model-switch-notice';
    panel.setAttribute('role', 'dialog');
    const title = document.createElement('strong');
    title.id = 'model-switch-title';
    const label = this.visibleOptions(field).find(option => option.value === target)?.label;
    title.textContent = t('Switch to {0}?', label || target);
    const message = document.createElement('p');
    message.id = 'model-switch-message';
    message.textContent = t('Switching models clears the context cache. We recommend compacting the conversation first.');
    panel.setAttribute('aria-labelledby', title.id);
    panel.setAttribute('aria-describedby', message.id);
    const actions = document.createElement('div');
    actions.className = 'model-switch-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = t('Close');
    cancel.addEventListener('click', () => {
      if (this.switchNotice?.panel === panel) this.dismissSwitchNotice(true);
    });
    const compact = document.createElement('button');
    compact.type = 'button';
    compact.className = 'model-switch-compact';
    compact.textContent = t('Compact');
    this.updateCompactButton(compact);
    compact.addEventListener('click', () => {
      if (this.switchNotice?.panel !== panel) return;
      const action = this.options.compaction?.();
      if (!action || action.disabled) return;
      this.close(true);
      action.run();
    });
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.className = 'primary';
    confirm.textContent = t('Switch');
    confirm.addEventListener('click', () => {
      if (this.switchNotice?.panel !== panel) return;
      this.dismissSwitchNotice();
      commit();
    });
    actions.append(cancel, compact, confirm);
    panel.append(title, message, actions);
    this.switchNotice = { panel, trigger, field: field.name, target, compact };
    trigger.dataset.pendingSwitch = 'true';
    this.popup.append(panel);
    this.position();
    confirm.focus({ preventScroll: true });
  }

  private openModelConfig(field: Field, value: string, trigger: HTMLElement): void {
    if (projectParamEffectiveValue(field, this.options.current().values[field.name]) === value) {
      this.switchModelView('config');
      return;
    }
    this.requestModelSwitch(field, value, trigger, () => this.switchModelView('config', { name: field.name, value }));
  }

  private open(view: ActionView & { action: GroupAction }, name?: string, modelView: 'list' | 'config' = 'list'): void {
    this.close();
    this.active = view;
    this.modelView = view.compactModel ? modelView : 'list';
    this.activeParam = view.action.kind === 'quick' ? name ?? this.groupFields(view.action).find(field => field.userSetting?.key === 'agent.model')?.name : undefined;
    this.syncExpanded(view);
    this.popup.hidden = false;
    this.popup.dataset.kind = view.action.kind;
    this.popup.ariaLabel = view.compactModel && this.modelView === 'config'
      ? (view.configButton?.ariaLabel || localizeParameterLabel(view.action.label, view.action.id))
      : localizeParameterLabel(view.action.label, view.action.id);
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
    this.dismissSwitchNotice();
    const active = this.active;
    const trigger = this.activeTrigger ?? active?.button;
    active?.button.setAttribute('aria-expanded', 'false');
    active?.configButton?.setAttribute('aria-expanded', 'false');
    this.active = undefined;
    this.activeTrigger = undefined;
    this.activeParam = undefined;
    this.modelView = 'list';
    this.quickSignature = undefined;
    this.popup.hidden = true;
    if (restoreFocus) { trigger?.focus(); }
  }

  private renderQuick(): void {
    if (!this.active) { return; }
    if (this.active.compactModel) {
      this.renderCompactModelQuick(this.active);
      return;
    }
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
      return [field.name, projectParamEffectiveValue(field, values[field.name]), field.userSettingValue, !!state?.disabled,
        projectParamOptions(field, state).map(option => [option.value, option.label, option.description,
          field.userModelSources?.[option.value], state?.options?.[option.value]?.visible !== false, !!state?.options?.[option.value]?.disabled]),
        field.userUnavailableModels];
    })]);
    if (signature === this.quickSignature) return;
    this.dismissSwitchNotice();
    this.quickSignature = signature;
    const focused = this.popup.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.focusKey : undefined;
    const previousScroll = this.popup.querySelector<HTMLElement>('.quick-options-list')?.scrollTop ?? 0;
    const permissionMenu = single && !!field && isPermissionPolicyField(field);
    const menu = document.createElement('div');
    menu.className = permissionMenu ? 'quick-panel quick-menu quick-direct quick-permission-panel'
      : single ? 'quick-panel quick-menu quick-direct' : 'quick-panel quick-menu';
    if (permissionMenu && field) {
      const header = document.createElement('div');
      header.className = 'quick-permission-header';
      const topRow = document.createElement('div');
      topRow.className = 'quick-permission-top';
      const scope = document.createElement('div');
      scope.className = 'quick-permission-scope';
      const scopeTitle = document.createElement('span');
      scopeTitle.textContent = t('This conversation');
      const infoIcon = icon('info');
      infoIcon.className += ' quick-permission-info';
      infoIcon.title = t('Only applies to this conversation.');
      scope.append(scopeTitle, infoIcon);
      topRow.append(scope);
      if (field.userSetting?.key === 'agent.permissionPolicy' && this.options.onOpenUserSetting) {
        const changeDefault = document.createElement('button');
        changeDefault.type = 'button';
        changeDefault.className = 'quick-permission-default';
        changeDefault.dataset.focusKey = 'manage-permission';
        changeDefault.append(document.createTextNode(t('Change default')), icon('settings-gear'));
        changeDefault.addEventListener('click', () => {
          this.close(true);
          this.options.onOpenUserSetting?.('agent.permissionPolicy');
        });
        topRow.append(changeDefault);
      }
      const note = document.createElement('div');
      note.className = 'quick-permission-note';
      note.textContent = t('Only applies to this conversation.');
      header.append(topRow, note);
      menu.append(header);
    } else {
      const title = document.createElement('div');
      title.className = 'parameter-popover-heading'; title.textContent = localizeParameterLabel(action.label, action.id);
      menu.append(title);
    }
    for (const field of single ? [] : fields) {
      const row = document.createElement('button');
      row.type = 'button'; row.className = 'quick-param-row';
      row.setAttribute('role', 'menuitem'); row.setAttribute('aria-haspopup', 'listbox');
      row.dataset.param = field.name; row.dataset.focusKey = `field:${field.name}`;
      row.disabled = field.userSetting?.key !== 'agent.model' && !settingsShortcut(field)
        && (disabled || loading || states[field.name]?.disabled === true || this.visibleOptions(field).length === 0);
      row.setAttribute('aria-expanded', String(this.activeParam === field.name));
      if (settingsShortcut(field)) { row.removeAttribute('aria-haspopup'); row.removeAttribute('aria-expanded'); row.title = t('Change in user settings'); }
      const label = document.createElement('span'); label.textContent = localizeParameterLabel(field.label, field.name);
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
    reset.addEventListener('click', () => {
      const editable = fields.filter(field => field.userSetting?.mode !== 'fixed');
      const model = editable.find(field => field.userSetting?.key === 'agent.model' || isProjectModel(field, action));
      const apply = () => { this.activeParam = undefined; this.options.onReset(editable.map(field => field.name)); };
      if (model) this.requestModelSwitch(model, projectParamEffectiveValue(model), reset, apply);
      else apply();
    });
    const panels: HTMLElement[] = [menu];
    if (field) {
      const detail = single ? menu : document.createElement('div');
      if (!single) {
        detail.className = 'quick-panel quick-detail';
        const back = document.createElement('button'); back.type = 'button'; back.className = 'quick-detail-heading';
        back.title = back.ariaLabel = t("Back to {0}", localizeParameterLabel(action.label, action.id));
        back.append(icon('arrow-left'), document.createTextNode(localizeParameterLabel(field.label, field.name)));
        back.addEventListener('click', () => {
          this.activeParam = undefined; this.renderQuick(); this.position();
          this.popup.querySelectorAll<HTMLButtonElement>('[data-param]').forEach((button) => { if (button.dataset.param === field.name) { button.focus(); } });
        });
        detail.append(back);
      }
      const list = document.createElement('div'); list.className = 'quick-options-list';
      list.setAttribute('role', 'listbox'); list.ariaLabel = localizeParameterLabel(field.label, field.name);
      const multiple = field.multiple || field.control === 'checkboxes';
      if (multiple) { list.setAttribute('aria-multiselectable', 'true'); }
      const visible = this.visibleOptions(field);
      const unavailable = field.userSetting?.key === 'agent.model' ? (field.userUnavailableModels ?? []) : [];
      if (field.userSetting?.key === 'agent.model' && visible.length === 0 && unavailable.length === 0) {
        const hint = document.createElement('div'); hint.className = 'quick-option-row'; hint.setAttribute('role', 'status');
        hint.textContent = loading ? t('Loading...') : t('No available models. Open Settings to add a model.'); list.append(hint);
      }
      const groupedModels = field.userSetting?.key === 'agent.model' && (!!field.userModelSources || unavailable.length > 0);
      const systemChoices = groupedModels ? visible.filter(option => field.userModelSources?.[option.value] === 'system') : [];
      const customChoices = groupedModels ? visible.filter(option => field.userModelSources?.[option.value] !== 'system') : visible;
      const appendOptionRow = (option: NonNullable<Field['options']>[number], source: 'system' | 'third-party') => {
        const selected = multiple ? Array.isArray(values[field.name]) && values[field.name].includes(option.value) : projectParamEffectiveValue(field, values[field.name]) === option.value;
        const button = document.createElement('button'); button.type = 'button';
        button.className = permissionMenu ? 'quick-option-row quick-permission-row' : 'quick-option-row';
        button.setAttribute('role', 'option'); button.setAttribute('aria-selected', String(selected));
        button.dataset.focusKey = `option:${option.value}`;
        button.disabled = disabled || loading || field.userSetting?.mode === 'fixed' || states[field.name]?.disabled === true || states[field.name]?.options?.[option.value]?.disabled === true;
        const check = document.createElement('span'); check.className = 'quick-option-check';
        if (selected) { check.append(icon('check')); }
        const copy = document.createElement('span'); copy.className = 'quick-option-copy';
        const optionLabel = localizeParameterOptionLabel(field, option);
        const optionDescription = localizeParameterOptionDescription(field, option);
        if (permissionMenu) {
          const titleRow = document.createElement('div');
          titleRow.className = 'quick-permission-title';
          const label = document.createElement('span');
          label.className = 'quick-permission-label';
          label.textContent = optionLabel;
          titleRow.append(label);
          if (field.userSetting?.key === 'agent.permissionPolicy' && field.userSettingValue === option.value) {
            const badge = document.createElement('span');
            badge.className = 'quick-permission-badge';
            badge.title = t('Current default permission from Settings.');
            badge.append(document.createTextNode(t('From settings')), icon('info'));
            titleRow.append(badge);
          }
          copy.append(titleRow);
        } else {
          const label = document.createElement('span'); label.textContent = optionLabel; copy.append(label);
        }
        if (optionDescription) { const description = document.createElement('small'); description.textContent = optionDescription; copy.append(description); }
        if (permissionMenu) {
          const permIcon = icon(permissionPolicyIcon(option.value));
          permIcon.className += ' quick-permission-icon';
          button.append(permIcon);
        } else if (groupedModels || isProjectModel(field, action)) {
          button.append(modelIcon(option.description || option.label || option.value, groupedModels && source === 'third-party' ? 'plug' : 'sparkle'));
        }
        button.append(copy, check);
        const choose = () => {
          const current = this.options.current().values[field.name];
          const next = multiple ? selected ? (Array.isArray(current) ? current : []).filter((value) => value !== option.value)
            : [...(Array.isArray(current) ? current : []), option.value] : option.value;
          if (!multiple) { if (single) { this.close(true); } else { this.activeParam = undefined; } }
          this.options.onChange(field.name, next);
          if (!multiple && !single) {
            this.popup.querySelectorAll<HTMLButtonElement>('[data-param]').forEach((row) => { if (row.dataset.param === field.name) { row.focus(); } });
          }
        };
        button.addEventListener('click', () => {
          if (!multiple && (field.userSetting?.key === 'agent.model' || isProjectModel(field, action))) {
            this.requestModelSwitch(field, option.value, button, choose);
          } else choose();
        });
        list.append(button);
      };
      if (groupedModels) {
        if (systemChoices.length > 0 || unavailable.length > 0) {
          const heading = document.createElement('div'); heading.className = 'quick-model-group';
          heading.textContent = t('Built-in models'); heading.setAttribute('role', 'presentation'); list.append(heading);
          for (const option of systemChoices) appendOptionRow(option, 'system');
          for (const entry of unavailable) list.append(this.createUnavailableModelRow(entry));
        }
        if (customChoices.length > 0) {
          const heading = document.createElement('div'); heading.className = 'quick-model-group';
          heading.textContent = t('Custom models'); heading.setAttribute('role', 'presentation'); list.append(heading);
          for (const option of customChoices) appendOptionRow(option, 'third-party');
        }
      } else {
        for (const option of customChoices) appendOptionRow(option, 'third-party');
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

  private renderCompactModelQuick(view: ActionView & { action: GroupAction }): void {
    const fields = this.groupFields(view.action);
    const field = fields.find(item => item.userSetting?.key === 'agent.model' || isProjectModel(item, view.action)) ?? fields[0];
    if (!field) { this.close(); return; }
    const { values, states, disabled, loading } = this.options.current();
    const info = this.compactModelConfigInfo(view);
    const effortState = info.effortField ? states[info.effortField.name] : undefined;
    const modelState = states[field.name];
    const selectedModel = projectParamEffectiveValue(field, values[field.name]);
    const visibleModels = this.visibleOptions(field);
    const unavailableModels = field.userSetting?.key === 'agent.model' ? (field.userUnavailableModels ?? []) : [];
    const effortOptions = info.effortField ? this.visibleOptions(info.effortField) : [];

    const signature = JSON.stringify([
      this.modelView,
      disabled,
      loading,
      selectedModel,
      !!modelState?.disabled,
      visibleModels.map(option => [option.value, option.label, option.description,
        field.userModelSources?.[option.value], !!modelState?.options?.[option.value]?.disabled,
        field.userPersistentModels?.includes(option.value),
        field.userModelContextWindows?.[option.value]]),
      unavailableModels,
      info.effortField?.name,
      info.effortField ? projectParamEffectiveValue(info.effortField, values[info.effortField.name]) : undefined,
      !!effortState?.disabled,
      effortOptions.map(option => [option.value, option.label, option.description, !!effortState?.options?.[option.value]?.disabled]),
      info.context.defaultWindow,
      info.context.effectiveWindow,
      info.context.options,
      typeof selectedModel === 'string' ? field.userModelCosts?.[selectedModel] : undefined,
      this.pricingExpanded,
    ]);
    if (signature === this.quickSignature) return;
    this.dismissSwitchNotice();
    this.quickSignature = signature;

    const focused = this.popup.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.focusKey : undefined;
    const previousScroll = this.popup.querySelector<HTMLElement>('.quick-options-list')?.scrollTop ?? 0;

    if (this.modelView === 'config' && info.hasConfig && visibleModels.length > 0) {
      this.renderCompactModelConfig(view, field, info, focused);
      return;
    }

    const panel = document.createElement('div');
    panel.className = 'quick-panel quick-menu quick-direct quick-model-panel';
    const list = document.createElement('div');
    list.className = 'quick-options-list';
    list.setAttribute('role', 'listbox');
    list.ariaLabel = localizeParameterLabel(field.label, field.name);

    if (field.userSetting?.key === 'agent.model' && visibleModels.length === 0 && unavailableModels.length === 0) {
      const hint = document.createElement('div');
      hint.className = 'quick-option-row';
      hint.setAttribute('role', 'status');
      hint.textContent = loading ? t('Loading...') : t('No available models. Open Settings to add a model.');
      list.append(hint);
    }

    const groupedModels = field.userSetting?.key === 'agent.model' && (!!field.userModelSources || unavailableModels.length > 0);
    const systemChoices = groupedModels ? visibleModels.filter(option => field.userModelSources?.[option.value] === 'system') : [];
    const customChoices = groupedModels ? visibleModels.filter(option => field.userModelSources?.[option.value] !== 'system') : visibleModels;
    const effortConfigurable = !!info.effortField && effortState?.disabled !== true;
    const appendModelRow = (option: NonNullable<Field['options']>[number], source: 'system' | 'third-party') => {
      const selected = selectedModel === option.value;
      const rowDisabled = disabled || loading || field.userSetting?.mode === 'fixed'
        || modelState?.disabled === true || modelState?.options?.[option.value]?.disabled === true;
      const rowHasConfig = !disabled && !loading && (selected
        ? (effortConfigurable || info.hasContextOptions)
        : !rowDisabled && (effortConfigurable || (field.userModelContextWindows?.[option.value]?.options.length ?? 0) > 1));

      const item = document.createElement('div');
      item.className = 'quick-model-item';
      item.dataset.selected = String(selected);
      item.dataset.disabled = String(rowDisabled);

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'quick-option-row quick-model-row';
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', String(selected));
      button.dataset.focusKey = `option:${option.value}`;
      button.dataset.optionValue = option.value;
      button.dataset.configurable = String(rowHasConfig);
      button.disabled = rowDisabled;
      if (option.description && option.description !== (option.label || option.value)) {
        button.title = `${option.label || option.value} (${option.description})`;
      }
      const leading = modelIcon(option.description || option.label || option.value, groupedModels && source === 'third-party' ? 'plug' : 'sparkle');
      const copy = document.createElement('span');
      copy.className = 'quick-option-copy';
      const label = document.createElement('span');
      label.className = 'quick-model-name';
      label.textContent = option.label || option.value;
      copy.append(label);
      button.append(leading, copy);
      if (!rowHasConfig) {
        const check = document.createElement('span');
        check.className = 'quick-option-check quick-model-check';
        if (selected) { check.append(icon('check')); }
        button.append(check);
      }
      button.addEventListener('click', () => this.requestModelSwitch(field, option.value, button, () => {
        this.close(true);
        if (!selected) {
          this.options.onChange(field.name, option.value);
        }
      }));
      item.append(button);

      if (rowHasConfig) {
        const configTrigger = document.createElement('button');
        configTrigger.type = 'button';
        configTrigger.className = 'quick-model-config-trigger';
        configTrigger.tabIndex = -1;
        configTrigger.dataset.focusKey = `config:${option.value}`;
        configTrigger.dataset.modelConfig = option.value;
        const modelLabel = option.label || option.value;
        const rowInfo = this.modelRowSummary(field, option.value, selected, info);
        const configHeading = info.effortField && rowInfo.hasContextOptions
          ? t('Effort & context')
          : info.effortField ? localizeParameterLabel(info.effortField.label, t('Effort')) : t('Context size');
        if (rowInfo.summary) {
          const metaText = document.createElement('span');
          metaText.className = 'quick-model-meta-text';
          metaText.textContent = rowInfo.summary;
          configTrigger.append(metaText, icon('chevron-right'));
          configTrigger.title = configTrigger.ariaLabel = `${modelLabel} \u00b7 ${rowInfo.summary}`;
        } else {
          configTrigger.append(icon('chevron-right'));
          configTrigger.title = configTrigger.ariaLabel = `${modelLabel} \u00b7 ${configHeading}`;
        }
        configTrigger.addEventListener('click', (event) => {
          event.stopPropagation();
          this.openModelConfig(field, option.value, button);
        });
        item.append(configTrigger);
      }
      list.append(item);
    };
    if (groupedModels) {
      if (systemChoices.length > 0 || unavailableModels.length > 0) {
        const heading = document.createElement('div');
        heading.className = 'quick-model-group';
        heading.textContent = t('Built-in models');
        heading.setAttribute('role', 'presentation');
        list.append(heading);
        for (const option of systemChoices) appendModelRow(option, 'system');
        for (const entry of unavailableModels) list.append(this.createUnavailableModelRow(entry));
      }
      if (customChoices.length > 0) {
        const heading = document.createElement('div');
        heading.className = 'quick-model-group';
        heading.textContent = t('Custom models');
        heading.setAttribute('role', 'presentation');
        list.append(heading);
        for (const option of customChoices) appendModelRow(option, 'third-party');
      }
    } else {
      for (const option of customChoices) appendModelRow(option, 'third-party');
    }
    panel.append(list);

    const footer = document.createElement('div');
    footer.className = 'quick-model-footer';
    const resetModel = (button: HTMLButtonElement) => this.requestModelSwitch(field, projectParamEffectiveValue(field), button,
      () => this.options.onReset([field.name, ...(field.userModelContextWindows ? ['contextWindow'] : [])]));
    if (field.userSetting?.key === 'agent.model') {
      const manage = document.createElement('button');
      manage.type = 'button';
      manage.className = 'quick-reset quick-model-footer-primary';
      manage.setAttribute('role', 'menuitem');
      manage.dataset.focusKey = 'manage-models';
      manage.textContent = t('Add model');
      manage.append(icon('add'));
      manage.addEventListener('click', () => { this.close(true); this.options.onOpenUserSetting?.('agent.model'); });
      footer.append(manage);
      if (field.userSetting.mode !== 'fixed') {
        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'quick-reset quick-reset-icon';
        reset.setAttribute('role', 'menuitem');
        reset.dataset.focusKey = 'reset';
        reset.disabled = disabled || loading || visibleModels.length === 0;
        reset.title = reset.ariaLabel = t('Reset to user settings');
        reset.append(icon('discard'));
        reset.addEventListener('click', () => resetModel(reset));
        footer.append(reset);
      }
    } else {
      const reset = document.createElement('button');
      reset.type = 'button';
      reset.className = 'quick-reset';
      reset.setAttribute('role', 'menuitem');
      reset.dataset.focusKey = 'reset';
      reset.disabled = disabled || loading;
      reset.textContent = t('Reset options');
      reset.append(icon('discard'));
      reset.addEventListener('click', () => resetModel(reset));
      footer.append(reset);
    }
    panel.append(footer);

    this.popup.replaceChildren(panel);
    const mountedList = this.popup.querySelector<HTMLElement>('.quick-options-list');
    if (mountedList) { mountedList.scrollTop = previousScroll; }
    this.restoreQuickFocus(focused);
  }

  private renderCompactModelConfig(
    view: ActionView & { action: GroupAction },
    modelField: Field,
    info: ReturnType<ParameterActions['compactModelConfigInfo']>,
    focused?: string,
  ): void {
    const { values, states, disabled, loading } = this.options.current();
    const panel = document.createElement('div');
    panel.className = 'quick-panel quick-model-config-panel';

    const header = document.createElement('div');
    header.className = 'quick-model-config-header';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'quick-detail-heading quick-model-config-back';
    back.dataset.focusKey = 'back';
    back.title = back.ariaLabel = t('Back to {0}', localizeParameterLabel(modelField.label, view.action.label));
    const selectedLabel = parameterSelectionLabel(modelField, values[modelField.name], states[modelField.name]);
    const title = document.createElement('span');
    title.className = 'quick-model-config-title';
    title.textContent = selectedLabel;
    back.append(icon('arrow-left'), title);
    back.addEventListener('click', () => this.switchModelView('list'));

    const effortResettable = !!info.effortField
      && info.effortField.userSetting?.mode !== 'fixed'
      && states[info.effortField.name]?.disabled !== true;
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'quick-reset quick-reset-icon';
    reset.setAttribute('role', 'menuitem');
    reset.dataset.focusKey = 'reset';
    reset.disabled = disabled || loading || (!info.hasContextOptions && !effortResettable);
    reset.title = reset.ariaLabel = t('Reset options');
    reset.append(icon('discard'));
    reset.addEventListener('click', () => {
      const names = [
        ...(effortResettable && info.effortField ? [info.effortField.name] : []),
        ...(info.hasContextOptions ? ['contextWindow'] : []),
      ];
      if (names.length) this.options.onReset(names);
    });
    header.append(back, reset);
    panel.append(header);

    const body = document.createElement('div');
    body.className = 'quick-model-config-body';

    if (info.effortField) {
      const effortField = info.effortField;
      const effortSection = document.createElement('div');
      effortSection.className = 'quick-config-section';
      const effortHeading = document.createElement('div');
      effortHeading.className = 'quick-config-label';
      effortHeading.textContent = t('Effort level');
      effortSection.append(effortHeading);

      const effortGroup = document.createElement('div');
      effortGroup.className = 'quick-effort-group';
      effortGroup.setAttribute('role', 'listbox');
      effortGroup.ariaLabel = t('Effort level');
      effortGroup.dataset.param = effortField.name;

      const selectedEffort = projectParamEffectiveValue(effortField, values[effortField.name]);
      const effortOptions = this.visibleOptions(effortField);
      const regularOptions = effortOptions.filter(option => option.value !== 'persistent');
      const persistentOption = effortOptions.find(option => option.value === 'persistent');
      let selectedDescription: string | undefined;

      if (regularOptions.length > 0) {
        const segmented = document.createElement('div');
        segmented.className = 'quick-segmented';
        for (const option of regularOptions) {
          const selected = selectedEffort === option.value;
          const optionLabel = localizeParameterOptionLabel(effortField, option);
          const optionDesc = localizeParameterOptionDescription(effortField, option);
          if (selected && optionDesc) selectedDescription = optionDesc;
          const segment = document.createElement('button');
          segment.type = 'button';
          segment.className = 'quick-segment';
          segment.setAttribute('role', 'option');
          segment.setAttribute('aria-selected', String(selected));
          segment.dataset.focusKey = `option:${option.value}`;
          segment.disabled = disabled || loading || effortField.userSetting?.mode === 'fixed'
            || states[effortField.name]?.disabled === true
            || states[effortField.name]?.options?.[option.value]?.disabled === true;
          segment.textContent = optionLabel;
          segment.title = optionDesc ? `${optionLabel} — ${optionDesc}` : optionLabel;
          segment.addEventListener('click', () => {
            this.options.onChange(effortField.name, option.value);
          });
          segmented.append(segment);
        }
        effortGroup.append(segmented);
      }

      if (persistentOption) {
        const selected = selectedEffort === persistentOption.value;
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'quick-segment quick-segment-row';
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(selected));
        row.dataset.focusKey = `option:${persistentOption.value}`;
        row.disabled = disabled || loading || effortField.userSetting?.mode === 'fixed'
          || states[effortField.name]?.disabled === true
          || states[effortField.name]?.options?.[persistentOption.value]?.disabled === true;
        const label = document.createElement('span');
        label.className = 'quick-segment-row-label';
        label.textContent = localizeParameterOptionLabel(effortField, persistentOption);
        row.append(label);
        const persistentDesc = localizeParameterOptionDescription(effortField, persistentOption);
        if (persistentDesc) {
          const detail = document.createElement('span');
          detail.className = 'quick-segment-row-desc';
          detail.textContent = persistentDesc;
          row.append(detail);
        }
        row.addEventListener('click', () => {
          this.options.onChange(effortField.name, persistentOption.value);
        });
        effortGroup.append(row);
      }

      effortSection.append(effortGroup);
      if (selectedDescription) {
        const hint = document.createElement('div');
        hint.className = 'quick-config-hint';
        hint.textContent = selectedDescription;
        effortSection.append(hint);
      }
      body.append(effortSection);
    }

    if (info.hasContextOptions || info.context.effectiveWindow !== undefined) {
      const contextSection = document.createElement('div');
      contextSection.className = 'quick-config-section';
      const contextHeading = document.createElement('div');
      contextHeading.className = 'quick-config-label';
      contextHeading.textContent = t('Context size');
      contextSection.append(contextHeading);

      if (info.hasContextOptions) {
        const contextGroup = document.createElement('div');
        contextGroup.className = 'quick-segmented quick-segmented-equal';
        contextGroup.setAttribute('role', 'listbox');
        contextGroup.ariaLabel = t('Context size');
        contextGroup.dataset.param = 'contextWindow';

        for (const tokens of info.context.options) {
          const formatted = formatContextWindowTokens(tokens);
          const isDefault = tokens === info.context.defaultWindow;
          const selected = tokens === info.context.effectiveWindow;
          const segment = document.createElement('button');
          segment.type = 'button';
          segment.className = 'quick-segment';
          segment.setAttribute('role', 'option');
          segment.setAttribute('aria-selected', String(selected));
          segment.dataset.focusKey = `context:${tokens}`;
          segment.dataset.default = String(isDefault);
          segment.disabled = disabled || loading;
          const valueLabel = document.createElement('span');
          valueLabel.textContent = formatted;
          segment.append(valueLabel);
          if (isDefault && info.context.options.length <= 3) {
            const badge = document.createElement('span');
            badge.className = 'quick-segment-default';
            badge.textContent = t('Default');
            segment.append(badge);
          }
          const tokenDetail = t('{0} tokens', tokens.toLocaleString(locale()));
          segment.title = isDefault ? `${t('{0} (default)', formatted)} · ${tokenDetail}` : `${formatted} · ${tokenDetail}`;
          segment.addEventListener('click', () => {
            this.options.onChange('contextWindow', isDefault ? '' : String(tokens));
          });
          contextGroup.append(segment);
        }
        contextSection.append(contextGroup);
        if (info.context.effectiveWindow !== undefined) {
          const hint = document.createElement('div');
          hint.className = 'quick-config-hint';
          const tokensText = t('{0} tokens', info.context.effectiveWindow.toLocaleString(locale()));
          hint.textContent = info.context.effectiveWindow === info.context.defaultWindow
            ? `${tokensText} \u00b7 ${t('Default')}`
            : tokensText;
          contextSection.append(hint);
        }
      } else if (info.context.effectiveWindow !== undefined) {
        const tokens = info.context.effectiveWindow;
        const formatted = formatContextWindowTokens(tokens);
        const tokenDetail = t('{0} tokens', tokens.toLocaleString(locale()));
        const contextGroup = document.createElement('div');
        contextGroup.className = 'quick-segmented quick-segmented-equal quick-segmented-readonly';
        contextGroup.dataset.param = 'contextWindow';
        contextGroup.dataset.readonly = 'true';
        const segment = document.createElement('div');
        segment.className = 'quick-segment quick-segment-readonly';
        segment.setAttribute('aria-disabled', 'true');
        segment.title = `${formatted} · ${tokenDetail}`;
        segment.textContent = formatted;
        contextGroup.append(segment);
        contextSection.append(contextGroup);

        const hint = document.createElement('div');
        hint.className = 'quick-config-hint';
        hint.textContent = tokenDetail;
        contextSection.append(hint);
      }
      body.append(contextSection);
    }

    const selectedModel = projectParamEffectiveValue(modelField, values[modelField.name]);
    const cost = typeof selectedModel === 'string' ? modelField.userModelCosts?.[selectedModel] : undefined;
    if (cost) {
      const card = document.createElement('div');
      card.className = 'quick-pricing-card';

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'quick-pricing-toggle';
      toggle.dataset.focusKey = 'pricing-toggle';
      toggle.setAttribute('aria-expanded', String(this.pricingExpanded));
      const heading = document.createElement('span');
      heading.textContent = t('Pricing details');
      toggle.append(icon(this.pricingExpanded ? 'chevron-down' : 'chevron-right'), heading);
      toggle.addEventListener('click', () => {
        this.pricingExpanded = !this.pricingExpanded;
        this.quickSignature = undefined;
        this.renderQuick();
        this.position();
      });
      card.append(toggle);

      const details = document.createElement('div');
      details.className = 'quick-pricing-body';
      details.hidden = !this.pricingExpanded;
      const unit = document.createElement('div');
      unit.className = 'quick-pricing-unit';
      unit.textContent = t('Per 1M tokens');
      details.append(unit, pricingRows(cost));
      card.append(details);
      body.append(card);
    }

    panel.append(body);
    this.popup.replaceChildren(panel);
    this.restoreQuickFocus(focused);
  }

  private restoreQuickFocus(focused?: string): void {
    if (!focused) return;
    const target = Array.from(this.popup.querySelectorAll<HTMLElement>('[data-focus-key]:not(:disabled)')).find((element) => element.dataset.focusKey === focused);
    (target ?? this.popup.querySelector<HTMLElement>('[role=option][aria-selected=true]:not(:disabled)')
      ?? this.popup.querySelector<HTMLElement>('[role=option]:not(:disabled), [role=menuitem]:not(:disabled)'))?.focus();
  }

  private position(): void {
    if (!this.active) { return; }
    const anchor = this.active.button.getBoundingClientRect();
    const boundary = document.querySelector('main')!.getBoundingClientRect();
    const leftEdge = Math.max(12, boundary.left + 8);
    const rightEdge = Math.min(window.innerWidth - 12, boundary.right - 8);
    const available = Math.max(0, rightEdge - leftEdge);
    const quick = this.active.action.kind === 'quick';
    const compactModel = !!this.active.compactModel;
    const activeFields = this.groupFields(this.active.action);
    const modelMenu = compactModel || (quick && activeFields.length === 1
      && activeFields[0].userSetting?.key === 'agent.model');
    const permissionMenu = quick && !compactModel && activeFields.length === 1
      && isPermissionPolicyField(activeFields[0]);
    const width = Math.min(modelMenu || permissionMenu ? 320 : quick ? 292 : 336, available);
    let left = Math.min(Math.max(leftEdge, compactModel ? anchor.left : quick ? anchor.right - width : anchor.left), rightEdge - width);
    let total = width;
    let compact = false;
    this.popup.dataset.detailSide = '';
    if (quick && !compactModel && this.activeParam && this.groupFields(this.active.action).length > 1) {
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
    const room = Math.max(above, below);
    const notice = this.switchNotice;
    const sideWidth = Math.min(276, available - total - 8);
    const adjacent = sideWidth >= 220;
    let maxHeight = Math.min(modelMenu || permissionMenu ? 500 : 380, room);
    if (notice) {
      const { panel } = notice;
      panel.style.width = `${adjacent ? sideWidth : total}px`;
      panel.style.maxHeight = `${Math.max(64, adjacent ? window.innerHeight - 24 : room - 120)}px`;
      if (adjacent) left = Math.min(left, rightEdge - total - 8 - sideWidth);
      else maxHeight = Math.min(maxHeight, room - panel.offsetHeight - 8);
      panel.style.left = `${adjacent ? left + total + 8 : left}px`;
    }
    this.popup.style.left = `${left}px`;
    this.popup.style.top = down ? `${anchor.bottom + 8}px` : '';
    this.popup.style.bottom = down ? '' : `${window.innerHeight - anchor.top + 8}px`;
    this.popup.style.alignItems = quick && down ? 'start' : '';
    this.popup.style.width = `${total}px`;
    this.popup.style.maxHeight = `${Math.max(40, maxHeight)}px`;
    if (notice) {
      const { panel, trigger } = notice;
      const row = trigger.getBoundingClientRect();
      const list = this.popup.getBoundingClientRect();
      const top = adjacent ? row.top + (row.height - panel.offsetHeight) / 2
        : down ? list.bottom + 8 : list.top - panel.offsetHeight - 8;
      panel.style.top = `${Math.max(12, Math.min(top, window.innerHeight - panel.offsetHeight - 12))}px`;
    }
  }
}
