import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

const kernel = fileURLToPath(new URL('../upstream/vscode/', import.meta.url));
const { outputFiles } = await build({
  stdin: { resolveDir: kernel, contents: `export { BrowserWindow } from './src/vs/workbench/browser/window.ts';` },
  tsconfig: `${kernel}src/tsconfig.json`, platform: 'browser', bundle: true, format: 'iife', globalName: 'studio',
  loader: { '.css': 'empty' }, write: false,
});

for (const studioLaunchpad of [true, false]) {
  test(studioLaunchpad ? 'Studio Web Launchpad lets the browser scroll its contents' : 'the Web workbench still blocks native navigation gestures', t => {
    const { window } = new JSDOM('<main><div></div></main>', { runScripts: 'outside-only' });
    const registrations = [];
    t.after(() => { for (const listener of registrations) listener.dispose(); window.close(); });
    window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    Object.assign(window.performance, { mark() {}, clearMarks() {}, getEntriesByType: () => [] });
    const { BrowserWindow } = window.eval(`${outputFiles[0].text}\nstudio;`);
    const mainContainer = window.document.querySelector('main');
    const shell = Object.assign(Object.create(BrowserWindow.prototype), {
      browserEnvironmentService: { options: { studioWeb: true, studioLaunchpad } },
      layoutService: { mainContainer },
      lifecycleService: { onWillShutdown: () => ({ dispose() {} }) },
      _register: listener => registrations.push(listener),
    });
    shell.registerListeners();
    const wheel = new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 });
    mainContainer.firstElementChild.dispatchEvent(wheel);
    assert.equal(wheel.defaultPrevented, !studioLaunchpad);
  });
}
