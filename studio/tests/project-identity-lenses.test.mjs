import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { posix } from 'node:path';
import { test } from 'node:test';
import { compileFunction } from 'node:vm';
import { build } from 'esbuild';

const compiled = await build({ stdin: { contents: `export { registerProjectIdentityIndicators } from './extensions/studio-workstation/src/project-identity-lenses';
  export { configureLocalization } from './extensions/studio-workstation/src/localization';`, resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false });
const zh = JSON.parse(await readFile(new URL('../extensions/studio-workstation/l10n/bundle.l10n.zh-cn.json', import.meta.url)));
const id = '784af2d9-240a-45d1-a659-452a21867934', assigned = '4c8bed84-e667-446e-860d-663caa5c3587';
const dir = '/workspace/demo', root = `file://${dir}`;
class Uri {
  constructor(path) { this.path = this.fsPath = path; this.scheme = 'file'; }
  static joinPath(uri, ...parts) { return new Uri(posix.join(uri.path, ...parts)); }
  static parse(value) { return new Uri(new URL(value).pathname); }
  toString() { return `file://${this.path}`; }
}
class Emitter {
  listeners = new Set();
  event = fn => { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; };
  fire(value) { for (const fn of this.listeners) fn(value); }
  dispose() { this.listeners.clear(); }
}
function fixture(t, language = 'en') {
  const f = { manifest: { name: 'Demo', id, entries: [{ entryId: 'main' }], defaultEntry: 'main' }, requests: [], calls: [], warnings: [], errors: [], info: [],
    connection: { serverUrl: 'https://server.test', accessToken: 'test' }, status: 404, confirmed: false, groups: [] };
  const subscriptions = [], commands = new Map(), change = new Emitter(); let provider;
  const doc = { uri: new Uri(`${dir}/steamharness.json`), version: 1, getText: () => JSON.stringify(f.manifest, null, 2), positionAt: offset => offset };
  const vscode = { workspace: { isTrusted: true, textDocuments: [doc], getWorkspaceFolder: () => f.external ? undefined : ({ uri: new Uri(dir) }), onDidSaveTextDocument: new Emitter().event,
    openTextDocument: async () => doc, fs: { stat: async () => ({ size: 200 }), readFile: async () => Buffer.from(doc.getText()) } },
    Uri, EventEmitter: Emitter, Range: class { constructor(start) { this.start = start; } }, CodeLens: class { constructor(range, command) { Object.assign(this, { range, command }); } },
    commands: { registerCommand(name, cb) { commands.set(name, cb); return { dispose() {} }; }, executeCommand: async name => name === 'studio.internalSidebarProjectTrust' && !f.untrusted },
    languages: { registerCodeLensProvider(_filter, value) { provider = value; return { dispose() {} }; } },
    window: { showWarningMessage: async (label, options, action) => { f.warnings.push({ label, ...options }); f.onPrompt?.(); return f.confirmed ? action : undefined; },
      showErrorMessage: message => { f.errors.push(message); }, showInformationMessage: (message, ...actions) => { f.info.push(message); return f.choice && actions.includes(f.choice) ? f.choice : undefined; }, showQuickPick: async items => items.at(-1) } };
  const fetcher = async (url, init) => {
    f.requests.push([url, init.method]);
    if (url.includes('/groups?')) return Response.json({ errCode: 0, data: { items: f.groups, total: f.groups.length } });
    if (f.status === 200 || url.endsWith(assigned)) return Response.json({ errCode: 0, data: { id: url.split('/').at(-1), access: { capabilities: ['upload', 'publish'] } } });
    return Response.json({ errCode: f.status }, { status: f.status });
  };
  const entry = { exports: {} }, require = createRequire(import.meta.url);
  compileFunction(compiled.outputFiles[0].text, ['module', 'exports', 'require', 'fetch'])(entry, entry.exports, name => name === 'vscode' ? vscode : require(name), fetcher);
  entry.exports.configureLocalization(language === 'en' ? {} : zh, language);
  const api = entry.exports.registerProjectIdentityIndicators({ subscriptions }, { getConnection: () => f.connection, connectForAction: async reason => { f.loginReason = reason; return f.connection; }, onDidChange: change.event, open() { f.opened = true; } },
    async (directory, source, groupId, connection, _signal, current, mode) => { current(); f.calls.push({ directory, source, groupId, connection, mode }); f.manifest.id = assigned; doc.version++; return assigned; },
    address => address === root, new Emitter().event, async () => ({ dispose() {} }), async (uri, id) => { f.remembered = [uri, id]; });
  t.after(() => subscriptions.forEach(item => item.dispose()));
  return Object.assign(f, { doc, workspace: vscode.workspace, record: api.record, offer: (current = () => true, open) => api.offerImported([new Uri(dir)], current, open), change: () => change.fire({ status: 'authenticated' }),
    lenses: () => provider.provideCodeLenses(doc), labels: () => provider.provideCodeLenses(doc).map(lens => lens.command.title),
    click: async action => commands.get(`studio.internal${action}ProjectId`)(doc.uri.toString()) });
}

test('Chinese ID lenses are local until checked; requesting is separate, scoped and confirmed', async t => {
  const f = fixture(t, 'zh-cn');
  assert.deepEqual(f.labels(), ['项目 ID：尚未检查服务器登记状态', '检查服务器登记状态', '申请自己的项目 ID']);
  assert.equal(f.lenses()[0].range.start, f.doc.getText().indexOf('"id"')); assert.deepEqual(f.requests, []);
  await f.click('Check'); assert.deepEqual(f.labels(), ['项目 ID：当前服务器未登记', '申请服务器 ID', '检查服务器登记状态']);
  await f.click('Request'); assert.deepEqual(f.calls, []); assert.equal(f.manifest.id, id); assert.ok(f.warnings[0].modal);
  assert.match(f.warnings[0].detail, /旧 ID/); assert.ok(f.warnings[0].detail.includes(f.connection.serverUrl));
  f.confirmed = true; f.groups = [{ id: 'group', name: 'Group' }]; await f.click('Request');
  assert.equal(f.calls[0].groupId, 'group'); assert.equal(f.calls[0].directory, dir); assert.deepEqual(f.labels(), ['项目 ID：已在当前服务器登记', '检查服务器登记状态', '申请自己的项目 ID']);
  assert.ok(f.info[0].includes(assigned)); assert.ok(f.requests.every(([, method]) => method === 'GET'));
});

test('absent ID actions anchor at the top, while sealed, nested, dirty and untrusted files cannot request one', async t => {
  const f = fixture(t); delete f.manifest.id;
  assert.deepEqual(f.labels(), ['Project ID: not set', 'Request server ID']); assert.equal(f.lenses()[0].range.start, 0);
  f.doc.isDirty = true; assert.deepEqual(f.labels(), ['Save to check the project ID']); await f.click('Request'); f.doc.isDirty = false;
  f.manifest.distribution = { kind: 'release' }; assert.deepEqual(f.labels(), ['Project ID: not set']); await f.click('Request'); delete f.manifest.distribution;
  f.doc.uri = new Uri(`${dir}/entries/main/steamharness.json`); assert.deepEqual(f.labels(), []); await f.click('Request');
  f.doc.uri = new Uri(`${dir}/steamharness.json`); f.workspace.isTrusted = false; assert.deepEqual(f.labels(), []); await f.click('Request');
  assert.deepEqual(f.calls, []); assert.deepEqual(f.requests, []);
});

test('checked state follows the file ID and the account; denied reads do not trigger registration', async t => {
  const f = fixture(t); f.status = 403;
  await f.click('Check'); assert.deepEqual(f.labels(), ['Project ID: check failed', 'Check server registration', 'Request my own project ID']);
  f.record(root, id, f.connection, { state: 'registered', canUpload: false }); assert.match(f.labels()[0], /no upload permission/);
  f.manifest.id = assigned; assert.match(f.labels()[0], /not checked/); f.manifest.id = id;
  f.connection = { ...f.connection, accessToken: 'new' }; f.change(); assert.match(f.labels()[0], /not checked/);
  f.status = 404; f.confirmed = true; f.onPrompt = () => { f.doc.version++; };
  await f.click('Request'); assert.deepEqual(f.calls, []); assert.match(f.errors.at(-1), /manifest changed/);
});

test('an import offers independent registration without blocking open or contacting the original project', async t => {
  const f = fixture(t); f.external = true; f.status = 403;
  await f.offer(); assert.match(f.info[0], /run it as is/); assert.deepEqual(f.requests, []); assert.equal(f.manifest.id, id);
  let opened = false; f.choice = 'Open Project'; await f.offer(undefined, { message: 'Downloaded.', label: f.choice, open: async () => { opened = true; } });
  assert.equal(opened, true); assert.deepEqual(f.requests, []);
  f.choice = 'Request my own project ID'; await f.offer(); assert.match(f.warnings.at(-1).detail, /original server project.*will not change/);
  assert.deepEqual(f.calls, []); assert.equal(f.manifest.id, id);
  f.confirmed = true; await f.offer(); assert.equal(f.calls[0].mode, 'independent'); assert.deepEqual(f.remembered, [root, assigned]);
  assert.ok(!f.requests.some(([url]) => url.endsWith(id)));
});

test('untrusted, sealed or no-longer-current imports cannot acquire a new identity', async t => {
  const f = fixture(t); f.choice = 'Request my own project ID'; f.confirmed = true; f.untrusted = true;
  await f.offer(); assert.deepEqual(f.requests, []); f.untrusted = false; f.manifest.distribution = { kind: 'release' };
  await f.offer(); assert.deepEqual(f.requests, []); assert.match(f.info.at(-1), /import the editable source/); delete f.manifest.distribution;
  let current = true; f.onPrompt = () => { current = false; }; await assert.rejects(f.offer(() => current), /manifest changed/);
  assert.equal(f.manifest.id, id); assert.deepEqual(f.calls, []);
});
