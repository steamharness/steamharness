import { afterEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@steamharness/i18n';
import { ParameterActions } from '../web/ui/parameter-actions';
import type { Parameters, ParamState, ParamValue, ParamValues } from '../web/workflow-types';
import { projectWithUserSettings, type Project } from '../web/workflow-types';

afterEach(() => vi.unstubAllGlobals());

function fixture(projectModel?: (id: string) => { name: string; model: string } | undefined) {
  class Element extends EventTarget {
    hidden = false; id = ''; className = ''; textContent = ''; title = ''; ariaLabel = ''; ariaHidden = '';
    type = ''; tabIndex = 0; disabled = false; clientWidth = 400;
    style: Record<string, string> = {}; scrollTop = 0;
    children: Element[] = []; dataset: Record<string, string> = {}; attributes = new Map<string, string>();
    constructor(readonly tagName = 'div') { super(); }
    append(...elements: Element[]) { this.children.push(...elements); }
    replaceChildren(...elements: Element[]) { this.children = elements; }
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    removeAttribute(name: string) { this.attributes.delete(name); }
    getAttribute(name: string) {
      return name.startsWith('data-') ? this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())]
        : this.attributes.get(name);
    }
    contains(node: unknown): boolean { return node === this || this.children.some(child => child.contains(node)); }
    querySelectorAll(selector: string): Element[] {
      const matches = (element: Element, part: string) => {
        const tag = part.match(/^[a-z]+/)?.[0];
        return (!tag || element.tagName === tag) && (!part.includes(':not(:disabled)') || !element.disabled)
          && [...part.matchAll(/\.([\w-]+)/g)].every(([, name]) => element.className.split(' ').includes(name))
          && [...part.matchAll(/\[([^=\]]+)(?:=([^\]]+))?\]/g)].every(([, name, value]) => value === undefined
            ? element.getAttribute(name) !== undefined : element.getAttribute(name) === value);
      };
      return this.children.flatMap(child => [
        ...(selector.split(',').some(part => matches(child, part.trim())) ? [child] : []), ...child.querySelectorAll(selector),
      ]);
    }
    querySelector(selector: string): Element | null { return this.querySelectorAll(selector)[0] ?? null; }
    focus() { documentState.activeElement = this; }
    getClientRects() { return this.hidden ? [] : [this.getBoundingClientRect()]; }
    getBoundingClientRect() {
      const summary = this.children.find(child => child.className === 'param-action-summary');
      const width = this.tagName === 'main' ? 800 : this.dataset.iconOnly === 'true' ? 32 : Math.min(240, 30 + (summary?.textContent.length ?? 0) * 6);
      return { width, left: 0, right: width, top: 500, bottom: 532, height: 32 };
    }
  }
  const container = new Element();
  const documentState = Object.assign(new EventTarget(), { body: new Element(), activeElement: new Element(),
    createElement: (tag: string) => new Element(tag), createTextNode: (text: string) => Object.assign(new Element('#text'), { textContent: text }),
    querySelector: () => new Element('main') });
  const viewport = Object.assign(new EventTarget(), { innerWidth: 1280, innerHeight: 700 });
  const frames: FrameRequestCallback[] = [];
  const observers: ResizeObserverCallback[] = [];
  vi.stubGlobal('document', documentState); vi.stubGlobal('window', viewport);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('getComputedStyle', () => ({ columnGap: '4px' }));
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) { observers.push(callback); }
    observe() {}
  });
  const state = { values: { model: 'long', permission: 'auto' } as ParamValues,
    states: {} as Record<string, ParamState>, disabled: false, loading: false, modelConfigurationRequired: false };
  const parameters: Parameters = { fields: [
    { name: 'model', type: 'string', control: 'select', options: [{ value: 'long', label: 'A long selected model' }, { value: 'short', label: 'Short' }] },
    { name: 'permission', label: 'Permission', type: 'string', control: 'select', defaultValue: 'auto', options: [
      { value: 'read', label: 'Read only' }, { value: 'workspace', label: 'Workspace' }, { value: 'auto', label: 'Auto approve' },
    ] },
  ], paramLayout: { actions: [
    { kind: 'quick', id: 'models', label: 'AI', icon: 'sparkle', summary: ['model'], params: ['model'] },
    { kind: 'quick', id: 'access', label: 'Permission', icon: 'shield', summary: ['permission'], params: ['permission'] },
  ] } };
  const onChange = vi.fn((name: string, value: ParamValue) => { state.values[name] = value; actions.update(); });
  const onReset = vi.fn((names: string[]) => {
    for (const name of names) {
      const field = parameters.fields.find(field => field.name === name);
      const value = field?.defaultValue ?? '';
      state.values[name] = field?.multiple || field?.control === 'checkboxes' ? value ? [value] : [] : value;
    }
    actions.update();
  });
  const onConfigureModel = vi.fn(), onOpenUserSetting = vi.fn();
  const actions = new ParameterActions(container as unknown as HTMLElement, { current: () => state,
    fieldRoot: () => new Element() as unknown as HTMLElement, onChange, onReset, onConfigureModel, onOpenUserSetting, projectModel });
  const flush = () => { for (const callback of frames.splice(0)) { callback(0); } };
  const resize = (width: number) => {
    container.clientWidth = width;
    for (const callback of observers) { callback([], {} as ResizeObserver); }
    flush();
  };
  actions.render(parameters); flush();
  return { actions, parameters, container, state, resize, flush, frames, popup: documentState.body.children[0], documentState, onChange, onReset, onConfigureModel, onOpenUserSetting };
}

