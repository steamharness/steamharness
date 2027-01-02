import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import path from 'node:path';
import { register } from 'tsx/esm/api';
import * as XLSX from 'xlsx';
register();
const require = createRequire(import.meta.url);
const { documentPreviewKind, documentPreviewView, htmlPreviewKind, samePreviewBytes } = await import('../extensions/studio-workstation/src/document-preview-types.ts');
const { parseSpreadsheet } = await import('../extensions/studio-workstation/webview/document-preview/spreadsheet-model.ts');
const compiled = await build({ entryPoints: ['extensions/studio-workstation/src/document-preview.ts'], bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false });
const latexHost = await build({ entryPoints: ['extensions/professional-preview/latex/extension.ts'], bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false });
const messaging = await build({ entryPoints: ['upstream/vscode/src/vs/workbench/api/common/extHostWebviewMessaging.ts'],
  bundle: true, platform: 'node', format: 'cjs', write: false });
const transport = { exports: {} };
runInNewContext(messaging.outputFiles[0].text, { module: transport, exports: transport.exports, require,
  process, Buffer, ArrayBuffer, Uint8Array, TextEncoder, TextDecoder, console });
const { serializeWebviewMessage, deserializeWebviewMessage } = transport.exports;

class Emitter {
  listeners = new Set();
  event = fn => { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; };
  fire(value) { for (const listener of [...this.listeners]) { listener(value); } }
  dispose() { this.listeners.clear(); }
}
class Uri {
  constructor(path, scheme = 'file') { this.path = path; this.scheme = scheme; }
  toString() { return `${this.scheme}://${this.path}`; }
  static joinPath(root, ...parts) { return new Uri(path.posix.join(root.path, ...parts), root.scheme); }
}
class FileSystemError extends Error { constructor(code) { super(code); this.code = code; } }
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, language = 'en', mode = 'document', fetch) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const latex = mode === true || mode === 'latex';
  const html = mode === 'html';
  const watchers = [], providers = new Map(), commands = new Map(), executed = [], copied = [], panels = [];
  let bytes = Buffer.from([1, 2, 3]), size, reads = 0, failure, pending;
  const vscode = { Uri, EventEmitter: Emitter, RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
    CancellationError: class extends Error {}, FileSystemError, FileType: { Directory: 2 },
    env: { language, clipboard: { writeText: async text => copied.push(text) } },
    workspace: {
      fs: { stat: async () => { if (failure) { throw failure; } return { type: 1, size: size ?? bytes.length }; }, readFile: async () => { ++reads; return pending ? pending() : bytes; } },
      createFileSystemWatcher: pattern => {
        const create = new Emitter(), change = new Emitter(), deleted = new Emitter();
        const watcher = { pattern, create, change, deleted, onDidCreate: create.event, onDidChange: change.event, onDidDelete: deleted.event,
          disposed: false, dispose() { this.disposed = true; create.dispose(); change.dispose(); deleted.dispose(); } };
        watchers.push(watcher); return watcher;
      },
    }, window: { registerCustomEditorProvider: (id, provider) => { providers.set(id, provider); return { dispose() {} }; } },
    commands: { registerCommand: (id, fn) => { commands.set(id, fn); return { dispose() {} }; }, executeCommand: async (...args) => { executed.push(args); } } };
  const module = { exports: {} };
  runInNewContext((latex ? latexHost : compiled).outputFiles[0].text, { module, exports: module.exports, require: name => name === 'vscode' ? vscode : require(name),
    crypto: globalThis.crypto, setTimeout, clearTimeout, AbortController, AbortSignal, TextDecoder, fetch });
  const context = { extensionUri: new Uri('/extension'), globalStorageUri: new Uri('/cache'), subscriptions: [] };
  if (latex) module.exports.activate(context);
  else module.exports.activateDocumentPreviews(context);
  assert.deepEqual([...providers.keys()], latex ? ['steamharness.latexPreview'] : ['studio.documentPreview', 'studio.htmlPreview']);
  const id = latex ? 'steamharness.latexPreview' : html ? 'studio.htmlPreview' : 'studio.documentPreview';
  const provider = providers.get(id);
  t.after(() => { for (const p of providers.values()) p.dispose(); });
  const open = async (name = html ? '/workspace/pelican-bike.html' : '/workspace/book.xlsx', scheme = 'file') => {
    const document = await provider.openCustomDocument(new Uri(name, scheme), {}, { isCancellationRequested: false });
    const panel = attach(document); await panel.send({ type: 'ready' }); return { document, panel };
  };
  const attach = document => {
    const messages = [], changed = new Emitter(), closed = new Emitter(); let receive;
    const panel = { visible: true, active: true, viewColumn: 2, messages, changed, closed,
      webview: { cspSource: 'vscode-resource:', asWebviewUri: uri => uri, postMessage: async message => {
        const serialized = serializeWebviewMessage(message, { serializeBuffersForPostMessage: true });
        messages.push(deserializeWebviewMessage(serialized.message, serialized.buffers).message); return true;
      },
        onDidReceiveMessage: fn => { receive = fn; return { dispose() { receive = undefined; } }; } },
      onDidChangeViewState: changed.event, onDidDispose: closed.event, send: message => receive?.(message) };
    provider.resolveCustomEditor(document, panel, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) });
    panels.push(panel); return panel;
  };
  const debounce = async () => {
    t.mock.timers.tick(150); await tick();
    t.mock.timers.tick(150); await tick();
  };
  return { open, attach, watchers, copied, executed, panels, commands, provider, debounce, workspace: vscode.workspace,
    update: next => { bytes = next; }, size: value => { size = value; }, failure: value => { failure = value; }, pending: fn => { pending = fn; },
    reads: () => reads, latest: panel => panel.messages.at(-1) };
}

