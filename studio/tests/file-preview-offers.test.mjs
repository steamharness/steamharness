import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build } from 'esbuild';
import { JSDOM, VirtualConsole } from 'jsdom';

const require = createRequire(import.meta.url);
const { outputFiles } = await build({ entryPoints: ['extensions/studio-workstation/src/file-preview-offers.ts'],
  write: false, bundle: true, format: 'cjs', platform: 'node', external: ['vscode'] });
const item = { entryId: 'entry', releaseId: 'release', extensionId: 'steamharness.cad-preview', capability: 'preview.cad', title: 'CAD', formats: ['.dxf'] };
const installed = { packageJSON: { contributes: { customEditors: [{ viewType: 'steamharness.cadPreview', selector: [{ filenamePattern: '*.dxf' }] }] } } };

function fixture() {
  const commands = new Map(), listeners = new Set(), opened = [], notices = [];
  const uri = { path: '/example.DxF', toString: () => 'file:///example.DxF' };
  const editor = { document: { uri, isDirty: false } };
  const state = { items: [item], source: 'store', reads: 0, installs: 0, opened, notices, editor, install: async () => false };
  const vscode = {
    EventEmitter: class { fire() {} }, Range: class {}, CodeLens: class { constructor(range, command) { Object.assign(this, { range, command }); } },
    commands: { registerCommand: (id, handler) => commands.set(id, handler), executeCommand: async (...args) => opened.push(args) },
    extensions: { getExtension: id => id === item.extensionId ? state.installed : undefined,
      onDidChange: fn => { listeners.add(fn); return { dispose: () => listeners.delete(fn) }; } },
    languages: { registerCodeLensProvider: (_, provider) => { state.provider = provider; } },
    window: { activeTextEditor: editor, showInformationMessage: text => notices.push(text), showWarningMessage: text => notices.push(text),
      showErrorMessage: text => notices.push(text) },
  };
  const module = { exports: {} };
  new Function('module', 'exports', 'require', outputFiles[0].text)(module, module.exports, name => name === 'vscode' ? vscode : require(name));
  module.exports.registerFilePreviewOffers({ subscriptions: [] }, () => state.source,
    async () => { state.reads++; return { items: state.items }; }, async (target, report) => { state.installs++; return state.install(target, report); });
  return Object.assign(state, { query: commands.get('studio.internalPreviewForFile'), run: commands.get('studio.internalInstallFilePreview'),
    change: () => { for (const fn of [...listeners]) fn(); }, window: vscode.window, listeners });
}

test('only matched, available previews are offered and lookups share one request per source', async () => {
  const f = fixture();
  for (const ext of ['.txt', '.pdf', '.m', '.exe', 'file.tex', '']) assert.equal(await f.query(ext), undefined);
  assert.equal(f.reads, 0);
  const formats = ['.tex', '.latex', '.mat', '.slx', '.glb', '.stl', '.dxf', '.vsdx'];
  f.items = [{ ...item, formats }];
  const hints = await Promise.all(formats.map(format => f.query(format)));
  assert.deepEqual(hints.map(hint => hint.format), formats); assert.equal(f.reads, 1);
  f.source = 'other'; f.items = [{ ...item, blocked: 'untrusted' }];
  assert.equal(await f.query('.dxf'), undefined); assert.equal(f.reads, 2);
  f.items = [item]; f.installed = installed; f.change();
  assert.equal(await f.query('.dxf'), undefined);
  assert.equal(f.installs, 0);
});

test('a stale release cannot be installed, cancellation is retryable and duplicate clicks are ignored', async () => {
  const f = fixture(), hint = await f.query('.dxf');
  f.items = [{ ...item, releaseId: 'newer' }];
  assert.equal(await f.run(hint), undefined); assert.equal(f.installs, 0);
  f.items = [item];
  assert.deepEqual(await Promise.all([f.run(hint), f.run(hint)]), [undefined, undefined]);
  assert.equal(f.installs, 1);
  f.install = async target => {
    assert.equal(target.format, '.dxf');
    setImmediate(() => { f.installed = installed; f.change(); }); return true;
  };
  assert.equal(await f.run(hint), 'steamharness.cadPreview');
  assert.equal(f.installs, 2); assert.equal(f.listeners.size, 1);
  assert.deepEqual(f.opened, []);
});

