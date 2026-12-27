import { maskDiagnostic, sensitiveKey } from './diagnostic-mask';
import type { Field } from './workflow-types';

interface ArgumentRow { name: string; value: string; label?: string }

function displayValue(field: Field | undefined, value: string): string {
  if (!value.trim()) return JSON.stringify(value);
  if (field?.type === 'file' || field?.control === 'audio') {
    try {
      const parsed = JSON.parse(value);
      const files = Array.isArray(parsed) ? parsed : [parsed];
      if (files.length && files.every(file => typeof file?.name === 'string' && file.name)) {
        return files.map(file => file.name).join(', ');
      }
    } catch { /* A failed run can contain an invalid file reference. */ }
  }
  return value;
}

// The saved form can contain hidden fields or an unrelated draft in JSON mode.
// Use only the exact argv sent to the worker, including repeated and unknown flags.
export function describeRunArguments(input: readonly string[], fields: Field[]) {
  const args: string[] = [], rows: ArgumentRow[] = [];
  const flags = new Map<string, Field>();
  const positional = fields.filter(field => field.type === 'positional');
  for (const field of fields) {
    if (field.flag) flags.set(field.flag, field);
    if (field.shortFlag) flags.set(field.shortFlag, field);
  }
  const isFlag = (value: string) => flags.has(value) || /^--?[^\d\s-]/.test(value);
  let position = 0;
  for (let i = 0; i < input.length; i++) {
    const arg = input[i];
    const flag = isFlag(arg);
    const equals = flag ? arg.indexOf('=') : -1;
    const key = equals < 0 ? arg : arg.slice(0, equals);
    const field = flag ? flags.get(key) : positional[position++];
    const name = flag ? key : field?.name ?? `#${i + 1}`;
    const sensitive = sensitiveKey.test(name) || !!field && sensitiveKey.test(field.name);
    const mask = (value: string) => sensitive ? '[redacted]' : maskDiagnostic(value);
    let value: string;
    if (equals >= 0) {
      value = mask(arg.slice(equals + 1));
      args.push(`${key}=${value}`);
    } else if (flag) {
      args.push(key);
      const next = input[i + 1];
      if (next === undefined || (field?.type === 'boolean' ? !['true', 'false'].includes(next) : !field && !sensitive && isFlag(next))) {
        rows.push({ name, label: field?.label, value: '' });
        continue;
      }
      value = mask(input[++i]);
      args.push(value);
    } else {
      value = mask(arg);
      args.push(value);
    }
    rows.push({ name, label: field?.label, value: displayValue(field, value) });
  }
  const preview = rows.map(({ name, value }) => {
    const key = name.replace(/^--?/, '');
    return !value ? name : name.startsWith('#') ? value : `${key}=${value}`;
  }).join(' · ').replace(/\s+/g, ' ');
  return { args, rows, preview: preview.length > 120 ? preview.slice(0, 119) + '…' : preview };
}

export function formatArgumentValue(value: string): string {
  if (/^\s*[[{]/.test(value)) {
    try { return JSON.stringify(JSON.parse(value), null, 2); } catch { /* Keep malformed input visible for troubleshooting. */ }
  }
  return value;
}