test('built-in previews include HTML via its dedicated editor, exclude LaTeX, and only resolve LaTeX when installed', () => {
  assert.equal(documentPreviewKind('/files/IMG_0895.HEIC'), 'image');
  for (const extension of ['pdf', 'docx', 'pptx', 'xlsx', 'svg', 'heif']) { assert.ok(documentPreviewKind(`file.${extension}`)); }
  for (const extension of ['html', 'htm', 'tex', 'latex', 'exe', 'constructor', '__proto__']) { assert.equal(documentPreviewKind(`file.${extension}`), undefined); }
  for (const file of ['pelican-bike.html', 'PAGE.HTM']) {
    assert.equal(htmlPreviewKind(file), 'html');
    assert.equal(documentPreviewView(file, { getExtension: () => undefined }), 'studio.htmlPreview');
  }
  for (const file of ['file.tex', 'file.LATEX']) {
    assert.equal(documentPreviewView(file, { getExtension: () => undefined }), undefined);
    assert.equal(documentPreviewView(file, { getExtension: id => id === 'steamharness.latex-preview' }), 'steamharness.latexPreview');
  }
  assert.equal(samePreviewBytes(new Uint8Array([1]), new Uint8Array([1])), true);
  assert.equal(samePreviewBytes(new Uint8Array([1]), new Uint8Array([2])), false);
});

