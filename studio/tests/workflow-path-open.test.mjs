import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { posix, resolve } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const compiled = await build({ entryPoints: ['extensions/studio-workstation/src/workflow-path-open.ts'], bundle: true, platform: 'node', format: 'cjs', external: ['vscode', '@vscode/l10n'], write: false });
const chinese = JSON.parse(await readFile('extensions/studio-workstation/l10n/bundle.l10n.zh-cn.json', 'utf8'));
const tick = () => new Promise(resolve => setImmediate(resolve));
const request = (name = 'preview-sample.docx', requestId = 'open-1') => ({ type: 'workflow-path-open', version: 1, requestId, path: resolve('fixtures', name) });

function fixture({ stat = async () => ({ type: 1, size: 128 }), openExternal = async () => true, executeCommand = async () => {}, language = 'en', basePath, nativeFileManager = true, latex = false, preview } = {}) {
  const module = { exports: {} }, replies = [], commands = [], external = [], stats = [], editors = [];
  const uriFor = path => ({ scheme: 'file', fsPath: path, path: path.replaceAll('\\', '/') });
  runInNewContext(compiled.outputFiles[0].text, {
    module, exports: module.exports, Error,
    require: name => name === 'vscode' ? {
      Uri: { file: uriFor, joinPath: (base, path) => uriFor(posix.join(base.path, path)) },
      Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
      Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
      window: { showTextDocument: async (uri, options) => { editors.push({ uri, options }); } },
      FileType: { File: 1, Directory: 2 },
      extensions: { getExtension: id => latex && id === 'steamharness.latex-preview' ? {} : undefined },
      workspace: { fs: { stat: async uri => { stats.push(uri); return stat(uri); } } },
      env: { openExternal: async uri => { external.push(uri); return openExternal(uri); } },
      commands: { executeCommand: async (...args) => { commands.push(args); return executeCommand(...args); } },
    } : name === '@vscode/l10n' ? { t: (text, ...args) => (language === 'en' ? text : chinese[text] ?? text).replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)])) } : require(name),
  });
  const binding = module.exports.bindProjectPathOpen({ postMessage: async message => { replies.push(JSON.parse(JSON.stringify(message))); } }, basePath ? uriFor(basePath) : undefined, nativeFileManager, preview);
  return { binding, replies, commands, external, stats, editors };
}

test('Bot previews use the resolved working directory, coordinates and attachment limits without falling through to the hidden workbench', async () => {
  const opened = [];
  const f = fixture({ basePath: '/bot', nativeFileManager: false, preview: async target => opened.push(target),
    stat: async uri => ({ type: 1, size: uri.path.includes('huge') ? 60 * 1024 * 1024 : 1024 }) });
  for (const input of [{ path: 'src/app.ts', line: 42, column: 8 }, { path: './report.pdf', attachment: true }, { path: 'pelican-bike.html' },
    { path: 'pelican-bike.html', line: 12 }, { path: 'notes.md' }, { path: 'huge.pdf', attachment: true }, { path: 'command:bad' }, { path: 'file.ts', line: 0 }]) {
    f.binding.receive({ ...request(), ...input }); await tick();
  }
  assert.deepEqual(opened.map(p => [p.kind, p.uri.path, p.view, p.line, p.column]), [
    ['file', '/bot/src/app.ts', undefined, 42, 8], ['file', '/bot/report.pdf', 'studio.documentPreview', undefined, undefined],
    ['file', '/bot/pelican-bike.html', 'studio.htmlPreview', undefined, undefined],
    ['file', '/bot/pelican-bike.html', undefined, 12, undefined],
    ['file', '/bot/notes.md', undefined, undefined, undefined],
  ]);
  assert.equal(f.replies[5].pathOpened.previewUnavailable, true);
  assert.ok(f.replies.slice(6).every(reply => reply.pathOpened.error));
  assert.deepEqual([f.commands, f.editors, f.external], [[], [], []]);
});