test('a source hint reopens only the original clean editor, never dirty or switched documents', async () => {
  for (const mode of ['clean', 'dirty', 'switched']) {
    const f = fixture();
    const [lens] = await f.provider.provideCodeLenses(f.editor.document, {});
    f.install = async () => {
      f.installed = installed;
      if (mode === 'dirty') f.editor.document.isDirty = true;
      if (mode === 'switched') f.window.activeTextEditor = undefined;
      return true;
    };
    await f.run(...lens.command.arguments);
    assert.deepEqual(f.opened, mode === 'clean' ? [['reopenActiveEditorWith', 'steamharness.cadPreview']] : []);
    assert.equal(f.notices.length, mode === 'dirty' ? 1 : 0);
  }
});

test('a text preview lens shows live download progress and restores its command after cancellation', async () => {
  const f = fixture();
  const lens = async () => (await f.provider.provideCodeLenses(f.editor.document, {}))[0].command;
  const initial = await lens();
  const messages = [];
  f.install = async (_, report) => {
    for (const text of ['Downloading preview 23%', 'Verifying preview...']) {
      report(text);
      messages.push(await lens());
    }
    return false;
  };
  await f.run(...initial.arguments);
  assert.deepEqual(messages, [{ command: '', title: 'Downloading preview 23%' }, { command: '', title: 'Verifying preview...' }]);
  assert.equal((await lens()).command, initial.command);
  assert.equal(f.reads, 2);
});

test('an installed preview awaiting a window reload is not offered for download again', async () => {
  const f = fixture();
  f.items = [{ ...item, installed: '1.1.0', version: '1.1.0', loadedVersion: '1.0.0' }];
  assert.equal(await f.query('.dxf'), undefined);
  assert.deepEqual(await f.provider.provideCodeLenses(f.editor.document, {}), []);
  assert.equal(f.installs, 0);
});

test('the binary editor updates only the clicked preview, releases the listener and preserves a switched file', async t => {
  const { window } = new JSDOM('', { runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
  Object.assign(window, { TextDecoder, TextEncoder, matchMedia: () => ({ matches: false, addEventListener() {} }) });
  const { outputFiles } = await build({ stdin: { resolveDir: process.cwd(), contents: `
    export { BinaryFileEditor } from './upstream/vscode/src/vs/workbench/contrib/files/browser/editors/binaryFileEditor';
    export { DisposableStore } from './upstream/vscode/src/vs/base/common/lifecycle';` },
    write: false, bundle: true, format: 'iife', globalName: 'preview', platform: 'browser', loader: { '.css': 'empty' } });
  const { BinaryFileEditor, DisposableStore } = window.eval(outputFiles[0].text + '\npreview;');
  const disposables = new DisposableStore();
  t.after(() => { disposables.dispose(); window.close(); });
  const hint = await fixture().query('.dxf');
  const input = { getAriaLabel: () => 'Drawing' }, pending = Promise.withResolvers(), listeners = new Set();
  const editor = {
    container: window.document.body, scrollbar: { scanDomNode() {} }, input,
    group: { activeEditor: input, isPinned: () => true, isSticky: () => false },
    editorService: { activeEditor: input, replaceEditors: () => assert.fail('switched editor') },
    commandService: {
      onDidExecuteCommand(fn) { listeners.add(fn); return { dispose: () => listeners.delete(fn) }; },
      executeCommand(name) { return name === 'studio.internalPreviewForFile' ? hint : pending.promise; },
    },
  };
  const pane = BinaryFileEditor.prototype;
  const contents = await pane.previewOffer.call(editor, input, '.dxf', [{ run() {} }]);
  pane.renderContents.call(editor, input, contents, disposables);
  const button = editor.container.querySelector('.monaco-button');
  button.click();
  assert.equal(button.getAttribute('aria-busy'), 'true');
  const update = (releaseId, message) => listeners.forEach(fn => fn({ commandId: 'studio.internalProjectTransfer', args: [{ source: 'preview', releaseId, message }] }));
  update('other', 'wrong release');
  assert.equal(button.textContent, hint.runningLabel);
  update(hint.releaseId, 'Downloading preview 12%');
  assert.equal(button.textContent, 'Downloading preview 12%');
  editor.input = {};
  update(hint.releaseId, 'Verifying preview...');
  assert.equal(button.textContent, 'Downloading preview 12%');
  pending.resolve('steamharness.cadPreview');
  await t.waitFor(() => assert.equal(listeners.size, 0));
  assert.equal(button.textContent, hint.label);
  assert.equal(button.hasAttribute('aria-busy'), false);
});
