import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build } from 'esbuild';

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
    async () => { state.reads++; return { items: state.items }; }, async target => { state.installs++; return state.install(target); });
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
