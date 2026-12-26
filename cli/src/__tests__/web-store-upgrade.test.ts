// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { initI18n } from '@steamharness/i18n';
import { bindStoreUpdate } from '../web/ui/toolbar';

it.each(['en', 'zh-CN'] as const)('shows a versioned update action and only accepts update state from Studio (%s)', language => {
  initI18n({ preference: language });
  const zh = language === 'zh-CN';
  document.body.innerHTML = '<header class="toolbar"><div class="project-title"><h1>Project</h1></div></header><iframe></iframe>';
  const host = document.querySelector('iframe')!.contentWindow!;
  const original = Object.getOwnPropertyDescriptor(window, 'parent')!;
  Object.defineProperty(window, 'parent', { configurable: true, value: host });
  const send = vi.spyOn(host, 'postMessage').mockImplementation(() => {});
  const update = (source: Window, version: string | null, phase?: string) => window.dispatchEvent(new MessageEvent('message', {
    source, data: { type: 'workflow-host', storeUpdate: { version, phase } },
  }));
  try {
    bindStoreUpdate();
    const button = document.querySelector<HTMLElement>('.project-title > h1 + .project-store-upgrade')!;
    const status = document.querySelector('.project-store-upgrade-status')!;
    expect(button.hidden).toBe(true);
    update(window, '3.0.1');
    expect(button.hidden).toBe(true);
    update(host, '1.10.0');
    expect(button.hidden).toBe(false);
    expect(button.getAttribute('aria-label')).toContain('1.10.0');
    expect(button.getAttribute('role')).toBe('button');
    expect(button.tabIndex).toBe(0);
    expect(button.title).toContain('1.10.0');
    expect(button.querySelector('.codicon-cloud-download')).toBeTruthy();
    expect(button.textContent).toBe(zh ? '更新 v1.10.0' : 'Update v1.10.0');
    button.click();
    expect(send).toHaveBeenLastCalledWith({ type: 'workflow-store-update', version: 1, progress: true, apply: true, install: false }, '*');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(status.textContent).toBe(zh ? '正在下载更新…' : 'Downloading update…');
    expect(button.textContent).toBe(status.textContent);
    expect(button.querySelector('.codicon-loading')).toBeTruthy();
    const press = (key: string, repeat = false) => button.dispatchEvent(new KeyboardEvent('keydown', { key, repeat, cancelable: true }));
    send.mockClear();
    button.click();
    press('Enter');
    expect(send).not.toHaveBeenCalled();
    update(host, '1.10.0', 'ready');
    expect(status.textContent).toBe(zh ? '下载完成' : 'Download complete');
    expect(button.getAttribute('aria-label')).toBe(zh ? '安装 1.10.0' : 'Install 1.10.0');
    expect(button.textContent).toBe(zh ? '安装更新' : 'Install update');
    expect(button.querySelector('.codicon-package')).toBeTruthy();
    expect(button.getAttribute('aria-disabled')).toBe('false');
    press('Enter', true);
    press('Escape');
    expect(send).not.toHaveBeenCalled();
    expect(press('Enter')).toBe(false);
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'workflow-store-update', version: 1, progress: true, apply: false, install: true }, '*');
    expect(status.textContent).toBe(zh ? '等待安装确认…' : 'Waiting for installation confirmation…');
    update(host, '1.10.0', 'installing');
    expect(status.textContent).toBe(zh ? '正在安装更新…' : 'Installing update…');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    update(host, '1.10.0');
    expect(press(' ')).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    update(host, null);
    expect(button.hidden).toBe(true);
    expect(status.textContent).toBe('');
  } finally {
    initI18n({ preference: 'en' });
    send.mockRestore();
    Object.defineProperty(window, 'parent', original);
  }
});
