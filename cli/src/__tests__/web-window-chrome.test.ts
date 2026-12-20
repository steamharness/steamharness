import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectWindowChrome } from '../web/ui/window-chrome';

afterEach(() => vi.unstubAllGlobals());

it.each(['workflow-ui', 'workflow-workspace', 'kanban-workspace', 'resource-preview'])('bundles offline math styles and fonts in %s', async app => {
  const css = await readFile(new URL(`../../dist/web/${app}.css`, import.meta.url), 'utf8');
  expect(css).toContain('font-family:KaTeX_Main');
  expect(css).toContain('url(data:font/woff2;base64,');
  expect(css).not.toContain('url(fonts/KaTeX_');
  expect(css).toMatch(/\.katex-display[^{]*\{[^}]*overflow-x:\s*auto/);
});

it.each(['workflow-ui', 'workflow-workspace', 'kanban-workspace'])('bundles neutral menus and selection states in %s', async app => {
  const css = await readFile(new URL(`../../dist/web/${app}.css`, import.meta.url), 'utf8');
  expect(css).toMatch(/\.session-menu,[^{]*\.quick-panel[^{]*\{[^}]*box-shadow:\s*var\(--panel-shadow\)/);
  expect(css).toMatch(/\.quick-option-row\[aria-selected=true\][^{]*\{[^}]*background:\s*var\(--selection\)/);
  expect(css).toMatch(/\.session-action\[data-action=delete\]\s*\{[^}]*color:\s*var\(--vscode-errorForeground\)/);
  expect(css).toMatch(/\.kanban-modes\)[^{]*\[aria-pressed=true\][^{]*\{[^}]*background:\s*var\(--segment-surface\)/);
});

it('ships the native header and composer component styles alongside the model icons', async () => {
  const css = await readFile(new URL('../../dist/web/workflow-ui.css', import.meta.url), 'utf8');
  expect(css).toMatch(/\.model-brand-deepseek\s*\{\s*mask-image:\s*url\(["']?data:image\/svg\+xml/);
  expect(css).toContain('#app[data-studio-window-chrome] > .toolbar');
  expect(css).toMatch(/\.mention-highlights\s*\{[^}]*position:\s*absolute/);
});

function fixture() {
  let menuOpen = false, changed = () => {};
  const style = new Map<string, string>();
  const menu = { prepend: vi.fn((slot: { parentElement: object }) => { slot.parentElement = menu; }) };
  const title = { prepend: vi.fn((slot: { parentElement: object }) => { slot.parentElement = title; }) };
  const slot = { className: '', parentElement: undefined as object | undefined, setAttribute: vi.fn(), remove: vi.fn(() => { slot.parentElement = undefined; }) };
  const app = { classList: { contains: () => menuOpen }, toggleAttribute: vi.fn(), removeAttribute: vi.fn(),
    querySelector: (selector: string) => selector === '#project-menu' ? menu : title };
  const root = { toggleAttribute: vi.fn(), removeAttribute: vi.fn(), style: {
    setProperty: (key: string, value: string) => style.set(key, value), removeProperty: (key: string) => style.delete(key),
  } };
  const media = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  const disconnect = vi.fn();
  vi.stubGlobal('document', { documentElement: root, createElement: () => slot, querySelector: () => app });
  vi.stubGlobal('matchMedia', () => media);
  vi.stubGlobal('MutationObserver', class { constructor(callback: () => void) { changed = callback; } observe() {} disconnect = disconnect; });
  const chrome = new ProjectWindowChrome();
  return { chrome, slot, app, root, title, menu, media, style, disconnect, changed: () => changed(), menuOpen: () => { menuOpen = true; changed(); } };
}

it('moves the native controls reservation between the project title and expanded menu without remounting content', () => {
  const f = fixture();
  f.chrome.update({ active: true, height: 52, left: 228, right: 0 });
  expect(f.slot.parentElement).toBe(f.title);
  f.menuOpen();
  expect(f.slot.parentElement).toBe(f.menu);
  f.media.matches = true; f.changed();
  expect(f.slot.parentElement).toBe(f.title);
  expect(f.style.get('--studio-window-chrome-left')).toBe('228px');
});

it('reserves the project rail only for capable hosts and releases it on leaving Steam', () => {
  const f = fixture();
  const geometry = { active: true, height: 52, left: 225, right: 0 };
  f.menuOpen();
  f.chrome.update({ ...geometry, railHeight: 152 });
  expect(f.slot.parentElement).toBe(f.menu);
  expect(f.style.get('--studio-window-rail-height')).toBe('152px');
  f.media.matches = true; f.changed();
  expect(f.slot.parentElement).toBe(f.title);
  for (const railHeight of [undefined, -1, 52, Infinity, 193]) {
    f.chrome.update({ ...geometry, railHeight });
    expect(f.style.has('--studio-window-rail-height')).toBe(false);
  }
  f.chrome.update({ ...geometry, active: false, railHeight: 152 });
  expect(f.style.has('--studio-window-rail-height')).toBe(false);
});

it('reserves the hidden tool bar actions and removes the reservation when returning to IDE', () => {
  const f = fixture();
  f.chrome.update({ active: true, height: 52, left: 150, right: 104 });
  expect(f.style.get('--studio-window-chrome-right')).toBe('104px');
  f.chrome.update({ active: false, height: 52, left: 0, right: 0 });
  f.menuOpen();
  expect(f.slot.parentElement).toBeUndefined();
  expect(f.app.toggleAttribute).toHaveBeenLastCalledWith('data-studio-window-chrome', false);
  expect(f.root.toggleAttribute).toHaveBeenLastCalledWith('data-studio-window-chrome', false);
  f.chrome.dispose();
  expect(f.disconnect).toHaveBeenCalledOnce();
});

it('shares validated safe-area measurements with body-level dialogs and clears them on disposal', () => {
  const f = fixture();
  f.chrome.update({ active: true, height: 52, left: 228, right: 104 });
  expect(f.root.toggleAttribute).toHaveBeenLastCalledWith('data-studio-window-chrome', true);
  expect(Object.fromEntries(f.style)).toEqual({ '--studio-window-chrome-height': '52px', '--studio-window-chrome-left': '228px', '--studio-window-chrome-right': '104px' });
  f.chrome.update({ active: true, height: 64, left: 190, right: 0 });
  expect(f.style.get('--studio-window-chrome-height')).toBe('64px');
  f.chrome.dispose();
  expect(f.root.removeAttribute).toHaveBeenCalledWith('data-studio-window-chrome');
  expect(f.app.removeAttribute).toHaveBeenCalledWith('data-studio-window-chrome');
  expect(f.style.size).toBe(0);
});

it.each([NaN, Infinity, -1, 1001])('ignores invalid native geometry (%s)', left => {
  const f = fixture();
  f.chrome.update({ active: true, height: 52, left, right: 0 });
  expect(f.app.toggleAttribute).not.toHaveBeenCalled();
  expect(f.root.toggleAttribute).not.toHaveBeenCalled();
  expect(f.style.size).toBe(0);
});
