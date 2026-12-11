// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { bindStoreUpdate } from '../web/ui/toolbar';

it('puts the upgrade control after the title and only accepts update state from Studio', () => {
  document.body.innerHTML = '<header class="toolbar"><div class="project-title"><h1>Project</h1></div></header><iframe></iframe>';
  const host = document.querySelector('iframe')!.contentWindow!;
  const original = Object.getOwnPropertyDescriptor(window, 'parent')!;
  Object.defineProperty(window, 'parent', { configurable: true, value: host });
  const send = vi.spyOn(host, 'postMessage').mockImplementation(() => {});
  const update = (source: Window, version: string | null, busy = false) => window.dispatchEvent(new MessageEvent('message', {
    source, data: { type: 'workflow-host', storeUpdate: { version, busy } },
  }));
  try {
    bindStoreUpdate();
    const button = document.querySelector<HTMLElement>('.project-title > h1 + .project-store-upgrade')!;
    expect(button.hidden).toBe(true);
    update(window, '3.0.1');
    expect(button.hidden).toBe(true);
    update(host, '1.10.0');
    expect(button.hidden).toBe(false);
    expect(button.getAttribute('aria-label')).toContain('1.10.0');
    expect(button.getAttribute('role')).toBe('button');
    expect(button.tabIndex).toBe(0);
    expect(button.title).toContain('1.10.0');
    expect(button.querySelector('.codicon-arrow-up')).toBeTruthy();
    expect(button.textContent).toBe('');
    button.click();
    expect(send).toHaveBeenLastCalledWith({ type: 'workflow-store-update', version: 1, apply: true }, '*');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    const press = (key: string, repeat = false) => button.dispatchEvent(new KeyboardEvent('keydown', { key, repeat, cancelable: true }));
    send.mockClear();
    button.click();
    press('Enter');
    expect(send).not.toHaveBeenCalled();
    update(host, '1.10.0');
    expect(button.getAttribute('aria-disabled')).toBe('false');
    press('Enter', true);
    press('Escape');
    expect(send).not.toHaveBeenCalled();
    expect(press('Enter')).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    update(host, '1.10.0');
    expect(press(' ')).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    update(host, null);
    expect(button.hidden).toBe(true);
  } finally {
    send.mockRestore();
    Object.defineProperty(window, 'parent', original);
  }
});