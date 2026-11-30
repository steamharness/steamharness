import { modelIconClass } from './index';

export function createModelIcon(model: string, fallback: () => HTMLElement): HTMLElement {
  const className = modelIconClass(model);
  if (!className) return fallback();
  const icon = document.createElement('span');
  icon.className = className;
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}