test('the HTML preview provider renders local HTML safely, supports opening source, and enforces the 10 MB limit', async t => {
  const f = fixture(t, 'en', 'html');
  f.update(Buffer.from('<!doctype html><html><body><svg></svg><script>1+1</script></body></html>', 'utf8'));
  const { document, panel } = await f.open('/workspace/pelican-bike.html');
  assert.deepEqual(Array.from(panel.webview.options.localResourceRoots, uri => uri.path), [
    '/extension/dist/document-preview', '/extension/dist/codicons',
  ]);
  assert.match(panel.webview.html, /script-src vscode-resource: 'unsafe-inline'/);
  assert.doesNotMatch(panel.webview.html, /script-src 'nonce-/);
  assert.equal(f.latest(panel).type, 'document');
  assert.equal(f.latest(panel).kind, 'html');
  await panel.send({ type: 'open-source' });
  assert.deepEqual(f.executed, [['vscode.openWith', document.uri, 'default', 2]]);
  await f.commands.get('studio.refreshDocumentPreview')();
  assert.equal(f.latest(panel).generation, 3);
  f.size(11 * 1024 * 1024);
  await panel.send({ type: 'refresh' });
  assert.match(f.latest(panel).error, /10 MB/);
  await assert.rejects(f.open('/workspace/report.pdf'));
});

test('the standalone LaTeX provider accepts both file extensions and refreshes its own panels', async t => {
  const f = fixture(t, 'en', true);
  for (const file of ['file.tex', 'file.LATEX']) {
    const { panel } = await f.open(file);
    assert.equal(f.latest(panel).kind, 'latex');
    await f.commands.get('steamharness.latexPreview.refresh')();
    assert.equal(f.latest(panel).generation, 3);
  }
  await assert.rejects(f.open('file.pdf'));
});

test('only the LaTeX host serves indexed packages, verifies cached bytes and respects trust and offline settings', async t => {
  const archive = Buffer.from('example archive'), sha512 = createHash('sha512').update(archive).digest('hex');
  const requests = [], cache = new Map();
  const f = fixture(t, 'en', 'latex', async (url, options) => {
    requests.push(url);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    return new Response(archive);
  });
  let enabled = true;
  f.workspace.isTrusted = true;
  f.workspace.getConfiguration = () => ({ get: () => enabled });
  const { panel } = await f.open('/private/example.tex');
  const fs = f.workspace.fs, read = fs.readFile, stat = fs.stat;
  const entry = { id: 'example', size: archive.length, sha512 };
  fs.readFile = async uri => uri.path === '/extension/dist/document-preview/tex/texlive/index.json'
    ? Buffer.from(JSON.stringify([entry, { ...entry, id: 'local', bundled: true }])) : cache.get(uri.path) ?? read(uri);
  fs.stat = async uri => cache.has(uri.path) ? { size: cache.get(uri.path).length } : stat(uri);
  fs.createDirectory = async uri => assert.equal(uri.path, '/cache/texlive');
  fs.writeFile = async (uri, data) => { cache.set(uri.path, Buffer.from(data)); };
  let request = 0;
  const load = async id => {
    await panel.send({ type: 'resource', request: ++request, generation: f.latest(panel).generation, id });
    assert.equal(f.latest(panel).request, request);
    return f.latest(panel);
  };
  for (const id of ['../private.tex', 'unknown', 'https://example.org/file', 'local', 'constructor']) assert.ok((await load(id)).error);
  assert.deepEqual(requests, []);
  assert.deepEqual(Buffer.from((await load('example')).bytes), archive);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].endsWith('/archive/example.tar.xz'));
  assert.equal(cache.size, 1);
  await panel.send({ type: 'refresh' });
  enabled = false;
  const cached = await load('example');
  assert.equal(cached.bytes.constructor.name, 'Uint8Array', 'the webview codec must preserve cached Node buffers as bytes');
  assert.deepEqual(Buffer.from(cached.bytes), archive);
  cache.get('/cache/texlive/' + sha512 + '.tar.xz')[0] ^= 1;
  await panel.send({ type: 'refresh' });
  assert.match((await load('example')).error, /Enable package downloads/);
  await panel.send({ type: 'refresh' });
  enabled = true; f.workspace.isTrusted = false;
  assert.match((await load('example')).error, /Restricted Mode/);
  assert.equal(requests.length, 1);
  await panel.send({ type: 'refresh' });
  f.workspace.isTrusted = true;
  assert.deepEqual(Buffer.from((await load('example')).bytes), archive);
  assert.equal(requests.length, 2);
  const count = panel.messages.length;
  await panel.send({ type: 'resource', generation: 2, request: 100, id: 'example' });
  assert.equal(panel.messages.length, count, 'ignore requests from previous documents');
});

