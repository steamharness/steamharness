/** The public form contract shared by native workspaces and local executors. */
interface Field {
  name: string; type: string; flag?: string; shortFlag?: string; label?: string; control?: string; format?: string;
  required?: boolean; multiple?: boolean; defaultValue?: string; fixedValue?: string;
  userSetting?: { key: string; mode?: string }; userSettingValue?: string;
  options?: {value: string}[]; range?: { min: number; max: number };
}
type ParamValue = string | string[];
type ParamValues = Record<string, ParamValue>;
interface ParamState {
  value?: ParamValue | null; visible?: boolean; disabled?: boolean;
  resolvedOptions?: Field['options'] | null;
  options?: Record<string, { visible?: boolean; disabled?: boolean }>;
}
type Translate = (message: string, ...args: (string | number)[]) => string;
const english: Translate = (message, ...args) => message.replace(/\{(\d+)\}/g, (_, index) => String(args[index]));

export function projectParamEffectiveValue(field: Field, value?: ParamValue): ParamValue {
  const raw = projectParamValue(field, value);
  return field.userSetting && (field.userSetting.mode === 'fixed' || raw === '') ? field.userSettingValue ?? (field.userSetting.key === 'agent.model' ? '' : 'auto') : raw;
}

export function isEffortSelector(field: Field): boolean {
  return field.name === 'effort' && field.flag === '--effort' && field.type === 'string' && field.control === 'select'
    && !field.multiple && !!field.options?.some(option => option.value === 'high');
}

export function projectParamValue(field: Field, value: ParamValue = field.defaultValue ?? ''): ParamValue {
  if (field.userSetting && (field.userSetting.mode === 'fixed' || field.userSetting.key === 'agent.permissionPolicy' && value === 'inherit')) { return ''; }
  if ((value === '' || value === 'off') && isEffortSelector(field)) return 'high';
  if (field.type === 'file' || field.control === 'audio' || !(field.multiple || field.control === 'checkboxes') || Array.isArray(value)) { return value; }
  if (!value.trim()) { return []; }
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) { return parsed.filter((entry) => ['string', 'number', 'boolean'].includes(typeof entry)).map(String); }
  } catch { /* A single selection can also be an ordinary string. */ }
  return [value];
}

export function projectFormValue(field: Field, value: unknown): ParamValue {
  if (value === undefined || value === null) { return projectParamValue(field); }
  if (typeof value === 'string') { return projectParamValue(field, value); }
  if (field.type === 'file' || field.control === 'audio' || field.format === 'json') { return JSON.stringify(value); }
  return projectParamValue(field, Array.isArray(value) ? value.map(String) : String(value));
}

export function projectParamArgs(fields: Field[], values: ParamValues, states: Record<string, ParamState> = {}): string[] {
  const args: string[] = [];
  for (const field of fields) {
    if (states[field.name]?.visible === false) { continue; }
    if (field.userSetting?.mode === 'fixed') { continue; }
    const value = projectParamValue(field, values[field.name]);
    const entries = Array.isArray(value) ? value.length ? [JSON.stringify(value)] : [] : [value];
    for (const entry of entries) {
      if (entry === '') { continue; }
      if (field.flag) { args.push(field.flag, entry); }
      else if (field.type === 'positional') { args.push(entry); }
    }
  }
  return args;
}

export function validateProjectValues(fields: Field[], values: ParamValues, states: Record<string, ParamState> = {}, t: Translate = english): void {
  for (const field of fields) {
    if (states[field.name]?.visible === false || states[field.name]?.disabled) { continue; }
    const value = projectParamEffectiveValue(field, values[field.name]);
    const label = field.label || field.name;
    if (field.required && (typeof value === 'string' && !value.trim() || Array.isArray(value) && !value.length)) { throw new Error(t("Please enter {0}.", label)); }
    if (value === '' || Array.isArray(value) && !value.length) { continue; }
    if (field.type === 'number' && (typeof value !== 'string' || !Number.isFinite(Number(value)))) { throw new Error(t("{0} must be a valid number.", label)); }
    if (field.control === 'range' && field.range && (!String(value).trim() || Number(value) < field.range.min || Number(value) > field.range.max)) { throw new Error(t('{0} must be between {1} and {2}.', label, field.range.min, field.range.max)); }
    if (field.type === 'boolean' && value !== 'true' && value !== 'false') { throw new Error(t("{0} must be a valid boolean.", label)); }
    if (field.format === 'json' || field.type === 'file' || field.control === 'audio') {
      let parsed: unknown;
      try { parsed = JSON.parse(typeof value === 'string' ? value : JSON.stringify(value)); }
      catch { throw new Error(t("{0} must be valid JSON.", label)); }
      if (field.required && (field.type === 'file' || field.control === 'audio') && (parsed === null || Array.isArray(parsed) && !parsed.length)) { throw new Error(t("Please enter {0}.", label)); }
    }
    const choices = states[field.name]?.resolvedOptions ?? field.options;
    if (choices) {
      const allowed = new Set(choices.filter((option) => states[field.name]?.options?.[option.value]?.visible !== false && !states[field.name]?.options?.[option.value]?.disabled).map((option) => option.value));
      if ((Array.isArray(value) ? value : [value]).some((entry) => !allowed.has(entry))) { throw new Error(t("The options for {0} have changed. Please select again.", label)); }
    }
  }
}

export async function prepareRunInput<S extends ParamState>(fields: Field[], input: Record<string, unknown>,
  resolve?: (args: string[]) => Promise<Record<string,S> | undefined>, signal?: AbortSignal, translate?: Translate) {
  if (Object.keys(input).some(name => !fields.some(field => field.name === name))) throw new Error('Unknown Workflow parameter.');
  const params: ParamValues = Object.fromEntries(fields.map(field => {
    const value = Object.hasOwn(input, field.name) ? input[field.name] : undefined;
    if (value !== undefined && (field.fixedValue !== undefined || field.userSetting?.key === 'agent.permissionPolicy' || field.userSetting?.mode === 'fixed')) {
      throw new Error('The host manages this parameter.');
    }
    if (value != null && field.format !== 'json' && field.type !== 'file' && field.control !== 'audio') {
      const many = field.multiple || field.control === 'checkboxes';
      if (Array.isArray(value) ? !many || value.some(item => !['string','boolean','number'].includes(typeof item)) : typeof value === 'object') throw new Error('Invalid Workflow parameter.');
    }
    return [field.name, projectFormValue(field, value ?? field.defaultValue ?? (field.type === 'boolean' ? 'false' : ''))];
  }));
  let states: Record<string, S> = {};
  if (resolve) {
    signal?.throwIfAborted();
    states = await resolve(projectParamArgs(fields, params)) ?? {};
    for (const field of fields) {
      const patch = states[field.name];
      if (patch?.value === null) delete params[field.name];
      else if (patch?.value !== undefined) params[field.name] = patch.value;
      else if (patch?.disabled) delete params[field.name];
    }
  }
  signal?.throwIfAborted();
  validateProjectValues(fields, params, states, translate);
  return { params, states, args: projectParamArgs(fields, params, states) };
}
