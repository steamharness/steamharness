import { t } from '../localization';
import { diagnosticText } from './model-notice';
import { validateProjectValues, projectFormValue, type InputRequest, type ParamValues, type Field } from '../workflow-types';
import { iconButton, iconHtml } from './ui';
import { rangeField, updateRangeField } from './range-field';

interface PromptOptions {
  submit(values: ParamValues): void;
  stop(): void;
  files?(name: string): void;
  credential?(): void;
}

export class InputPrompt {
  readonly root = document.createElement('section');
  private readonly form = document.createElement('form');
  private readonly values: ParamValues = {};
  private readonly touched = new Set<string>();
  private readonly customAnswers = new Map<string, HTMLElement>();
  private readonly steps: number[];
  private index = 0;
  private busy = false;
  private openingCredential = false;
  private error = '';

  constructor(readonly request: InputRequest, private readonly options: PromptOptions) {
    const secure = request.credential || request.credentialUse;
    const fields = secure ? [] : request.params;
    this.steps = [...new Set(fields.map((field) => field.step ?? 1))].sort((a, b) => a - b);
    for (const field of fields) {
      const value = request.defaultValues?.[field.name] ?? field.defaultValue ?? '';
      this.values[field.name] = projectFormValue(field, value);
    }
    const plan = !secure && request.metadata?.type === 'agent-plan-approval';
    this.root.className = plan ? 'input-prompt plan-prompt' : 'input-prompt';
    const title = document.createElement('h2');
    title.textContent = request.credentialUse ? t('Use a saved Bot credential') : request.credential ? t('Bot credential')
      : plan ? t('Implement this plan?') : request.title;
    this.root.setAttribute('aria-label', title.textContent);
    const header = document.createElement('header'); header.append(title, iconButton('close', t("End run"), this.options.stop)); this.root.append(header);
    if (!secure && request.description) {
      const description = document.createElement('p'); description.textContent = request.description;
      if (plan) description.className = 'sr-only';
      this.root.append(description);
    }
    this.root.append(this.form);
    this.form.addEventListener('submit', (event) => { event.preventDefault(); });
    if (request.metadata?.type === 'agent-ask') this.form.addEventListener('input', () => {
      if (this.error) { this.error = ''; this.form.querySelector('[role=alert]')?.remove(); }
    });
    this.render();
  }

  setBusy(busy: boolean, error = ''): void { if (this.busy === busy && this.error === error) { return; } this.busy = busy; this.error = error; this.render(); }
  credentialFailed(error: string): void { this.openingCredential = false; this.busy = false; this.error = error; this.render(); }
  fileValue(name: string, value: string): void { this.values[name] = value; this.touched.add(name); this.render(); }

  private button(label: string, action: () => void, className = ''): HTMLButtonElement {
    const button = document.createElement('button'); button.type = 'button'; button.textContent = label;
    button.className = `prompt-button ${className}`; button.disabled = this.busy;
    button.addEventListener('click', action); return button;
  }

  private submit(values = this.values): void {
    if (this.busy) return;
    if (this.request.metadata?.type === 'agent-ask') {
      values = { ...values };
      for (const field of this.request.params) {
        const custom = field.name.endsWith('_custom');
        if (custom && !this.customSelected(field.name.slice(0, -'_custom'.length))) {
          delete values[field.name]; continue;
        }
        if ((custom || field.required) && !String(values[field.name] ?? '').trim()) {
          this.index = this.steps.indexOf(field.step ?? 1);
          this.error = t('Please enter {0}.', field.label || field.name); this.render();
          const id = `prompt-${this.request.requestId}-${field.name}`;
          const control = Array.from(this.form.elements).find(element => element.id === id);
          if (control instanceof HTMLElement) control.focus();
          else this.form.querySelector('input')?.focus();
          return;
        }
      }
    }
    try { validateProjectValues(this.request.params, values); this.busy = true; this.error = ''; this.render(); this.options.submit(values); }
    catch (error) { this.busy = false; this.error = String(error instanceof Error ? error.message : error); this.render(); }
  }

  private securePromptButton(label: string, waitingLabel = label): HTMLButtonElement {
    const open = this.button(this.openingCredential ? waitingLabel : label, () => { this.openingCredential = true; this.error = ''; this.render(); this.options.credential?.(); }, 'prompt-primary');
    open.disabled ||= this.openingCredential || !this.options.credential;
    if (this.openingCredential) open.setAttribute('aria-busy', 'true');
    return open;
  }