test('refresh, cancellation and closing the preview abort outstanding package downloads', async t => {
  const signals = [];
  const f = fixture(t, 'zh-cn', 'latex', async (_url, { signal }) => {
    signals.push(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  f.workspace.isTrusted = true;
  f.workspace.getConfiguration = () => ({ get: () => true });
  const { panel } = await f.open('/file.tex');
  const read = f.workspace.fs.readFile;
  f.workspace.fs.readFile = async uri => uri.path.endsWith('/texlive/index.json')
    ? Buffer.from(JSON.stringify([{ id: 'sample', size: 10, sha512: '0'.repeat(128) }])) : read(uri);
  for (const action of ['refresh', 'cancel-resources', 'close']) {
    const generation = f.latest(panel).generation;
    const loading = panel.send({ type: 'resource', id: 'sample', generation, request: 1 });
    await tick();
    assert.equal(signals.at(-1)?.aborted, false);
    if (action === 'close') panel.closed.fire();
    else await panel.send({ type: action, generation });
    await loading;
    assert.equal(signals.at(-1).aborted, true);
    if (action === 'cancel-resources') await panel.send({ type: 'refresh' });
    assert.equal(f.latest(panel).type, 'document');
  }
  assert.equal(signals.length, 3, 'aborting a download must not try the second mirror');
});

test('the host reads only its document URI through workspace.fs and watches atomic saves in the parent', async t => {
  const f = fixture(t), { document, panel } = await f.open('/work with spaces/a[1].PDF', 'vscode-remote');
  assert.deepEqual(Array.from(panel.webview.options.localResourceRoots, uri => uri.path), [
    '/extension/dist/document-preview', '/extension/dist/codicons',
  ]);
  assert.equal(f.latest(panel).type, 'document'); assert.equal(f.latest(panel).kind, 'pdf');
  assert.equal(f.latest(panel).bytes.constructor.name, 'Uint8Array', 'Binary data must survive the real VS Code message codec');
  assert.deepEqual(Array.from(f.latest(panel).bytes), [1, 2, 3]);
  assert.equal(f.watchers[0].pattern.base.path, '/work with spaces'); assert.equal(f.watchers[0].pattern.pattern, '*');
  f.update(new Uint8Array([9])); f.watchers[0].change.fire(new Uri('/work with spaces/other.PDF', 'vscode-remote'));
  await f.debounce(); assert.equal(f.reads(), 1);
  f.watchers[0].deleted.fire(document.uri); f.watchers[0].create.fire(document.uri); f.watchers[0].change.fire(document.uri);
  await f.debounce(); assert.equal(f.reads(), 2); assert.equal(f.latest(panel).bytes[0], 9);
  await panel.send({ type: 'read', path: '/secret' }); await panel.send({ type: 'write', bytes: [1] }); assert.equal(f.reads(), 2);
});

test('late reads cannot overwrite a newer revision or a closed panel', async t => {
  const f = fixture(t), { document, panel } = await f.open(); let complete;
  f.pending(() => new Promise(resolve => { complete = resolve; }));
  const reading = panel.send({ type: 'refresh' }); await tick();
  f.watchers[0].change.fire(document.uri); complete(new Uint8Array([8])); await reading;
  assert.equal(f.latest(panel).type, 'loading');
  f.pending(undefined); f.update(new Uint8Array([7])); await f.debounce(); assert.equal(f.latest(panel).bytes[0], 7);
  f.pending(() => new Promise(resolve => { complete = resolve; })); const closing = panel.send({ type: 'refresh' }); await tick();
  const count = panel.messages.length; panel.closed.fire(); complete(new Uint8Array([6])); await closing;
  assert.equal(panel.messages.length, count); document.dispose(); assert.equal(f.watchers[0].disposed, true);
});

test('hidden panels refresh on reveal and split editors follow the same source', async t => {
  const f = fixture(t), { document, panel } = await f.open(); const split = f.attach(document); await split.send({ type: 'ready' });
  panel.visible = false; f.update(new Uint8Array([4])); f.watchers[0].change.fire(document.uri); await f.debounce();
  assert.equal(f.latest(panel).bytes[0], 1); assert.equal(f.latest(split).bytes[0], 4);
  panel.visible = true; panel.changed.fire(); await f.debounce(); assert.equal(f.latest(panel).bytes[0], 4);
});

for (const language of ['en', 'zh-cn']) {
  test(`${language}: file errors, deletion and recreation retain a usable preview session`, async t => {
    const f = fixture(t, language, true), { document, panel } = await f.open('empty.tex');
    f.update(new Uint8Array()); await panel.send({ type: 'refresh' }); assert.equal(f.latest(panel).type, 'error');
    assert.equal(f.latest(panel).error, language === 'en' ? 'The file is empty.' : '文件为空。');
    f.failure(new FileSystemError('FileNotFound')); f.watchers[0].deleted.fire(document.uri); await f.debounce();
    assert.equal(f.latest(panel).error, language === 'en' ? 'File does not exist.' : '文件不存在。');
    f.failure(undefined); f.update(new Uint8Array([5])); f.watchers[0].create.fire(document.uri); await f.debounce();
    assert.equal(f.latest(panel).type, 'document'); assert.equal(f.latest(panel).bytes[0], 5);
  });
}

test('size limits apply before and after reads and the clipboard bridge accepts only bounded text', async t => {
  const f = fixture(t, 'en', true), { panel } = await f.open('/file.tex');
  f.size(201 * 1024); await panel.send({ type: 'refresh' }); assert.match(f.latest(panel).error, /200 KB/); assert.equal(f.reads(), 1);
  f.size(1); f.update(new Uint8Array(201 * 1024)); await panel.send({ type: 'refresh' }); assert.equal(f.latest(panel).type, 'error');
  await panel.send({ type: 'copy', text: 'slide text' }); await panel.send({ type: 'copy', text: 'x'.repeat(1024 * 1024 + 1) });
  assert.deepEqual(f.copied, ['slide text']);
});

test('SheetJS preview retains formatted cells, cached formulas, merges and visible sheet order without evaluating formulas', () => {
  const workbook = XLSX.utils.book_new(), sheet = XLSX.utils.aoa_to_sheet([['<script>unsafe</script>', 123], ['=literal', 0.25]]);
  sheet.B2.z = '0%'; sheet.C1 = { t: 'n', f: 'SUM(B1:B2)' }; sheet['!ref'] = 'A1:C2'; sheet['!merges'] = [XLSX.utils.decode_range('A3:C3')];
  XLSX.utils.book_append_sheet(workbook, sheet, 'Visible'); XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['secret']]), 'Hidden');
  workbook.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 1 }] };
  const result = parseSpreadsheet(XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }));
  assert.equal(result.length, 1); assert.equal(result[0].name, 'Visible'); assert.equal(result[0].cells.A1, '<script>unsafe</script>');
  assert.equal(result[0].cells.A2, '=literal'); assert.equal(result[0].cells.B2, '25%'); assert.equal(result[0].merges.length, 1);
});

test('spreadsheet range guards reject a sparse sheet with an excessive declared range', () => {
  const workbook = XLSX.utils.book_new(), sheet = XLSX.utils.aoa_to_sheet([['value']]); sheet['!ref'] = 'A1:ZZ30000';
  XLSX.utils.book_append_sheet(workbook, sheet, 'Large');
  assert.throws(() => parseSpreadsheet(XLSX.write(workbook, { type: 'array', bookType: 'xlsx' })), /SPREADSHEET_RANGE_LIMIT/);
});
