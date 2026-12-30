import { AGENT_INPUT_MODALITIES, formatContextWindowTokens, MODEL_THINKING_LEVELS, parseContextWindowOptionsInput, parseModelAttributes, type AgentModelAttributes, type AgentModelCost } from '../../../../shared/project-configuration/model-attributes';
import { t } from './localization';

const capabilityLabels = {
  vision: 'Vision', webSearch: 'Web search', reasoning: 'Model reasoning', toolCalling: 'Tool calling',
} as const;
const costLabels = {
  input: 'Input cost', output: 'Output cost', cacheRead: 'Cache read cost', cacheWrite: 'Cache write cost',
} as const;
const numberLabels = { contextWindow: 'Context window', maxTokens: 'Max output' } as const;

/** The optional model properties of a custom endpoint. Empty fields use runtime defaults. */
export class ModelAttributesEditor {
  readonly element = document.createElement('details');
  private readonly fields = document.createElement('div');
  private readonly flags = new Map<keyof typeof capabilityLabels, HTMLSelectElement>();
  private readonly limits = new Map<keyof typeof numberLabels, HTMLInputElement>();
  private readonly contextWindowOptions: HTMLInputElement;
  private readonly costs = new Map<keyof AgentModelCost, HTMLInputElement>();
  private readonly thinking = new Map<typeof MODEL_THINKING_LEVELS[number], { mode: HTMLSelectElement; value: HTMLInputElement }>();
  private readonly modalities: HTMLSelectElement;
  private readonly persistent: HTMLSelectElement;

  constructor() {
    this.element.className = 'settings-model-attributes';
    this.fields.className = 'settings-model-attribute-fields';
    const title = document.createElement('summary');
    title.textContent = t('Model parameters');
    this.element.append(title, this.fields);
    for (const key of Object.keys(capabilityLabels) as (keyof typeof capabilityLabels)[]) {
      this.flags.set(key, this.select(key, t(capabilityLabels[key]), [
        ['', t('Use default')], ['true', t('Supported')], ['false', t('Unsupported')],
      ]));
    }
    this.modalities = this.select('input', t('Input modalities'), [
      ['', t('Use default')], ['text', t('Text')], ['text,image', t('Text and image')], ['image', t('Image')],
    ]);
    for (const key of Object.keys(numberLabels) as (keyof typeof numberLabels)[]) {
      this.limits.set(key, this.number(key, t(numberLabels[key]), '1'));
    }
    this.contextWindowOptions = document.createElement('input');
    this.contextWindowOptions.type = 'text';
    this.contextWindowOptions.placeholder = t('e.g. 272K, 1M');
    this.append('contextWindowOptions', t('Selectable context windows'), this.contextWindowOptions);
    this.heading(t('Costs per million tokens'));
    for (const key of Object.keys(costLabels) as (keyof AgentModelCost)[]) {
      this.costs.set(key, this.number(`cost-${key}`, t(costLabels[key]), '0', 'any'));
    }
    this.persistent = this.select('thinking-persistent', t('Persistent reasoning (24 h)'), [
      ['', t('Use default')], ['persistent', t('Hosted clock')], ['codex', t('Codex compatible')], ['unsupported', t('Unsupported')],
    ]);
    this.persistent.title = t('Choose the Persistent protocol supported by your OpenAI Responses endpoint.');
    this.heading(t('Thinking level mapping'));
    for (const level of MODEL_THINKING_LEVELS) {
      if (level === 'persistent') continue;
      const label = t('Thinking level {0}', level);
      const mode = this.select(`thinking-${level}`, label, [
        ['', t('Use default')], ['unsupported', t('Unsupported')], ['custom', t('Custom')],
      ]);
      const value = document.createElement('input');
      value.maxLength = 64;
      value.setAttribute('aria-label', t('Value for thinking level {0}', level));
      const updateVisibility = () => { value.hidden = mode.value !== 'custom'; };
      mode.addEventListener('change', updateVisibility);
      mode.parentElement!.append(value);
      this.thinking.set(level, { mode, value });
      updateVisibility();
    }
  }

  private heading(label: string): void {
    const heading = document.createElement('h4');
    heading.textContent = label;
    this.fields.append(heading);
  }

  private append(key: string, label: string, control: HTMLElement): void {
    const row = document.createElement('div');
    row.className = 'settings-model-field';
    control.id = `user-model-attribute-${key}`;
    const caption = document.createElement('label');
    caption.textContent = label;
    caption.htmlFor = control.id;
    row.append(caption, control);
    this.fields.append(row);
  }

  private select(key: string, label: string, items: [string, string][]): HTMLSelectElement {
    const select = document.createElement('select');
    for (const [value, title] of items) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = title;
      select.append(option);
    }
    this.append(key, label, select);
    return select;
  }

  private number(key: string, label: string, min: string, step = '1'): HTMLInputElement {
    const input = document.createElement('input');
    input.type = 'number';
    input.min = min;
    input.step = step;
    this.append(key, label, input);
    return input;
  }

  write(attributes?: AgentModelAttributes): void {
    for (const [key, control] of this.flags) control.value = String(attributes?.[key] ?? '');
    this.modalities.value = AGENT_INPUT_MODALITIES.filter(value => attributes?.input?.includes(value)).join(',');
    for (const [key, input] of this.limits) input.value = String(attributes?.[key] ?? '');
    this.contextWindowOptions.value = attributes?.contextWindowOptions?.length
      ? attributes.contextWindowOptions.map(formatContextWindowTokens).join(', ') : '';
    for (const [key, input] of this.costs) input.value = String(attributes?.cost?.[key] ?? '');
    const persistent = attributes?.thinkingLevelMap?.persistent;
    this.persistent.value = persistent === null ? 'unsupported' : persistent ?? '';
    for (const [level, { mode, value }] of this.thinking) {
      const target = attributes?.thinkingLevelMap?.[level];
      mode.value = target === undefined ? '' : target === null ? 'unsupported' : 'custom';
      value.value = target ?? '';
      value.hidden = mode.value !== 'custom';
    }
  }

  read(): AgentModelAttributes {
    const attributes: Record<string, unknown> = {};
    for (const [key, select] of this.flags) if (select.value) attributes[key] = select.value === 'true';
    if (this.modalities.value) attributes.input = this.modalities.value.split(',');
    for (const [key, input] of this.limits) if (input.value) attributes[key] = input.valueAsNumber;
    const windowOptions = parseContextWindowOptionsInput(this.contextWindowOptions.value);
    if (windowOptions === null) throw new TypeError('Invalid contextWindowOptions.');
    if (windowOptions !== undefined) attributes.contextWindowOptions = windowOptions;
    if ([...this.costs.values()].some(input => input.value)) {
      attributes.cost = Object.fromEntries([...this.costs].map(([key, input]) => [key, input.valueAsNumber]));
    }
    const levels: Record<string, string | null> = {};
    if (this.persistent.value) levels.persistent = this.persistent.value === 'unsupported' ? null : this.persistent.value;
    for (const [level, { mode, value }] of this.thinking) {
      if (mode.value === 'unsupported') levels[level] = null;
      if (mode.value === 'custom') levels[level] = value.value;
    }
    if (Object.keys(levels).length) attributes.thinkingLevelMap = levels;
    return parseModelAttributes(attributes);
  }
}