describe('Quick parameter triggers', () => {
  it('opens project configuration when standalone Web falls back from the host model binding', () => {
    const f = fixture();
    f.parameters.fields[0].userSetting = { key: 'agent.model', mode: 'default' };
    const source = { ...f.parameters, entrypoints: [] } as unknown as Project;
    const standalone = projectWithUserSettings(source, { agent: { permissionPolicy: 'auto' } });
    f.state.states.model = { resolvedOptions: [] }; f.state.modelConfigurationRequired = true;
    f.actions.render(standalone); f.flush();
    f.container.children[0].dispatchEvent(new Event('click'));
    expect(f.onConfigureModel).toHaveBeenCalledOnce();
    expect(f.onOpenUserSetting).not.toHaveBeenCalled();
  });
  it('keeps model management reachable in grouped selectors during loading and active tasks', () => {
    const f = fixture();
    f.parameters.fields[0].userSetting = { key: 'agent.model', mode: 'default' };
    f.parameters.paramLayout!.actions = [{ kind: 'quick', id: 'ai', label: 'AI', params: ['model', 'permission'] }];
    f.state.disabled = true; f.state.loading = true; f.state.states.model = { resolvedOptions: [] };
    f.actions.render(f.parameters); f.flush();
    expect(f.container.children[0].disabled).toBe(false);
    f.container.children[0].dispatchEvent(new Event('click'));
    const row = f.popup.querySelector('[data-param=model]')!;
    expect(row.disabled).toBe(false);
    row.dispatchEvent(new Event('click'));
    f.actions.update();
    expect(f.popup.hidden).toBe(false);
    expect(f.popup.querySelector('[role=status]')?.textContent).toBe('Loading...');
    expect(f.popup.querySelectorAll('[role=option]').every(option => option.disabled)).toBe(true);
    f.popup.querySelector('[data-focus-key=manage-models]')!.dispatchEvent(new Event('click'));
    expect(f.onOpenUserSetting).toHaveBeenCalledWith('agent.model');
    expect(f.onChange).not.toHaveBeenCalled();
  });
  it.each(['default', 'fixed'] as const)('user models (%s) open available choices before the model-settings management action', mode => {
    const f = fixture();
    f.parameters.fields[0].userSetting = { key: 'agent.model', mode };
    f.parameters.fields[0].userSettingValue = 'long';
    f.state.values.model = ''; f.state.modelConfigurationRequired = true;
    f.actions.render(f.parameters); f.flush();
    f.container.children[0].dispatchEvent(new Event('click'));
    expect(f.popup.hidden).toBe(false); expect(f.onConfigureModel).not.toHaveBeenCalled();
    expect(f.popup.querySelectorAll('[role=option]')).toHaveLength(2);
    expect(f.popup.querySelectorAll('[role=option]').every(option => option.disabled)).toBe(mode === 'fixed');
    expect(f.popup.querySelectorAll('[role=option][aria-selected=true]')).toHaveLength(1);
    expect(f.onOpenUserSetting).not.toHaveBeenCalled();
    f.popup.querySelector('[data-focus-key=manage-models]')!.dispatchEvent(new Event('click'));
    expect(f.onOpenUserSetting).toHaveBeenCalledWith('agent.model');
    f.state.states.model = { resolvedOptions: [] }; f.actions.update();
    expect(f.container.children[0].disabled).toBe(false);
    expect(f.container.children[0].children.find(child => child.className === 'param-action-summary')?.textContent).toBe('Configure model');
    expect(f.container.children[0].title).toContain('No available models. Open Settings to add a model.');
    expect(f.container.children[0].getAttribute('aria-controls')).toBeUndefined();
    f.container.children[0].dispatchEvent(new Event('click'));
    expect(f.popup.hidden).toBe(true);
    expect(f.onOpenUserSetting).toHaveBeenCalledTimes(2);
    expect(f.onOpenUserSetting).toHaveBeenLastCalledWith('agent.model');
    expect(f.onChange).not.toHaveBeenCalled();
    expect(f.actions.openForField('model')).toBe(true);
    expect(f.onOpenUserSetting).toHaveBeenCalledTimes(3);
    f.state.states.model = { resolvedOptions: [{ value: 'new', label: 'New model' }] }; f.actions.update();
    f.container.children[0].dispatchEvent(new Event('click'));
    expect(f.popup.hidden).toBe(false);
    expect(f.popup.querySelectorAll('[role=option]')).toHaveLength(1);
    expect(f.container.children[0].title).not.toContain('No available models');
  });
  it('guides an empty grouped user model to settings during active tasks and before its first resolver result', () => {
    const f = fixture();
    f.parameters.fields[0].userSetting = { key: 'agent.model', mode: 'default' };
    f.parameters.fields[0].userSettingValue = '';
    f.parameters.fields[0].options = [];
    f.parameters.paramLayout!.actions = [{ kind: 'quick', id: 'ai', label: 'AI', summary: ['permission'], params: ['model', 'permission'] }];
    f.state.disabled = true; f.state.loading = true;
    f.actions.render(f.parameters);
    const button = f.container.children[0];
    expect(button.disabled).toBe(false);
    expect(button.ariaLabel).toContain('Configure model');
    expect(button.ariaLabel).not.toContain('Auto approve');
    button.dispatchEvent(new Event('click'));
    expect(f.popup.hidden).toBe(true);
    expect(f.onOpenUserSetting).toHaveBeenCalledWith('agent.model');
    expect(f.onChange).not.toHaveBeenCalled();
  });
  it('turns an empty configured-model selector into a setup shortcut and restores choices after saving', () => {
    const f = fixture(), button = f.container.children[0];
    f.state.states.model = { resolvedOptions: [] };f.state.values.model='';
    f.state.modelConfigurationRequired = true; f.state.loading = true; f.actions.update();
    expect(button.disabled).toBe(false);expect(button.ariaLabel).toContain('Configure model');
    expect(button.attributes.get('aria-haspopup')).toBe('dialog');
    expect(button.attributes.get('aria-controls')).toBe('project-information-dialog');
    button.dispatchEvent(new Event('click'));expect(f.onConfigureModel).toHaveBeenCalledOnce();
    expect(f.popup.hidden).toBe(true);expect(f.onChange).not.toHaveBeenCalled();
    f.state.modelConfigurationRequired=false;f.state.loading=false;
    f.state.states.model={resolvedOptions:[{value:'saved',label:'Saved model'}]};f.state.values.model='saved';f.actions.update();
    expect(button.ariaLabel).toContain('Saved model');expect(button.attributes.get('aria-haspopup')).toBe('menu');
    button.dispatchEvent(new Event('click'));expect(f.popup.hidden).toBe(false);expect(f.onConfigureModel).toHaveBeenCalledOnce();
    f.state.modelConfigurationRequired=true;f.actions.update();expect(f.popup.hidden).toBe(true);
  });

  it('shows declared icons and selected values, keeping the group name in accessible tooltips', () => {
    const f = fixture();
    const [model, permission] = f.container.children;
    expect(model.children[0].className).toBe('codicon codicon-sparkle');
    expect(permission.children[0].className).toBe('codicon codicon-shield');
    expect(permission.children.find(child => child.className === 'param-action-label')?.hidden).toBe(true);
    expect(permission.children.find(child => child.className === 'param-action-summary')?.textContent).toBe('Auto approve');
    expect(permission.title).toBe('Permission: Auto approve');
    expect(permission.ariaLabel).toBe(permission.title);
    expect(permission.attributes.get('aria-haspopup')).toBe('menu');
    expect(f.container.children.every(button => !button.children.some(child => child.className.includes('chevron-up')))).toBe(true);
    f.parameters.paramLayout!.actions[0] = { kind: 'quick', id: 'custom', label: 'Model', summary: ['model'], params: ['model'] };
    f.actions.render(f.parameters); f.flush();
    expect(f.container.children[0].children[0].className).toBe('codicon codicon-settings');
  });

  it('collapses from right to left and restores text when space returns', () => {
    const f = fixture();
    const collapsed = () => f.container.children.map(button => button.dataset.iconOnly);
    expect(collapsed()).toEqual(['false', 'false']);
    f.resize(200); expect(collapsed()).toEqual(['false', 'true']);
    f.resize(100); expect(collapsed()).toEqual(['true', 'true']);
    expect(f.container.children[1].title).toBe('Permission: Auto approve');
    f.resize(400); expect(collapsed()).toEqual(['false', 'false']);
  });

  it('refits after changes to selections and visibility, batching repeated updates in one frame', () => {
    const f = fixture();
    f.resize(200); expect(f.container.children[1].dataset.iconOnly).toBe('true');
    f.state.values.model = 'short';
    f.actions.update(); f.actions.update(); expect(f.frames).toHaveLength(1); f.flush();
    expect(f.container.children.map(button => button.dataset.iconOnly)).toEqual(['false', 'false']);
    f.state.values.model = 'long'; f.state.states.permission = { visible: false };
    f.actions.update(); f.flush();
    expect(f.container.children[1].hidden).toBe(true);
    expect(f.container.children[0].dataset.iconOnly).toBe('false');
    f.state.disabled = true; f.actions.update(); f.flush();
    expect(f.container.children[0].disabled).toBe(true);
  });
});