test('resolves output links against the bound project or Assistant workdir and selects the requested line', async () => {
  for (const basePath of ['/workspace/aggregate', '/workspace/assistant-target']) {
    const f = fixture({ basePath });
    for (const [index, path] of ['configuration.json', './src/a b.ts', '../common/报告.md', 'src\\main.ts'].entries()) {
      f.binding.receive({ ...request('unused', `link-${index}`), path, line: 12, column: 3 }); await tick();
      const editor = f.editors.at(-1);
      assert.equal(editor.uri.path, posix.join(basePath, path.replaceAll('\\', '/')));
      assert.deepEqual(JSON.parse(JSON.stringify(editor.options.selection)), { start: { line: 11, character: 2 }, end: { line: 11, character: 2 } });
      assert.equal(f.replies.at(-1).pathOpened.error, undefined);
    }
    assert.equal(f.commands.length, 0); assert.equal(f.external.length, 0);
    f.binding.receive({ ...request('file'), line: 1 }); await tick(); assert.equal(f.editors.at(-1).options.selection.start.character, 0);
    f.binding.receive({ ...request('file'), path: '/different/root/config.json' }); await tick();
    assert.equal(f.commands.at(-1)[1].path, '/different/root/config.json');
  }
});

test('validates editor coordinates and local paths even when a project base is available', async () => {
  const f = fixture({ basePath: '/workspace/project' });
  for (const coordinates of [{ line: 0 }, { line: -1 }, { line: 1.5 }, { line: '12' }, { line: NaN }, { line: Infinity }, { column: 2 }, { line: 1, column: 0 }]) {
    f.binding.receive({ ...request(), ...coordinates }); await tick();
    assert.match(f.replies.at(-1).pathOpened.error, /Invalid file line or column/);
  }
  for (const path of ['https://example.com/a', 'command:close', 'file:///tmp/a', '/tmp/a\0b']) {
    f.binding.receive({ ...request(), path }); await tick(); assert.ok(f.replies.at(-1).pathOpened.error);
  }
  assert.equal(f.stats.length, 0); assert.equal(f.editors.length, 0); assert.equal(f.commands.length, 0);
});

test('opens document and HTML references with Studio previews and code references with the editor', async () => {
  const f = fixture();
  for (const [index, name] of ['a b.DOCX', '报告.pdf', 'table.xlsx', 'slides.pptx', 'image.heic', 'pelican-bike.html', 'demo.HTM', 'formula.tex', 'main.ts', 'README.md'].entries()) {
    const message = request(name, `open-${index}`); assert.equal(f.binding.receive(message), true); await tick();
    const [command, uri, view] = f.commands.at(-1);
    assert.equal(uri.fsPath, message.path);
    if (index < 5) {
      assert.equal(command, 'vscode.openWith'); assert.equal(view, 'studio.documentPreview');
    } else if (index < 7) {
      assert.equal(command, 'vscode.openWith'); assert.equal(view, 'studio.htmlPreview');
    } else { assert.equal(command, 'vscode.open'); assert.equal(view, undefined); }
    assert.deepEqual(f.replies.at(-1), { type: 'workflow-host', pathOpened: { version: 1, requestId: message.requestId } });
  }
  assert.equal(f.external.length, 0); assert.equal(f.stats.length, 10);
});

test('LaTeX links and attachments use the optional provider only while installed', async () => {
  const f = fixture({ latex: true, stat: async uri => ({ type: 1, size: uri.path.includes('large') ? 201 * 1024 : 128 }) });
  for (const [name, attachment] of [['main.LATEX', false], ['main.tex', true]]) {
    f.binding.receive({ ...request(name), attachment }); await tick();
    assert.equal(f.commands.at(-1)[0], 'vscode.openWith');
    assert.equal(f.commands.at(-1)[2], 'steamharness.latexPreview');
  }
  f.binding.receive({ ...request('large.tex'), attachment: true }); await tick();
  assert.equal(f.commands.at(-1)[0], 'revealFileInOS');
});

