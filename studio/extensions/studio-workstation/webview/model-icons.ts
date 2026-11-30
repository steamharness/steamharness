import { modelIconClass } from '@steamharness/model-icons';

export function modelIcon(model: string, fallback: 'sparkle' | 'plug'): HTMLSpanElement {
  const result = document.createElement('span');
  result.className = modelIconClass(model) ?? `codicon codicon-${fallback}`;
  result.setAttribute('aria-hidden', 'true');
  return result;
}