describe('Quick parameter menus', () => {
  it('groups account and custom models in one menu while pairing effort and context in the model config panel', () => {
    const f = fixture();
    const model = f.parameters.fields[0];
    model.userSetting = { key: 'agent.model', mode: 'default' }; model.userSettingValue = 'short';
    model.userModelSources = { long: 'third-party', short: 'system' };
    model.userModelContextWindows = {
      short: { defaultWindow: 272_000, options: [272_000, 1_000_000] },
      long: { defaultWindow: 200_000, options: [200_000] },
    };
    f.parameters.fields.push({ name: 'effort', type: 'string', label: 'Effort', control: 'select', defaultValue: 'medium', options: [
      { value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' },
    ] });
    f.parameters.paramLayout!.actions.push({ kind: 'quick', id: 'effort', label: 'Effort', params: ['effort'], summary: ['effort'] });
    f.state.values.model = ''; f.actions.render(f.parameters); f.flush();

    const [modelBtn, configBtn, permissionBtn] = f.container.children;
    expect(modelBtn.dataset.actionId).toBe('models');
    expect(modelBtn.dataset.hasConfig).toBe('true');
    expect(configBtn.dataset.actionId).toBe('effort');
    expect(configBtn.children.find(child => child.className === 'param-action-summary')?.textContent).toBe('Medium · 272K');
    expect(permissionBtn.dataset.actionId).toBe('access');

    modelBtn.dispatchEvent(new Event('click'));
    expect(f.popup.querySelectorAll('.quick-model-group').map(group => group.textContent)).toEqual(['Built-in models', 'Custom models']);
    expect(f.popup.querySelectorAll('[role=option]').map(option => option.dataset.focusKey)).toEqual(['option:short', 'option:long']);
    const selectedRow = f.popup.querySelector('[role=option][aria-selected=true]')!;
    expect(selectedRow.dataset.focusKey).toBe('option:short');
    const selectedConfig = f.popup.querySelector('[data-focus-key=config:short]')!;
    expect(selectedConfig.querySelector('.quick-model-meta-text')?.textContent).toBe('Medium · 272K');
    const unselectedConfig = f.popup.querySelector('[data-focus-key=config:long]')!;
    expect(unselectedConfig.querySelector('.quick-model-meta-text')?.textContent).toBe('Medium · 200K');
    expect(f.popup.children).toHaveLength(1); expect(f.popup.style.width).toBe('320px');
    expect(f.popup.querySelectorAll('.quick-param-row, .quick-detail-heading')).toHaveLength(0);
    expect(f.popup.querySelector('[data-focus-key=manage-models]')?.textContent).toBe('Add model');

    // Clicking the model name area itself selects/confirms directly and closes the popover.
    selectedRow.dispatchEvent(new Event('click'));
    expect(f.popup.hidden).toBe(true);

    // Reopen and click the right config pill area on the selected model to enter effort & context config.
    modelBtn.dispatchEvent(new Event('click'));
    f.popup.querySelector('[data-focus-key=config:short]')!.dispatchEvent(new Event('click'));
    expect(f.popup.hidden).toBe(false);
    expect(f.popup.querySelector('.quick-model-config-title')?.textContent).toBe('Short');
    expect(f.popup.querySelector('[data-param=effort]')!.querySelectorAll('[role=option]').map(option => option.dataset.focusKey)).toEqual(['option:low', 'option:medium']);
    expect(f.popup.querySelector('[data-param=contextWindow]')!.querySelectorAll('[role=option]').map(option => option.dataset.focusKey))
      .toEqual(['context:272000', 'context:1000000']);

    // Selecting 1M context and Low effort updates values while keeping the config panel open.
    f.popup.querySelector('[data-focus-key=context:1000000]')!.dispatchEvent(new Event('click'));
    expect(f.onChange).toHaveBeenLastCalledWith('contextWindow', '1000000');
    expect(configBtn.children.find(child => child.className === 'param-action-summary')?.textContent).toBe('Medium · 1M');
    f.popup.querySelector('[data-focus-key=option:low]')!.dispatchEvent(new Event('click'));
    expect(f.state.values.effort).toBe('low');
    expect(configBtn.children.find(child => child.className === 'param-action-summary')?.textContent).toBe('Low · 1M');
    expect(f.popup.hidden).toBe(false);

    // Selecting default context (272K) resets contextWindow override back to empty string.
    f.popup.querySelector('[data-focus-key=context:272000]')!.dispatchEvent(new Event('click'));
    expect(f.onChange).toHaveBeenLastCalledWith('contextWindow', '');
    expect(configBtn.children.find(child => child.className === 'param-action-summary')?.textContent).toBe('Low · 272K');

    // Navigating back returns to the compact model list; clicking the right config pill of another model selects it and opens its config panel.
    f.popup.querySelector('[data-focus-key=back]')!.dispatchEvent(new Event('click'));
    expect(f.popup.querySelectorAll('.quick-model-group')).toHaveLength(2);
    expect(f.popup.querySelector('[data-focus-key=config:long]')!.querySelector('.quick-model-meta-text')?.textContent).toBe('Low · 200K');
    f.popup.querySelector('[data-focus-key=config:long]')!.dispatchEvent(new Event('click'));
    expect(f.onChange).toHaveBeenLastCalledWith('model', 'long');
    expect(f.popup.hidden).toBe(false);
    expect(f.popup.querySelector('.quick-model-config-title')?.textContent).toBe('A long selected model');
    const singleContext = f.popup.querySelector('[data-param=contextWindow]')!;
    expect(singleContext).not.toBeNull();
    expect(singleContext.dataset.readonly).toBe('true');
    expect(singleContext.querySelectorAll('[role=option]')).toHaveLength(0);
    expect(singleContext.querySelector('.quick-segment-readonly')?.textContent).toBe('200K');
    const onChangeCallsBefore = f.onChange.mock.calls.length;
    singleContext.querySelector('.quick-segment-readonly')!.dispatchEvent(new Event('click'));
    expect(f.onChange).toHaveBeenCalledTimes(onChangeCallsBefore);
    // Model 'long' has only a single 200K window, so the config view displays 200K read-only while the pill displays 200K alongside effort.
    expect(configBtn.children.find(child => child.className === 'param-action-summary')?.textContent).toBe('Low · 200K');

    // Selecting another model from the main row selects it directly and closes.
    f.popup.querySelector('[data-focus-key=back]')!.dispatchEvent(new Event('click'));
    expect(f.popup.querySelector('[data-focus-key=config:short]')!.querySelector('.quick-model-meta-text')?.textContent).toBe('Low · 272K');
    f.popup.querySelector('[data-focus-key=option:short]')!.dispatchEvent(new Event('click'));
    expect(f.onChange).toHaveBeenLastCalledWith('model', 'short');
    expect(f.popup.hidden).toBe(true);
    f.state.values.model = 'long'; f.actions.update();

    // Clicking the right half of the composer pill opens the config view directly.
    configBtn.dispatchEvent(new Event('click'));
    expect(f.popup.querySelectorAll('.quick-model-group')).toHaveLength(0);
    expect(f.popup.querySelector('[data-param=effort]')!.querySelectorAll('[role=option]').map(option => option.dataset.focusKey)).toEqual(['option:low', 'option:medium']);
    expect(f.popup.querySelector('[data-param=contextWindow]')?.dataset.readonly).toBe('true');
    expect(f.popup.querySelector('[data-param=contextWindow]')!.querySelector('.quick-segment-readonly')?.textContent).toBe('200K');
    expect(f.popup.querySelectorAll('.quick-config-hint').some(hint => hint.textContent?.includes('200,000 tokens'))).toBe(true);
    f.popup.querySelector('[data-focus-key=option:medium]')!.dispatchEvent(new Event('click'));
    expect(f.state.values.model).toBe('long'); expect(f.state.values.effort).toBe('medium');

    // When a model has no known context window at all, the Context size section is omitted.
    delete model.userModelContextWindows!.long;
    f.actions.update();
    expect(f.popup.querySelector('[data-param=contextWindow]')).toBeNull();
    model.userModelContextWindows!.long = { defaultWindow: 200_000, options: [200_000] };
    f.actions.update();

    f.popup.querySelector('[data-focus-key=back]')!.dispatchEvent(new Event('click'));
    f.popup.querySelector('[data-focus-key=manage-models]')!.dispatchEvent(new Event('click'));
    expect(f.onOpenUserSetting).toHaveBeenCalledWith('agent.model');
  });

  it('exposes a context-only config segment when a model has multiple context windows without an effort field', () => {
    const f = fixture();
    const model = f.parameters.fields[0];
    model.userSetting = { key: 'agent.model', mode: 'default' }; model.userSettingValue = 'short';
    model.userModelContextWindows = {
      short: { defaultWindow: 272_000, options: [272_000, 1_000_000] },
      long: { defaultWindow: 200_000, options: [200_000] },
    };
    f.state.values.model = '';
    f.actions.render(f.parameters); f.flush();

    const [modelBtn, configBtn] = f.container.children;
    expect(configBtn.dataset.actionId).toBe('contextWindow');
    expect(configBtn.hidden).toBe(false);
    expect(configBtn.children.find(child => child.className === 'param-action-summary')?.textContent).toBe('272K');

    configBtn.dispatchEvent(new Event('click'));
    expect(f.popup.querySelector('[data-param=effort]')).toBeNull();
    expect(f.popup.querySelector('[data-param=contextWindow]')!.querySelectorAll('[role=option]')).toHaveLength(2);
    f.popup.querySelector('[data-focus-key=context:1000000]')!.dispatchEvent(new Event('click'));
    expect(f.state.values.contextWindow).toBe('1000000');
    expect(configBtn.children.find(child => child.className === 'param-action-summary')?.textContent).toBe('1M');

    f.popup.querySelector('.quick-reset')!.dispatchEvent(new Event('click'));
    expect(f.onReset).toHaveBeenCalledWith(['contextWindow']);

    // Switching to a model with only one context window hides the context-only config segment.
    f.state.values.model = 'long'; f.actions.update();
    expect(configBtn.hidden).toBe(true);
    expect(modelBtn.dataset.hasConfig).toBe('false');
  });

  it('falls back from persistent effort when previewing an unselected model that does not support persistent reasoning', () => {
    const f = fixture();
    const model = f.parameters.fields[0];
    model.userSetting = { key: 'agent.model', mode: 'default' }; model.userSettingValue = 'short';
    model.userModelSources = { short: 'system', long: 'system' };
    model.userPersistentModels = ['short'];
    model.userModelContextWindows = {
      short: { defaultWindow: 272_000, options: [272_000, 1_000_000] },
      long: { defaultWindow: 1_000_000, options: [] },
    };
    f.parameters.fields.push({ name: 'effort', type: 'string', label: 'Effort', control: 'select', defaultValue: 'high', options: [
      { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }, { value: 'persistent', label: 'Persistent' },
    ] });
    f.parameters.paramLayout!.actions.push({ kind: 'quick', id: 'effort', label: 'Effort', params: ['effort'], summary: ['effort'] });
    f.state.values.model = '';
    f.state.values.effort = 'persistent';
    f.actions.render(f.parameters); f.flush();

    f.container.children[0].dispatchEvent(new Event('click'));
    expect(f.popup.querySelector('[data-focus-key=config:short]')!.querySelector('.quick-model-meta-text')?.textContent).toBe('Persistent · 272K');
    expect(f.popup.querySelector('[data-focus-key=config:long]')!.querySelector('.quick-model-meta-text')?.textContent).toBe('High · 1M');
  });

  it('displays collapsible model pricing details inside the expanded model config panel', () => {
    const f = fixture();
    const model = f.parameters.fields[0];
    model.userSetting = { key: 'agent.model', mode: 'default' }; model.userSettingValue = 'short';
    model.userModelSources = { short: 'system', long: 'third-party' };
    model.userModelContextWindows = { short: { defaultWindow: 272_000, options: [272_000, 1_000_000] } };
    model.userModelCosts = {
      short: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 3.125 },
    };
    f.parameters.fields.push({ name: 'effort', type: 'string', label: 'Effort', control: 'select', defaultValue: 'medium', options: [
      { value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' },
    ] });
    f.parameters.paramLayout!.actions.push({ kind: 'quick', id: 'effort', label: 'Effort', params: ['effort'], summary: ['effort'] });
    f.state.values.model = ''; f.actions.render(f.parameters); f.flush();

    // Open config panel directly via right pill.
    f.container.children[1].dispatchEvent(new Event('click'));
    const card = f.popup.querySelector('.quick-pricing-card')!;
    expect(card).not.toBeNull();
    expect(card.querySelector('[data-focus-key=pricing-toggle]')?.getAttribute('aria-expanded')).toBe('true');
    expect(card.querySelector('.quick-pricing-body')?.hidden).toBe(false);
    expect(card.querySelector('.quick-pricing-unit')?.textContent).toBe('Per 1M tokens');
    expect(card.querySelectorAll('.quick-pricing-row').map(row => [
      row.dataset.pricingRow,
      row.querySelector('dt')?.textContent,
      row.querySelector('dd')?.textContent,
    ])).toEqual([
      ['input', 'Input', '$2.5'],
      ['output', 'Output', '$15'],
      ['cacheRead', 'Cache read', '$0.25'],
      ['cacheWrite', 'Cache write', '$3.125'],
    ]);

    // Toggling collapses and preserves state across effort selection.
    card.querySelector('[data-focus-key=pricing-toggle]')!.dispatchEvent(new Event('click'));
    expect(f.popup.querySelector('[data-focus-key=pricing-toggle]')?.getAttribute('aria-expanded')).toBe('false');
    expect(f.popup.querySelector('.quick-pricing-body')?.hidden).toBe(true);
    f.popup.querySelector('[data-focus-key=option:low]')!.dispatchEvent(new Event('click'));
    expect(f.popup.querySelector('.quick-pricing-body')?.hidden).toBe(true);

    // Re-expand and switch to a model without pricing metadata: card is omitted.
    f.popup.querySelector('[data-focus-key=pricing-toggle]')!.dispatchEvent(new Event('click'));
    expect(f.popup.querySelector('.quick-pricing-body')?.hidden).toBe(false);
    f.popup.querySelector('[data-focus-key=back]')!.dispatchEvent(new Event('click'));
    f.popup.querySelector('[data-focus-key=config:long]')!.dispatchEvent(new Event('click'));
    expect(f.popup.querySelector('.quick-pricing-card')).toBeNull();
  });

  it('shows built-in models in the composer dropdown even when the user has no plan or quota', () => {
    const f = fixture();
    const model = f.parameters.fields[0];
    model.userSetting = { key: 'agent.model', mode: 'default' };
    model.userSettingValue = '';
    model.options = [];
    model.userUnavailableModels = [
      { model: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
      { model: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', temporarilyUnavailable: true },
    ];
    f.parameters.fields.push({ name: 'effort', type: 'string', label: 'Effort', control: 'select', defaultValue: 'high', options: [
      { value: 'low', label: 'Low' }, { value: 'high', label: 'High' },
    ] });
    f.parameters.paramLayout!.actions.push({ kind: 'quick', id: 'effort', label: 'Effort', params: ['effort'], summary: ['effort'] });
    f.state.values.model = '';
    f.state.states.model = { resolvedOptions: [] };
    f.actions.render(f.parameters); f.flush();

    const [modelBtn, configBtn] = f.container.children;
    expect(modelBtn.disabled).toBe(false);
    expect(modelBtn.children.find(child => child.className === 'param-action-summary')?.textContent).toBe('Configure model');
    expect(modelBtn.getAttribute('aria-haspopup')).toBe('menu');
    expect(configBtn.hidden).toBe(true);

    // Clicking opens the compact dropdown instead of jumping straight to Settings without previewing models.
    modelBtn.dispatchEvent(new Event('click'));
    expect(f.popup.hidden).toBe(false);
    expect(f.onOpenUserSetting).not.toHaveBeenCalled();
    expect(f.popup.querySelectorAll('.quick-model-group').map(group => group.textContent)).toEqual(['Built-in models']);
    expect(f.popup.querySelectorAll('[role=option]')).toHaveLength(0);
    const unavailable = f.popup.querySelectorAll('.quick-model-unavailable');
    expect(unavailable).toHaveLength(2);
    expect(unavailable.map(row => row.querySelector('.quick-model-name')?.textContent)).toEqual(['GPT-6.3 Astra', 'GPT-6.2 Sol']);
    expect(unavailable.map(row => row.querySelector('.quick-model-badge')?.textContent)).toEqual(['Get plan', 'Unavailable']);
    expect(unavailable[0].children[0].className).toBe('model-brand model-brand-openai');
    expect(f.popup.querySelector('[data-focus-key=reset]')?.disabled).toBe(true);

    // Clicking a locked built-in model opens model settings without selecting an unrunnable value.
    unavailable[0].dispatchEvent(new Event('click'));
    expect(f.popup.hidden).toBe(true);
    expect(f.onOpenUserSetting).toHaveBeenCalledWith('agent.model');
    expect(f.onChange).not.toHaveBeenCalled();
  });

  it('lists unavailable built-in models alongside unlocked built-in and custom models', () => {
    const f = fixture();
    const model = f.parameters.fields[0];
    model.userSetting = { key: 'agent.model', mode: 'default' };
    model.userSettingValue = 'short';
    model.userModelSources = { short: 'system', long: 'third-party' };
    model.userUnavailableModels = [{ model: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' }];
    f.state.values.model = '';
    f.actions.render(f.parameters); f.flush();

    f.container.children[0].dispatchEvent(new Event('click'));
    expect(f.popup.querySelectorAll('.quick-model-group').map(group => group.textContent)).toEqual(['Built-in models', 'Custom models']);
    expect(f.popup.querySelectorAll('[role=option]').map(row => row.dataset.focusKey)).toEqual(['option:short', 'option:long']);
    expect(f.popup.querySelectorAll('.quick-model-unavailable').map(row => row.dataset.unavailableModel)).toEqual(['gpt-6.3-astra']);
  });

  it('renders project model brands in the trigger and list without a host settings binding', () => {
    const f = fixture();
    const trigger = f.container.children[0];
    f.state.states.model = { resolvedOptions: [
      { value: 'long', label: 'Research', description: 'deepseek-flash' },
      { value: 'short', label: 'Another alias', description: 'gpt-5.6' },
      { value: 'other', label: 'deepseek-alias', description: 'unknown-model' },
    ] };
    f.actions.update();
    expect(trigger.children[0].className).toBe('model-brand model-brand-deepseek');
    expect(trigger.title).toBe('AI: Research');
    trigger.dispatchEvent(new Event('click'));
    const options = f.popup.querySelectorAll('[role=option]');
    expect(options.map(row => row.children[0].className)).toEqual([
      'model-brand model-brand-deepseek', 'model-brand model-brand-openai', 'codicon codicon-sparkle',
    ]);
    expect(f.popup.querySelector('[data-focus-key=manage-models]')).toBeNull();
    options[1].dispatchEvent(new Event('click'));
    expect(f.onChange).toHaveBeenCalledWith('model', 'short');
    expect(trigger.children[0].className).toBe('model-brand model-brand-openai');
    f.state.values.model = 'other'; f.actions.update();
    expect(trigger.children[0].className).toBe('codicon codicon-sparkle');
  });

  it('shows the saved project model while parameter resolution is paused without changing the selection', () => {
    const f = fixture(id => id === 'long' || !id ? { name: 'DeepSeek Flash', model: 'deepseek-flash' } : undefined);
    f.parameters.fields[0].options = [];
    f.state.disabled = true;
    f.actions.render(f.parameters);
    const trigger = f.container.children[0];
    for (const id of ['long', '']) {
      f.state.values.model = id; f.actions.update();
      expect(trigger.disabled).toBe(true);
      expect(trigger.title).toBe('AI: DeepSeek Flash');
      expect(trigger.children[0].className).toBe('model-brand model-brand-deepseek');
      expect(f.state.values.model).toBe(id);
    }
    f.state.values.model = 'deleted'; f.actions.update();
    expect(trigger.children[0].className).toBe('codicon codicon-sparkle');
    f.state.values.model = 'long'; f.state.states.model = { resolvedOptions: [] }; f.actions.update();
    expect(trigger.children[0].className).toBe('codicon codicon-sparkle');
    expect(f.onChange).not.toHaveBeenCalled();
  });

  it('uses the same model brand icons as Settings while keeping an unknown-model fallback', () => {
    const f = fixture();
    const model = f.parameters.fields[0];
    model.userSetting = { key: 'agent.model', mode: 'default' }; model.userSettingValue = 'deepseek';
    model.options = [
      { value: 'deepseek', label: 'DeepSeek Flash', description: 'deepseek-flash' },
      { value: 'gpt', label: 'GPT 5.6', description: 'gpt-5.6' },
      { value: 'custom', label: 'Custom', description: 'custom-model-7' },
    ];
    model.userModelSources = { deepseek: 'system', gpt: 'system', custom: 'third-party' };
    f.state.values.model = '';
    f.actions.render(f.parameters); f.flush();
    f.container.children[0].dispatchEvent(new Event('click'));
    const options = f.popup.querySelectorAll('[role=option]');
    expect(options.map(option => option.children[0]?.className)).toEqual([
      'model-brand model-brand-deepseek',
      'model-brand model-brand-openai',
      'codicon codicon-plug',
    ]);
    expect(f.container.children[0].children[0]?.className).toBe('model-brand model-brand-deepseek');
  });

  it('opens a single field directly and closes after selection, restoring trigger focus', () => {
    const f = fixture();
    const trigger = f.container.children[1];
    trigger.dispatchEvent(new Event('click'));
    const options = f.popup.querySelectorAll('[role=option]');
    expect(options.map(option => option.querySelector('.quick-option-copy')?.children[0].textContent))
      .toEqual(['Read only', 'Workspace', 'Auto approve']);
    expect(options.every(option => option.children[0].className === 'quick-option-copy'
      && option.children.at(-1)?.className === 'quick-option-check')).toBe(true);
    expect(options.map(option => option.querySelectorAll('.codicon-check').length)).toEqual([0, 0, 1]);
    expect(f.popup.querySelectorAll('.quick-param-row, .quick-detail-heading')).toHaveLength(0);
    expect(f.popup.children).toHaveLength(1);
    expect(f.popup.style.width).toBe('292px');
    expect(f.documentState.activeElement).toBe(options[2]);
    expect(options.map(option => option.getAttribute('aria-selected'))).toEqual(['false', 'false', 'true']);
    options[1].dispatchEvent(new Event('click'));
    expect(f.onChange).toHaveBeenCalledWith('permission', 'workspace');
    expect(f.popup.hidden).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(f.documentState.activeElement).toBe(trigger);
    expect(trigger.title).toBe('Permission: Workspace');
  });

  it('places quick choices below a high trigger and clears the old anchor when it moves', () => {
    const f = fixture(), trigger = f.container.children[1];
    const bounds = trigger.getBoundingClientRect();
    let top = 40;
    trigger.getBoundingClientRect = () => ({ ...bounds, top, bottom: top + bounds.height });
    trigger.dispatchEvent(new Event('click'));
    expect(f.popup.style).toMatchObject({ top: '80px', bottom: '', alignItems: 'start', maxHeight: '380px' });
    top = 460; f.resize(480);
    expect(f.popup.style).toMatchObject({ top: '', bottom: '248px', alignItems: '', maxHeight: '380px' });
    expect(f.documentState.activeElement?.getAttribute('aria-selected')).toBe('true');
  });

  it('keeps single-field multiselect and reset available without a submenu', () => {
    const f = fixture();
    f.parameters.fields[1].control = 'checkboxes';
    f.state.values.permission = ['read'];
    f.container.children[1].dispatchEvent(new Event('click'));
    expect(f.popup.querySelector('[role=listbox]')?.getAttribute('aria-multiselectable')).toBe('true');
    const workspace = f.popup.querySelectorAll('[role=option]')[1];
    workspace.focus(); workspace.dispatchEvent(new Event('click'));
    expect(f.state.values.permission).toEqual(['read', 'workspace']);
    expect(f.popup.hidden).toBe(false);
    expect(f.documentState.activeElement?.dataset.focusKey).toBe('option:workspace');
    f.popup.querySelectorAll('[role=option]')[1].dispatchEvent(new Event('click'));
    expect(f.state.values.permission).toEqual(['read']);
    f.popup.querySelector('.quick-reset')!.dispatchEvent(new Event('click'));
    expect(f.onReset).toHaveBeenCalledWith(['permission']);
    expect(f.state.values.permission).toEqual(['auto']);
    expect(f.popup.hidden).toBe(false);
    expect(f.popup.querySelectorAll('.quick-param-row, .quick-detail-heading')).toHaveLength(0);
  });

  it('applies resolved option visibility and disabled states to direct menus', () => {
    const f = fixture();
    f.state.values.permission = 'blocked';
    f.state.states.permission = { resolvedOptions: [
      { value: 'allowed', label: 'Allowed', description: 'Resolved choice' }, { value: 'blocked', label: 'Blocked' }, { value: 'hidden', label: 'Hidden' },
    ], options: { blocked: { disabled: true }, hidden: { visible: false } } };
    f.actions.update();
    f.container.children[1].dispatchEvent(new Event('click'));
    const options = f.popup.querySelectorAll('[role=option]');
    expect(options).toHaveLength(2);
    expect(options.map(option => option.disabled)).toEqual([false, true]);
    expect(options[0].querySelector('.quick-option-copy')?.children[1].textContent).toBe('Resolved choice');
    expect(f.documentState.activeElement).toBe(options[0]);
    f.state.states.permission.disabled = true; f.actions.update();
    expect(f.popup.querySelectorAll('[role=option]').every(option => option.disabled)).toBe(true);
    f.state.states.permission.disabled = false; f.state.loading = true; f.actions.update();
    expect(f.popup.querySelectorAll('[role=option]').every(option => option.disabled)).toBe(true);
    f.state.disabled = true; f.actions.update();
    expect(f.popup.hidden).toBe(true);
  });

  it('keeps multiple visible fields layered and switches to direct options when only one is visible', () => {
    const f = fixture();
    f.parameters.paramLayout!.actions = [{ kind: 'quick', id: 'settings', label: 'Settings', params: ['model', 'permission'], summary: ['model'] }];
    f.actions.render(f.parameters);
    f.container.children[0].dispatchEvent(new Event('click'));
    expect(f.popup.querySelectorAll('.quick-param-row')).toHaveLength(2);
    expect(f.popup.querySelectorAll('[role=option]')).toHaveLength(0);
    f.popup.querySelector('.quick-param-row')!.dispatchEvent(new Event('click'));
    expect(f.popup.querySelectorAll('.quick-detail-heading')).toHaveLength(1);
    expect(f.popup.querySelectorAll('[role=option]')).toHaveLength(2);
    f.popup.querySelectorAll('[role=option]')[1].dispatchEvent(new Event('click'));
    expect(f.state.values.model).toBe('short');
    expect(f.popup.hidden).toBe(false);
    expect(f.popup.querySelectorAll('[role=option]')).toHaveLength(0);
    f.state.states.permission = { visible: false }; f.actions.update();
    expect(f.popup.querySelectorAll('.quick-param-row, .quick-detail-heading')).toHaveLength(0);
    expect(f.popup.querySelectorAll('[role=option]')).toHaveLength(2);
    expect(f.popup.style.width).toBe('292px');
    expect(f.documentState.activeElement?.dataset.focusKey).toBe('option:short');
    f.state.states.model = { visible: false }; f.actions.update();
    expect(f.popup.hidden).toBe(true);
  });
});

describe('user setting parameter bindings', () => {
  it('shows the actual user value and opens settings directly for fixed bindings, even during a task', () => {
    const f = fixture(), field = f.parameters.fields[1];
    delete field.defaultValue;
    field.userSetting = { key: 'agent.permissionPolicy', mode: 'fixed' }; field.userSettingValue = 'read';
    f.state.values.permission = 'workspace'; f.state.loading = true; f.state.disabled = true;
    f.actions.update();
    const button = f.container.children[1];
    expect(button.title).toContain('Read only'); expect(button.title).toContain('Change in user settings');
    expect(button.getAttribute('aria-haspopup')).toBeUndefined(); expect(button.disabled).toBe(false);
    button.dispatchEvent(new Event('click'));
    expect(f.onOpenUserSetting).toHaveBeenCalledWith('agent.permissionPolicy');
    expect(f.popup.hidden).toBe(true); expect(f.onChange).not.toHaveBeenCalled();
    field.userSettingValue = 'auto'; f.actions.update(); expect(button.title).toContain('Auto approve');
    expect(f.actions.openForField('permission')).toBe(true); expect(f.onOpenUserSetting).toHaveBeenCalledTimes(2);
  });

  it('selects the system value among the original choices and keeps explicit overrides across settings changes', () => {
    const f = fixture(), field = f.parameters.fields[1];
    delete field.defaultValue;
    field.userSetting = { key: 'agent.permissionPolicy', mode: 'default' }; field.userSettingValue = 'workspace';
    f.state.values.permission = ''; f.actions.update();
    const button = f.container.children[1];
    expect(button.children[0].className).toBe('codicon codicon-shield');
    button.dispatchEvent(new Event('click'));
    expect(f.popup.querySelector('.quick-permission-note')?.textContent).toBe('Only applies to this conversation.');
    expect(f.popup.querySelectorAll('[role=option]')).toHaveLength(3);
    expect(f.popup.querySelectorAll('.quick-permission-icon').map(node => node.className)).toEqual([
      'codicon codicon-lock quick-permission-icon',
      'codicon codicon-shield quick-permission-icon',
      'codicon codicon-zap quick-permission-icon',
    ]);
    expect(f.popup.querySelector('[role=option][aria-selected=true]')?.dataset.focusKey).toBe('option:workspace');
    expect(f.popup.querySelector('[role=option][aria-selected=true]')?.querySelector('.quick-permission-badge')?.children[0]?.textContent).toBe('From settings');
    f.popup.querySelectorAll('[role=option]')[0].dispatchEvent(new Event('click'));
    expect(button.children[0].className).toBe('codicon codicon-lock');
    field.userSettingValue = 'auto'; f.actions.update(); expect(button.title).toBe('Permission: Read only');
    button.dispatchEvent(new Event('click')); f.popup.querySelector('.quick-reset')!.dispatchEvent(new Event('click'));
    expect(f.state.values.permission).toBe(''); expect(button.title).toBe('Permission: Auto approve');
    expect(button.children[0].className).toBe('codicon codicon-zap');
    expect(f.onOpenUserSetting).not.toHaveBeenCalled();

    // Clicking "Change default" in the top-right opens Studio permission settings.
    f.popup.querySelector('[data-focus-key=manage-permission]')!.dispatchEvent(new Event('click'));
    expect(f.popup.hidden).toBe(true);
    expect(f.onOpenUserSetting).toHaveBeenCalledWith('agent.permissionPolicy');
  });

  it('localizes effort levels and permission options in zh-CN and restores English cleanly', async () => {
    const previous = i18n.language;
    await i18n.changeLanguage('zh-CN');
    try {
      const f = fixture();
      const model = f.parameters.fields[0];
      model.label = 'Model';
      model.userSetting = { key: 'agent.model', mode: 'default' }; model.userSettingValue = 'short';
      model.userModelContextWindows = { short: { defaultWindow: 272_000, options: [272_000, 1_000_000] } };
      const permission = f.parameters.fields[1];
      delete permission.defaultValue;
      permission.userSetting = { key: 'agent.permissionPolicy', mode: 'default' }; permission.userSettingValue = 'auto';
      permission.options = [
        { value: 'read-only', label: 'Read only', description: 'Hide editing and command tools.' },
        { value: 'workspace', label: 'Workspace', description: 'Auto-approve edits and commands in the workspace; file and search tools stay within the workspace and mounted directories, while shell commands are not restricted to these paths.' },
        { value: 'auto', label: 'Auto approve', description: 'Approve all permissions that are not explicitly denied, including paths outside the workspace.' },
      ];
      f.parameters.fields.push({ name: 'effort', type: 'string', label: 'Effort', control: 'select', defaultValue: 'xhigh', options: [
        { value: 'minimal', label: 'Minimal' },
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
        { value: 'xhigh', label: 'Extra high' },
        { value: 'max', label: 'Max', description: 'Supported by selected models only.' },
        { value: 'persistent', label: 'Persistent', description: 'GPT-6.3 Astra · OpenAI Responses · 24 h' },
      ] });
      f.parameters.paramLayout!.actions.push({ kind: 'quick', id: 'effort', label: 'Effort', params: ['effort'], summary: ['effort'] });
      f.state.values.model = ''; f.state.values.permission = '';
      f.actions.render(f.parameters); f.flush();

      const [, configBtn, permissionBtn] = f.container.children;
      expect(configBtn.children.find(child => child.className === 'param-action-summary')?.textContent).toBe('极高 · 272K');
      expect(permissionBtn.children.find(child => child.className === 'param-action-summary')?.textContent).toBe('自动批准');
      expect(permissionBtn.title).toBe('权限: 自动批准');

      configBtn.dispatchEvent(new Event('click'));
      expect(f.popup.querySelector('[data-focus-key=back]')?.title).toBe('返回 模型');
      expect(f.popup.querySelector('[data-param=effort]')!.querySelectorAll('[role=option]').map(option => option.textContent || option.querySelector('.quick-segment-row-label')?.textContent))
        .toEqual(['最低', '低', '中等', '高', '极高', '最大值', '持续推理']);

      const [modelBtn] = f.container.children;
      modelBtn.dispatchEvent(new Event('click'));
      expect(f.popup.querySelector('[role=listbox]')?.ariaLabel).toBe('模型');

      permissionBtn.dispatchEvent(new Event('click'));
      expect(f.popup.querySelector('.quick-permission-scope')?.children[0]?.textContent).toBe('当前对话');
      expect(f.popup.querySelector('.quick-permission-note')?.textContent).toBe('本权限仅作用于此对话。');
      expect(f.popup.querySelector('[data-focus-key=manage-permission]')?.children[0]?.textContent).toBe('修改默认');
      expect(f.popup.querySelectorAll('.quick-permission-label').map(el => el.textContent)).toEqual(['只读', '工作区', '自动批准']);
      expect(f.popup.querySelector('.quick-permission-badge')?.children[0]?.textContent).toBe('来自设置');
    } finally {
      await i18n.changeLanguage(previous);
    }
  });

  it('respects disabled effort state in compact model rows and config reset, and resets contextWindow from model list', () => {
    const f = fixture();
    const model = f.parameters.fields[0];
    model.userSetting = { key: 'agent.model', mode: 'default' };
    model.userSettingValue = 'short';
    model.userModelContextWindows = {
      short: { defaultWindow: 200_000, options: [] },
      long: { defaultWindow: 272_000, options: [272_000, 1_000_000] },
    };
    f.parameters.fields.push({
      name: 'effort', type: 'string', label: 'Effort', control: 'select', defaultValue: 'high',
      options: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }],
    });
    f.parameters.paramLayout!.actions.push({ kind: 'quick', id: 'effort', label: 'Effort', params: ['effort'], summary: ['effort'] });
    f.state.values.model = 'short';
    f.state.states.effort = { disabled: true };
    f.actions.render(f.parameters); f.flush();

    const [modelBtn, configBtn] = f.container.children;
    expect(configBtn.disabled).toBe(true);
    modelBtn.dispatchEvent(new Event('click'));
    // Single-window model has no config trigger when effort is disabled; multi-window model still has one.
    expect(f.popup.querySelector('[data-model-config=short]')).toBeNull();
    expect(f.popup.querySelector('[data-model-config=long]')).not.toBeNull();

    // Resetting the model list still includes contextWindow even when current model has <= 1 option.
    f.popup.querySelector('[data-focus-key=reset]')!.dispatchEvent(new Event('click'));
    expect(f.onReset).toHaveBeenCalledWith(['model', 'contextWindow']);

    // Opening config for multi-window model while effort is disabled keeps reset scoped to contextWindow only.
    f.onReset.mockClear();
    f.popup.querySelector('[data-model-config=long]')!.dispatchEvent(new Event('click'));
    expect(f.popup.querySelector('[data-focus-key=reset]')?.disabled).toBe(false);
    f.popup.querySelector('[data-focus-key=reset]')!.dispatchEvent(new Event('click'));
    expect(f.onReset).toHaveBeenCalledWith(['contextWindow']);
  });
});