test('clicking an attachment opens the matching preview or reveals the original in the system file manager', async () => {
  const f = fixture({ stat: async uri => ({ type: 1, size: uri.path.includes('large-html') ? 11 * 1024 * 1024 : uri.path.includes('large') ? 51 * 1024 * 1024 : 128 }),
    executeCommand: async (command, uri) => { if (command === 'vscode.openWith' && uri.path.includes('broken')) throw new Error('Cannot open editor'); } });
  for (const [name, command, editor] of [
    ['table.XLSX', 'vscode.openWith', 'studio.documentPreview'],
    ['report.pdf', 'vscode.openWith', 'studio.documentPreview'],
    ['pelican-bike.html', 'vscode.openWith', 'studio.htmlPreview'],
    ['large-html.html', 'revealFileInOS'],
    ['formula.tex', 'revealFileInOS'],
    ['archive.zip', 'revealFileInOS'],
    ['large.xlsx', 'revealFileInOS'],
    ['broken.xlsx', 'revealFileInOS'],
  ]) {
    const message = { ...request(name, name), attachment: true };
    f.binding.receive(message); await tick();
    const [actual, uri, view] = f.commands.at(-1);
    assert.equal(actual, command); assert.equal(uri.fsPath, message.path); assert.equal(view, editor);
    assert.deepEqual(f.replies.at(-1).pathOpened, { version: 1, requestId: name });
  }
  assert.equal(f.commands.filter(([command]) => command === 'vscode.open').length, 0);
});

test('opens the folder itself in the system file manager and uses its actual filesystem type', async () => {
  const f = fixture({ stat: async () => ({ type: 2 | 64 }) }), message = { ...request('folder.docx'), kind: 'file' };
  f.binding.receive(message); await tick();
  assert.equal(f.external.length, 1); assert.equal(f.external[0].fsPath, message.path); assert.equal(f.commands.length, 0);
  assert.equal(f.replies[0].pathOpened.error, undefined);
  const file = fixture(); file.binding.receive({ ...request('main.ts'), kind: 'directory' }); await tick();
  assert.equal(file.commands[0][0], 'vscode.open'); assert.equal(file.external.length, 0);
});

test('Studio Web can preview an attachment but never sends unpreviewable files or directories to the file manager', async () => {
  const f = fixture({ nativeFileManager: false, stat: async uri => ({ type: uri.path.endsWith('directory') ? 2 : 1,
    size: uri.path.endsWith('large.xlsx') ? 51 * 1024 * 1024 : 128 }) });
  const names = ['table.xlsx', 'archive.zip', 'large.xlsx', 'directory'];
  for (const name of names) { f.binding.receive({ ...request(name, name), attachment: true }); await tick(); }
  assert.deepEqual(f.commands.map(([command, uri, view]) => [command, uri.fsPath, view]), [['vscode.openWith', request('table.xlsx').path, 'studio.documentPreview']]);
  assert.deepEqual(f.external, []);
  assert.deepEqual(f.replies.map(reply => reply.pathOpened), names.map((requestId, index) => ({ version: 1, requestId, ...(index ? { previewUnavailable: true } : {}) })));
});

for (const language of ['en', 'zh-cn']) {
  test(`${language}: reports invalid file coordinates in the host language`, async () => {
    const f = fixture({ language });
    f.binding.receive({ ...request(), line: 0 }); await tick();
    assert.match(f.replies[0].pathOpened.error, language === 'en' ? /Invalid file line or column/ : /文件行号或列号无效/);
  });

  test(`${language}: reports missing paths, unavailable file managers, and editor failures`, async () => {
    const cases = [
      { stat: async () => { throw new Error('ENOENT'); } },
      { stat: async () => ({ type: 2 }), openExternal: async () => false },
      { executeCommand: async () => { throw new Error('preview failed'); } },
      { stat: async () => ({ type: 0 }) },
    ];
    for (const options of cases) {
      const f = fixture({ ...options, language }); f.binding.receive(request()); await tick();
      assert.equal(f.replies.length, 1); assert.equal(f.replies[0].pathOpened.requestId, 'open-1');
      assert.match(f.replies[0].pathOpened.error, language === 'en' ? /^Unable to open the file or folder: / : /^无法打开文件或文件夹：/);
      assert.doesNotMatch(f.replies[0].pathOpened.error, /\{0\}/);
    }
  });
}