  private renderPlan(): void {
    const instructions = document.createElement('textarea');
    instructions.placeholder = t('What should change?'); instructions.ariaLabel = t('Revise instructions'); instructions.rows = 1;
    instructions.id = `prompt-${this.request.requestId}-instructions`;
    instructions.value = String(this.values.instructions ?? ''); instructions.disabled = this.busy;
    const approve = this.button(t('Execute plan'), () => this.submit({ decision: 'approve', instructions: instructions.value }), 'plan-approve');
    const marker = document.createElement('span'); marker.className = 'plan-marker'; marker.setAttribute('aria-hidden', 'true');
    const arrow = document.createElement('span'); arrow.innerHTML = iconHtml('arrow-right');
    approve.prepend(marker); approve.append(arrow);
    const row = document.createElement('div'); row.className = 'plan-revision'; row.innerHTML = iconHtml('edit');
    const revise = () => {
      if (instructions.value.trim()) this.submit({ decision: 'decline', instructions: instructions.value });
    };
    const modify = iconButton('arrow-up', t('Send feedback'), revise);
    modify.classList.add('plan-send'); modify.disabled = this.busy;
    const skip = this.button(t('Not now'), this.options.stop);
    skip.title = t('End this run without executing the plan');
    const update = () => {
      this.values.instructions = instructions.value;
      skip.hidden = !!instructions.value.trim(); modify.hidden = !skip.hidden;
    };
    instructions.addEventListener('input', update);
    instructions.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.shiftKey) return;
      event.preventDefault(); event.stopPropagation(); revise();
    });
    update(); row.append(instructions, skip, modify); this.form.append(approve, row);
  }

  private customSelected(name: string): boolean {
    const value = this.values[name];
    return Array.isArray(value) ? value.includes('custom') : value === 'custom';
  }

  private field(field: Field): HTMLElement {
    const root = document.createElement('div'); root.className = 'prompt-field';
    if (this.request.metadata?.type === 'agent-ask' && field.name.endsWith('_custom')) {
      const choice = field.name.slice(0, -'_custom'.length);
      root.hidden = !this.customSelected(choice);
      this.customAnswers.set(choice, root);
    }
    const label = document.createElement('label'); label.textContent = `${field.label || field.name}${field.required ? ' *' : ''}`;
    root.append(label);
    if (field.description && field.description !== this.request.title) {
      const description = document.createElement('p'); description.textContent = field.description; root.append(description);
    }
    const value = this.values[field.name];
    if (field.type === 'file' || field.control === 'audio') {
      let names = '';
      try {
        const files = JSON.parse(String(value || '[]'));
        names = (Array.isArray(files) ? files : [files]).map(file => file?.name ?? '').join(', ');
      } catch { /* An empty field has no file selection. */ }
      const selected = document.createElement('span'); selected.textContent = names; selected.hidden = !names;
      root.append(selected, this.button(t("Choose files"), () => this.options.files?.(field.name)));
    } else if (field.options?.length) {
      root.setAttribute('role', field.multiple || field.control === 'checkboxes' ? 'group' : 'radiogroup');
      root.setAttribute('aria-label', field.label || field.name);
      const multiple = field.multiple || field.control === 'checkboxes';
      for (const option of field.options) {
        const row = document.createElement('label'); row.className = 'prompt-choice';
        const input = document.createElement('input'); input.type = multiple ? 'checkbox' : 'radio';
        input.name = `${this.request.requestId}:${field.name}`; input.value = option.value; input.disabled = this.busy;
        input.checked = this.touched.has(field.name) && (Array.isArray(value) ? value.includes(option.value) : value === option.value);
        input.addEventListener('change', () => {
          this.touched.add(field.name);
          this.values[field.name] = multiple ? Array.from(root.querySelectorAll<HTMLInputElement>('input:checked')).map((control) => control.value) : option.value;
          const custom = this.customAnswers.get(field.name);
          if (custom) custom.hidden = !this.customSelected(field.name);
          if (!multiple && this.index < this.steps.length - 1 && this.request.params.filter((entry) => (entry.step ?? 1) === this.steps[this.index]).length === 1) { this.index++; this.render(); }
        });
        const text = document.createElement('span'); text.textContent = option.label || option.value;
        if (option.description) { const small = document.createElement('small'); small.textContent = option.description; text.append(small); }
        row.append(input, text); root.append(row);
      }
    } else {
      const control = field.control === 'textarea' ? document.createElement('textarea') : document.createElement('input');
      if (control instanceof HTMLInputElement) {
        control.type = field.type === 'boolean' ? 'checkbox' : field.type === 'number' ? 'number'
          : field.control === 'datetime' ? 'datetime-local' : ['date', 'time'].includes(field.control ?? '') ? field.control! : 'text';
        if (control.type === 'number') { control.step = 'any'; }
        if (control.type === 'checkbox') { control.checked = value === 'true'; }
      }
      control.id = `prompt-${this.request.requestId}-${field.name}`; label.htmlFor = control.id;
      const element = control instanceof HTMLInputElement && field.control === 'range' && field.range ? rangeField(control, field) : control;
      if (control instanceof HTMLInputElement && control.type === 'range') updateRangeField(control, value);
      else control.value = typeof value === 'string' ? value : JSON.stringify(value);
      control.disabled = this.busy;
      control.addEventListener('input', () => {
        this.touched.add(field.name);
        this.values[field.name] = control instanceof HTMLInputElement && control.type === 'checkbox' ? String(control.checked) : control.value;
      });
      root.append(element);
    }
    return root;
  }

  private render(): void {
    const active = document.activeElement;
    const focusName = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? active.id : '';
    this.form.replaceChildren();
    this.customAnswers.clear();
    if (this.request.credential) {
      const { name, kind, replace } = this.request.credential;
      const alias = document.createElement('p');
      alias.textContent = t('{0}: {1}', t(kind === 'ssh-private-key' ? 'SSH private key' : kind === 'password' ? 'Password'
        : kind === 'structured' ? 'Structured credential' : 'API key or token'), name);
      alias.style.overflowWrap = 'anywhere';
      this.form.append(alias);
      if (this.request.credential.fields?.length) {
        const fields = document.createElement('p');
        fields.textContent = t('Suggested fields: {0}', this.request.credential.fields.join(', '));
        fields.style.overflowWrap = 'anywhere'; this.form.append(fields);
      }
      this.form.append(this.securePromptButton(t(replace ? 'Open secure replacement' : 'Open secure input')));
    } else if (this.request.metadata?.type === 'agent-plan-approval') { this.renderPlan(); }
    else if (this.request.metadata?.type === 'tool-approval') {
      if (this.request.metadata.toolArguments !== undefined) { const details = document.createElement('details'); const summary = document.createElement('summary'); summary.textContent = t("Tool input"); const pre = document.createElement('pre'); pre.textContent = JSON.stringify(this.request.metadata.toolArguments, null, 2); details.append(summary, pre); this.form.append(details); }
      const actions = document.createElement('div'); actions.className = 'prompt-navigation';
      actions.append(this.button(t('Deny'), () => this.submit({ approved: 'false' })), this.button(t('Approve execution'), () => this.submit({ approved: 'true' }), 'prompt-primary')); this.form.append(actions);
    }
    else {
      for (const field of this.request.params.filter((field) => (field.step ?? 1) === this.steps[this.index])) { this.form.append(this.field(field)); }
      const navigation = document.createElement('div'); navigation.className = 'prompt-navigation';
      if (this.steps.length > 1) {
        const steps = document.createElement('div'); steps.className = 'prompt-steps';
        const previous = iconButton('chevron-left', t('Previous question'), () => { this.index--; this.render(); }); previous.disabled = this.busy || this.index === 0;
        const count = document.createElement('span'); count.textContent = `${this.index + 1} / ${this.steps.length}`; count.setAttribute('aria-live', 'polite');
        const next = iconButton('chevron-right', t('Next question'), () => { this.index++; this.render(); }); next.disabled = this.busy || this.index === this.steps.length - 1;
        steps.append(previous, count, next); navigation.append(steps);
      }
      if (!this.steps.length || this.index === this.steps.length - 1) {
        navigation.append(this.button(t("Resume run"), () => {
          const unconfirmed = this.request.params.find((field) => field.options?.length && field.required && !this.touched.has(field.name));
          if (unconfirmed) { this.error = t("Please confirm {0}", unconfirmed.label || unconfirmed.name); this.index = this.steps.indexOf(unconfirmed.step ?? 1); this.render(); return; }
          this.submit();
        }, 'prompt-primary'));
      }
      this.form.append(navigation);
    }
    if (this.error) { const error = document.createElement('p'); error.className = 'error'; error.setAttribute('role', 'alert'); error.textContent = diagnosticText(this.error); this.form.append(error); }
    for (const button of Array.from(this.root.querySelectorAll<HTMLButtonElement>('header > button'))) { button.disabled = this.busy; }
    if (focusName) { Array.from(this.form.querySelectorAll<HTMLElement>('[id]')).find((element) => element.id === focusName)?.focus(); }
  }
}