test('rejects nonlocal and malformed paths without launching an editor or file manager', async () => {
  const f = fixture();
  for (const message of [undefined, {}, { ...request(), version: 2 }, { ...request(), requestId: '' }, { ...request(), requestId: 'x'.repeat(129) }]) assert.equal(f.binding.receive(message), false);
  for (const [index, path] of ['', 'relative.txt', 'file:///tmp/file', 'https://example.com', 'command:workbench.action.closeWindow', '/tmp/a\0b', '/tmp/a\nb', '/'.repeat(4097), undefined, {}].entries()) {
    assert.equal(f.binding.receive({ ...request('file', `bad-${index}`), path }), true); await tick();
    assert.match(f.replies.at(-1).pathOpened.error, /Only (?:absolute )?local file or folder paths/);
  }
  assert.equal(f.stats.length, 0); assert.equal(f.commands.length, 0); assert.equal(f.external.length, 0);
});

test('deduplicates in-flight requests and does not open or reply after a view is disposed', async () => {
  let finish;
  const f = fixture({ stat: () => new Promise(resolve => { finish = resolve; }) });
  f.binding.receive(request()); f.binding.receive(request()); assert.equal(f.stats.length, 1);
  f.binding.dispose(); finish({ type: 1 }); await tick();
  assert.equal(f.commands.length, 0); assert.equal(f.replies.length, 0); assert.equal(f.binding.receive(request()), false);
});


test('checks paths against the editor base without opening anything or returning filesystem errors', async () => {
  const f = fixture({ basePath: '/workspace/snapshot/main', stat: async uri => {
    if (uri.path.endsWith('/missing.md')) throw new Error('ENOENT');
    if (uri.path.endsWith('/folder')) return { type: 2 | 64 };
    if (uri.path.endsWith('/special')) return { type: 0 };
    return { type: 1 };
  } });
  const absolute = '/workspace/source/报告.md';
  const paths = ['src/main.ts', absolute, '../folder', 'missing.md', 'special', absolute,
    '\\\\server\\share\\file.md', '//server/share/file.md', 'file:///tmp/file', 'https://example.com/', 'a\0b', {}];
  assert.equal(f.binding.receive({ type: 'workflow-path-check', version: 1, requestId: 'check', paths }), true);
  await tick();
  assert.deepEqual(f.stats.map(uri => uri.path), ['/workspace/snapshot/main/src/main.ts', absolute, '/workspace/snapshot/folder',
    '/workspace/snapshot/main/missing.md', '/workspace/snapshot/main/special']);
  assert.deepEqual(f.replies, [{ type: 'workflow-host', pathsChecked: { version: 1, requestId: 'check', available: ['src/main.ts', absolute, '../folder'] } }]);
  assert.deepEqual([f.commands, f.external, f.editors], [[], [], []]);
});

test('bounds path checks and drops in-flight results after disposal', async () => {
  let finish;
  const f = fixture({ stat: () => new Promise(resolve => { finish = resolve; }) });
  const check = { type: 'workflow-path-check', version: 1, requestId: 'check', paths: ['/work/main.ts'] };
  f.binding.receive({ ...check, paths: Array(33).fill('/work/main.ts') });
  assert.equal(f.stats.length, 0);
  f.binding.receive(check); f.binding.receive({ ...check, requestId: 'other' });
  assert.equal(f.stats.length, 1);
  f.binding.dispose(); finish({ type: 1 }); await tick();
  assert.deepEqual(f.replies, []);
});
