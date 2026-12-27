import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { readFileSync } from 'node:fs';

const compiled = await build({ stdin: { contents: "export { VersionsView } from './extensions/studio-workstation/src/workflow-versions-view'; export { configureLocalization } from './extensions/studio-workstation/src/localization'; export { ProjectPublishUnconfirmedError } from './extensions/studio-workstation/src/steamharness-server-projects';", resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false });
const require = createRequire(import.meta.url);
const id = '784af2d9-240a-45d1-a659-452a21867934', otherId = '4c8bed84-e667-446e-860d-663caa5c3587';
class Emitter {
  listeners = new Set();
  event = callback => { this.listeners.add(callback); return { dispose: () => this.listeners.delete(callback) }; };
  fire(value) { for (const callback of this.listeners) { callback(value); } }
  dispose() { this.listeners.clear(); }
}
const uri = value => ({ fsPath: value.startsWith('file:') ? fileURLToPath(value) : value, toString: () => value });
const fileUri = file => uri(pathToFileURL(file).href);
const demoManifestUri = fileUri('/demo/steamharness.json').toString();
const plain = value => JSON.parse(JSON.stringify(value));
const until = async condition => { const end = Date.now() + 2000; while (!condition()) { if (Date.now() >= end) assert.fail('Picker did not reach the expected state'); await new Promise(resolve => setTimeout(resolve, 1)); } };
function downloadPicker(f) {
  const accept = new Emitter(), hide = new Emitter(), back = new Emitter();
  return { items: [], selectedItems: [], onDidAccept: accept.event, onDidHide: hide.event, onDidTriggerButton: back.event,
    show() { this.visible = true; }, dispose() { this.disposed = true; }, cancel() { hide.fire(); }, back() { back.fire(f.back); },
    select(item) { this.selectedItems = [item]; accept.fire(); },
    get busy() { return this.loading; }, set busy(value) { this.loading = value;
      if (!value && !f.manualPicker) queueMicrotask(async () => {
        if (this.disposed) return;
        const item = await f.pick?.(this.items) ?? this.items[0];
        if (!this.disposed && item && !item.retry) this.select(item);
      });
    },
  };
}
function fixture(t, options = {}) {
  const commands = new Map(), storage = new Map(), accountChanged = new Emitter(), visibility = new Emitter(), messages = [], requests = [];
  const local = { distribution: options.source ? 'source' : 'release', uri: fileUri('/demo').toString(), folderPath: path.resolve('/demo'), id, name: 'Demo', projectType: 'workflow', fields: [], entrypoints: [], manifest: { version: '1.0.0' } };
  const f = { local, storage, requests, errors: [], infos: [], uploads: [], downloads: [], opens: [], notes: 'New version',
    connection: options.signedOut ? undefined : { serverUrl: 'https://steamharness.test', accessToken: 'host-token' },
    projects: [{ id, name: 'Demo', latest: '0.9.0',entries:[{entryId:'main',type:'workflow',name:'Main'}],defaultEntry:'main', access: { effectiveRole: 'developer', capabilities: ['read', 'downloadSource', 'readDraft', 'upload', 'publish', 'writeData'], sources: [] }, sourceDownload: { allowed: true, available: true } },
      { id: otherId, name: 'Other', latest: '2.0.0',entries:[{entryId:'main',type:'workflow',name:'Main'}],defaultEntry:'main', access: { effectiveRole: null, capabilities: [], sources: [] }, sourceDownload: { allowed: false, available: true } }],
    groups: [], versions: new Map([[id, [{ version: '0.9.0', latest: true, releaseLog: '<script>project notes</script>', dependencies: [] }]], [otherId, [{ version: '2.0.0', latest: true, dependencies: [] }]]]),
    manifest: { id, version: '1.0.0' }, documents: [], prepared: [], progress: [], back: {}, openedManifests: [], openDownload: false, windowChoice: 'new' };
  const context = { subscriptions: [], extensionUri: fileUri('/extension'), globalState: { get: key => storage.get(key), update: async (key, value) => storage.set(key, value) } };
  const view = { visible: true, webview: { cspSource: 'vscode-resource:', asWebviewUri: value => value, postMessage: value => { messages.push(plain(value)); return Promise.resolve(true); }, onDidReceiveMessage: new Emitter().event },
    onDidChangeVisibility: visibility.event, onDidDispose: new Emitter().event };
  const vscode = {
    EventEmitter: Emitter, env: { language: options.language ?? 'en', openExternal: async address => { f.browserLink = address.fsPath; return true; } }, Uri: { file: fileUri, joinPath: (root, ...parts) => fileUri(path.join(root.fsPath, ...parts)), parse: uri },
    workspace: { isTrusted: true, get textDocuments() { return f.documents; }, fs: { readFile: async () => Buffer.from(JSON.stringify(f.manifest)) } },
    ViewColumn: { Active: -1 }, StatusBarAlignment: { Left: 1 },
    ProgressLocation: { Notification: 15 }, QuickInputButtons: { Back: f.back }, ThemeIcon: class { constructor(id) { this.id = id; } },
    commands: { registerCommand: (name, action) => { commands.set(name, action); return { dispose: () => commands.delete(name) }; },
      getCommands: async () => [...commands.keys()],
      executeCommand: async (name, ...args) => {
        if (name === 'studio.internalImportStoreVersion') f.storeTarget = args;
        if (name === 'studio.internalAddToWorkbench') { (f.workbench ??= []).push(args); return true; }
        if (name === 'studio.internalProjectTransfer' && f.libraryRows) { f.libraryRows.push(args[0]); return true; }
        if (name === 'vscode.openFolder') { f.opens.push(args); }
        if (name === 'vscode.open') { f.openedManifests.push(args[0].toString()); }
        if (name === 'studio.refreshProjectView') await f.rescan?.();
        return commands.get(name)?.(...args);
      } },
    window: { state: { focused: true }, registerWebviewViewProvider: () => ({ dispose() {} }), onDidChangeWindowState: new Emitter().event,
      createStatusBarItem: (id, alignment) => f.uploadStatus = { id, alignment, show() {}, dispose() {} },
      createWebviewPanel: (type, title) => {
        let receive;
        const disposed = new Emitter();
        const panel = { type, title, reveals: 0,
          webview: {
            html: '',
            onDidReceiveMessage: callback => { receive = callback; return { dispose() {} }; },
            postMessage: async data => {
              if (data.type === 'upload-state') f.uploadState = plain(data);
              if (data.type === 'upload-notes') f.restoredNotes = data.value;
            },
          },
          onDidDispose: disposed.event, dispose: () => disposed.fire(), reveal: () => { panel.reveals++; },
          send: data => receive(data),
        };
        return f.uploadPanel = panel;
      },
      createQuickPick: () => f.picker = downloadPicker(f),
      showWarningMessage: async (message, options, proceed) => { f.registrationWarning = { message, modal: options.modal }; return typeof options === 'string' ? f.warningAction?.(message, options) : f.proceed ? proceed : undefined; },
      showErrorMessage: async (message, ...actions) => { f.errors.push(message); return f.errorAction?.(...actions); }, showInformationMessage: async (message, action, newWindow, currentWindow) => {
        f.infos.push(message);
        if (typeof action === 'object' && action.modal) { return f.windowChoice === 'new' ? newWindow : f.windowChoice === 'current' ? currentWindow : undefined; }
        return f.openDownload ? action : undefined;
      },
      showQuickPick: async items => { return await f.pick?.(items) ?? items[0]; }, showInputBox: async () => { await f.input?.(); return f.notes; },
      withProgress: async (_options, action) => { await f.beforeProgress?.(); const changed = new Emitter(); f.cancel = () => changed.fire(); return action({ report: ({ message }) => f.progress.push(message) }, { onCancellationRequested: changed.event, isCancellationRequested: false }); } },
  };
  const fetcher = async (url, init) => {
    requests.push({ url, init });
    if (f.read) { const result = await f.read(url, init); if (result) { return result; } }
    const check = /\/projects\/([^/]+)\/upload-check\?version=([^&]+)$/.exec(url);
    if (check) {
      const [, id, version] = check;
      const project = f.projects.find(p => p.id === id);
      if (!project) return Response.json({ errCode: 404 }, { status: 404 });
      return Response.json({ errCode: 0, data: { id, version, canUpload: ['upload', 'publish'].every(cap => project.access?.capabilities.includes(cap)),
        versionExists: (f.versions.get(id) ?? []).some(entry => entry.version === version), publicationRevisions: f.revisions ?? {} } });
    }
    const projectId = /\/projects\/([^/]+)$/.exec(url)?.[1];
    if (projectId) {
      const project = f.projects.find(p => p.id === projectId);
      return project ? Response.json({ errCode: 0, data: project }) : Response.json({ errCode: 404 }, { status: 404 });
    }
    const selected = /\/projects\/([^/]+)\/versions$/.exec(url)?.[1];
    return Response.json({ errCode: 0, data: selected ? { id: selected, versions: f.versions.get(selected) ?? [] } : { items: url.includes('/groups?') ? f.groups : f.projects, total: url.includes('/groups?') ? f.groups.length : f.projects.length, page: 1, pageSize: 100 } });
  };
  const module = { exports: {} };
  runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports, require: name => name === 'vscode' ? vscode : require(name),
    AbortController, AbortSignal, TextDecoder, URL, Response, fetch: fetcher, setTimeout, clearTimeout,
    setInterval: () => ({}), clearInterval() {}, crypto: globalThis.crypto, Error, DOMException });
  const language = options.language ?? 'en';
  const bundle = language === 'zh-cn' ? JSON.parse(readFileSync(new URL('../extensions/studio-workstation/l10n/bundle.l10n.zh-cn.json', import.meta.url))) : {};
  module.exports.configureLocalization(bundle, language);
  f.uncertain = message => new module.exports.ProjectPublishUnconfirmedError(message);
  f.submit = async () => {
    await f.uploadPanel.send({ type: 'ready' });
    await f.input?.();
    return f.uploadPanel.send({ type: 'submit', notes: f.notes });
  };
  const launcher = {
    projectCreationDirectory: '/defaults',
    prepareDistribution: async project => { f.prepared.push(project.uri); return { directory: project.folderPath, mode: 'release' }; },
    uploadProject: async (project, notes, signal, progress, revisions) => { f.uploads.push({ project, notes, revisions }); await f.upload?.(signal, progress); f.versions.set(project.id, [...f.versions.get(project.id), { version: project.manifest.version, latest: true, dependencies: [] }]); },
    downloadProject: async (projectId, version, signal, progress) => { f.downloads.push({ projectId, version }); await f.download?.(signal, progress); return [{ id: projectId, name: 'Demo', version, directory: path.resolve('/defaults/demo-0.9.0'), role: 'root' }]; },
  };
  if (options.noTransfers) { delete launcher.uploadProject; delete launcher.downloadProject; }
  const provider = new module.exports.VersionsView(context, launcher, {
    platform: true, getAccountScopeKey: () => f.libraryRows ? 'test-owner' : undefined, getConnection: () => f.connection, getState: () => ({ serverUrl: f.connection?.serverUrl ?? 'https://steamharness.test' }), connect: async () => f.connection,
    connectForAction: async (message, signal) => { f.loginReason = message; return f.loginForUpload ? f.loginForUpload(signal) : f.connection; },
    onDidChange: accountChanged.event, open: () => { f.signIn = true; },
  },
    { appendLine() {} }, async () => ({ dispose() {} }), async projects => { await f.remember?.(projects); f.remembered = projects; }, true, context.subscriptions, undefined, options.identities);
  provider.update(options.noLocal ? [] : [local], options.noLocal ? undefined : local);
  provider.resolveWebviewView(view);
  t.after(() => { for (const disposable of context.subscriptions) { disposable.dispose(); } });
  return Object.assign(f, { provider, view, state: () => messages.at(-1), command: (name, ...args) => commands.get(name)(...args),
    message: message => provider.receive({ generation: f.state().generation, projectId: f.state().project?.id, ...message }),
    accountChange: connection => { f.connection = connection; accountChanged.fire({ status: connection ? 'authenticated' : 'signed-out' }); } });
}

test("version tab reads server history and respects the user's project access", async t => {
  const f = fixture(t); await f.command('studio.refreshVersions');
  assert.equal(f.state().localVersion, '1.0.0'); assert.equal(f.state().project.id, id); assert.equal(f.state().canDownload, true);
  assert.equal(f.state().versions[0].version, '0.9.0');
  assert.ok(f.requests.every(request => request.init.headers.Authorization === 'Bearer host-token'));
  const other = { ...f.local, id: otherId };
  f.provider.update([other], other); await f.command('studio.refreshVersions');
  assert.equal(f.state().canDownload, false); assert.equal(f.state().project.id, otherId);
  await assert.rejects(f.message({ type: 'download', version: '2.0.0' }), /project owner for source access/);
  assert.equal(f.downloads.length, 0);
});

test('without a local project the version tab stays empty and signed-out users can open the account entry', async t => {
  const f = fixture(t, { noLocal: true }); await f.command('studio.refreshVersions');
  assert.equal(f.state().project, undefined); assert.equal(f.state().canDownload, false); assert.equal(f.state().versions.length, 0);
  assert.equal(f.requests.length, 0);
  f.accountChange(undefined); assert.equal(f.state().signedIn, false); assert.deepEqual(f.state().versions, []);
  await f.message({ type: 'sign-in' }); assert.match(f.loginReason, /published project versions/); assert.equal(f.signIn, undefined);
});

test('manual version project selection stays independent across repeated updates with the same preferred project', async t => {
  const f = fixture(t), second = { ...f.local, uri: fileUri('/second').toString(), folderPath: path.resolve('/second'), id: otherId, name: 'Second' };
  f.provider.update([second, f.local], f.local);
  await f.command('studio.selectVersionsProject');
  assert.equal(f.state().project.uri, second.uri);
  f.provider.update([second, f.local], f.local);
  assert.equal(f.state().project.uri, second.uri);
  f.provider.update([second, f.local], second); f.provider.update([second, f.local], f.local);
  assert.equal(f.state().project.uri, f.local.uri);
});

test('local version markers and uploads follow the active copy when UUIDs match', async t => {
  const f = fixture(t); await f.command('studio.refreshVersions');
  const copy = { ...f.local, uri: fileUri('/copy').toString(), folderPath: path.resolve('/copy'), manifest: { version: '1.1.0' } };
  f.provider.update([f.local, copy], copy); await f.command('studio.refreshVersions');
  assert.equal(f.state().localVersion, '1.1.0');
  f.manifest.version = '1.1.0';
  await f.message({ type: 'upload' }); await f.submit();
  assert.equal(f.uploads[0].project.uri, copy.uri);
});

test('changing a project UUID in the same folder selects its own server history', async t => {
  const f = fixture(t); await f.command('studio.refreshVersions');
  const replaced = { ...f.local, id: otherId };
  f.provider.update([replaced], replaced);
  await f.command('studio.refreshVersions');
  assert.equal(f.state().project.id, otherId);
  assert.equal(f.state().versions[0].version, '2.0.0');
  assert.equal(f.state().localVersion, '1.0.0');
});

test('hosts without file transfers retain history and report the host limitation', async t => {
  const f = fixture(t, { noTransfers: true }); await f.command('studio.refreshVersions');
  assert.equal(f.state().versions.length, 1); assert.equal(f.state().transfersAvailable, false);
  assert.equal(f.state().canDownload, false);
  await f.command('studio.downloadProject');
  assert.match(f.errors.at(-1), /extension host/);
});

test('upload publishes the saved package version with release notes and refreshes history', async t => {
  const f = fixture(t); await f.command('studio.refreshVersions');
  await f.command('studio.uploadProject'); f.revisions = { main: 7 }; await f.submit();
  assert.equal(f.uploadState.state, 'completed');
  assert.deepEqual({ ...f.uploads[0].revisions }, { main: 7 });
  assert.equal(f.errors.length, 0); assert.equal(f.uploads.length, 1);
  assert.equal(f.uploads[0].project.manifest.version, '1.0.0'); assert.equal(f.uploads[0].notes, 'New version');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.state().versions.some(entry => entry.version === '1.0.0')); assert.equal(f.state().busy, false);
  await f.command('studio.uploadProject');
  assert.equal(f.uploads.length, 1); assert.match(f.errors.at(-1), /already exists/);
});

for (const kind of ['kanban', 'workflow', 'bot']) test(`opening a ${kind} upload tab does not upload until the user submits it`, async t => {
  const f = fixture(t); f.local.projectType = kind; f.notes = undefined;
  await f.command('studio.uploadProject', { uri: f.local.uri });
  assert.equal(f.uploadPanel.type, 'studio.projectUpload');
  assert.ok(f.uploadPanel.webview.html.includes(f.local.folderPath));
  assert.ok(f.uploadPanel.webview.html.includes(f.connection.serverUrl));
  assert.doesNotMatch(f.uploadPanel.webview.html, /type="checkbox"/);
  assert.match(f.uploadPanel.webview.html, /<section id="next"[^>]+hidden>/);
  assert.equal(f.requests.some(request => request.url.includes('/api/store/')), false);
  assert.equal(f.uploads.length, 0);
  assert.equal(f.errors.length, 0);
});

test('closing the empty upload form writes nothing and submit refuses a changed manifest', async t => {
  const f = fixture(t);
  await f.command('studio.uploadProject');
  f.uploadPanel.dispose();
  assert.equal(f.uploads.length, 0);
  await f.command('studio.uploadProject');
  f.manifest.version = '1.0.1';
  await f.submit();
  assert.match(f.uploadState.message, /version changed/);
  assert.equal(f.uploads.length, 0);
});

for (const phase of ['open tab', 'save', 'version check']) {
  test(`an account change during upload ${phase} cannot publish to the new account`, async t => {
    const f = fixture(t); await f.command('studio.refreshVersions');
    const changeAccount = () => f.accountChange({ serverUrl: 'https://other.test', accessToken: 'other-token' });
    if (phase === 'open tab') {
      f.input = changeAccount;
    } else if (phase === 'save') {
      f.documents = [{ uri: fileUri('/demo/index.ts'), isDirty: true, save: async () => {
        changeAccount();
        return true;
      } }];
    } else {
      f.read = url => { if (url.includes('/upload-check?')) { f.read = undefined; changeAccount(); } };
    }
    await f.command('studio.uploadProject');
    if (phase === 'open tab') await f.submit();
    assert.equal(f.uploads.length, 0);
    if (phase === 'save') assert.match(f.errors.join(' '), /Account changed/);
    else if (phase === 'open tab') assert.match(f.uploadState.message, /Account changed/);
    else assert.equal(f.uploadPanel, undefined);
  });
}

test('upload saves only dirty project files and stops when saving fails', async t => {
  const f = fixture(t); await f.command('studio.refreshVersions');
  let saved = 0;
  f.documents = [{ uri: fileUri('/elsewhere/index.ts'), isDirty: true, save: () => { assert.fail('unrelated document was saved'); } },
    { uri: fileUri('/demo/index.ts'), isDirty: true, save: async () => { saved++; return false; } }];
  await f.command('studio.uploadProject'); assert.equal(saved, 1); assert.equal(f.uploads.length, 0); assert.equal(f.state().busy, false);
});

test('an unsaved package version is saved before duplicate-version checks', async t => {
  const f = fixture(t); await f.command('studio.refreshVersions');
  f.versions.set(id, [{ version: '1.0.0', latest: true }]);
  const document = { uri: fileUri('/demo/steamharness.json'), isDirty: true, getText: () => JSON.stringify({ ...f.manifest, version: '1.0.1' }),
    save: async () => { f.manifest.version = '1.0.1'; document.isDirty = false; return true; } };
  f.documents = [document];
  await f.command('studio.uploadProject'); await f.submit();
  assert.equal(f.uploads[0].project.manifest.version, '1.0.1'); assert.equal(f.errors.length, 0);
});

test('guests can download published source but cannot upload', async t => {
  const f = fixture(t); f.projects[0].access = { effectiveRole: 'guest', capabilities: ['read', 'downloadSource'], sources: [] };
  await f.command('studio.refreshVersions');
  await f.command('studio.uploadProject');
  assert.equal(f.state().canDownload, true);
  assert.equal(f.uploads.length, 0); assert.match(f.errors.at(-1), /system administrator for Upload projects permission.*project owner for a Developer/); assert.equal(f.uploadPanel, undefined);
});

test('downloads register exact version directories and open only the downloaded root in a new window', async t => {
  const f = fixture(t); await f.command('studio.refreshVersions'); f.openDownload = true;
  await f.message({ type: 'download', version: '0.9.0' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.downloads, [{ projectId: id, version: '0.9.0' }]);
  assert.equal(f.remembered[0].version, '0.9.0');
  assert.equal(f.opens.length, 1); assert.equal(f.opens[0][1].forceNewWindow, true); assert.match(f.opens[0][0].fsPath, /demo-0.9.0$/);
  await f.message({ type: 'download', version: 'not-a-published-version' }); assert.equal(f.downloads.length, 1);
});

for (const choice of ['current', undefined]) {
  test(`download opening respects the ${choice ?? 'cancelled'} window choice`, async t => {
    const f = fixture(t); await f.command('studio.refreshVersions'); f.openDownload = true; f.windowChoice = choice;
    await f.message({ type: 'download', version: '0.9.0' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.downloads.length, 1);
    assert.equal(f.remembered[0].version, '0.9.0');
    assert.equal(f.opens.length, choice === 'current' ? 1 : 0);
    if (f.opens.length) { assert.deepEqual(plain(f.opens[0][1]), { forceNewWindow: false, forceReuseWindow: true }); }
    assert.deepEqual(f.errors, []);
  });
}

test('an account change while choosing a download cannot transfer the prior selection', async t => {
  const f = fixture(t); await f.command('studio.refreshVersions');
  f.pick = () => f.accountChange({ serverUrl: 'https://other.test', accessToken: 'other-token' });
  await f.command('studio.downloadProject');
  assert.equal(f.downloads.length, 0); assert.match(f.errors.at(-1), /Account changed/);
});

test('the download picker displays the server project avatar', async t => {
  const f = fixture(t);
  f.projects[0].projectType = 'bot';
  f.projects[0].projectCard = { icon: 'bot', iconColor: '#123456', iconBackgroundColor: '#f0f4f8' };
  let avatar;
  f.pick = items => { if (items[0].project) { avatar = items[0].iconPath.toString(); } };
  await f.command('studio.downloadProject');
  const svg = decodeURIComponent(avatar.split(',')[1]);
  assert.match(svg, /stroke="#123456"/);
  assert.match(svg, /fill="#f0f4f8"/);
  assert.equal(f.downloads.length, 1);
});

test('signed-out download resumes the two-step picker; loading, going back and cancelling never write files', async t => {
  const f = fixture(t, { signedOut: true, noLocal: true }); f.manualPicker = true;
  const list = Promise.withResolvers(), history = Promise.withResolvers(); let first = true, versionSignal;
  f.loginForUpload = async () => { f.accountChange({ serverUrl: 'https://steamharness.test', accessToken: 'active-account' }); return f.connection; };
  f.read = (url, init) => {
    if (first && url.includes('/projects?')) { first = false; return list.promise; }
    if (url.endsWith('/versions')) { versionSignal = init.signal; return history.promise; }
  };
  const task = f.message({ type: 'choose-download' }); await until(() => f.picker?.visible);
  assert.match(f.loginReason, /choose a project and version/); assert.equal(f.picker.step, 1); assert.equal(f.picker.totalSteps, 2);
  assert.ok(f.picker.busy); assert.match(f.picker.placeholder, /Loading downloadable/);
  list.resolve(Response.json({ errCode: 0, data: { items: f.projects, total: 2 } })); await until(() => !f.picker.busy);
  assert.equal(f.picker.items.length, 1, 'No pick for an inaccessible project'); f.picker.select(f.picker.items[0]);
  assert.equal(f.picker.step, 2); assert.ok(f.picker.busy); assert.match(f.picker.placeholder, /Loading published/);
  f.picker.back(); assert.ok(versionSignal.aborted); await until(() => !f.picker.busy);
  history.resolve(Response.json({ errCode: 0, data: { id, versions: [{ version: '9.9.9' }] } })); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.picker.step, 1); assert.equal(f.picker.items[0].project.id, id);
  f.picker.cancel(); await task; assert.deepEqual(f.downloads, []); assert.equal(f.state().busy, false);
});

test('the picker distinguishes empty, unpublished, denied and failed lists and retries on demand', async t => {
  const f = fixture(t); const [project] = f.projects; f.projects = []; f.manualPicker = true;
  const task = f.command('studio.downloadProject'); await until(() => f.picker?.items[0]?.retry);
  assert.match(f.picker.items[0].detail, /No projects are visible/);
  f.projects = [{ ...project, latest: null, sourceDownload: { allowed: true, available: false } }]; f.picker.select(f.picker.items[0]); await until(() => !f.picker.busy);
  assert.match(f.picker.items[0].detail, /No projects have a published version/);
  f.projects = [{ ...project, sourceDownload: { allowed: false, available: true } }]; f.picker.select(f.picker.items[0]); await until(() => !f.picker.busy);
  assert.match(f.picker.items[0].detail, /download access/);
  f.read = () => { throw new Error('offline'); }; f.picker.select(f.picker.items[0]); await until(() => !f.picker.busy);
  assert.match(f.picker.items[0].detail, /Could not load/);
  f.read = undefined; f.projects = [project]; f.picker.select(f.picker.items[0]); await until(() => !f.picker.busy);
  f.versions.set(id, []); f.picker.select(f.picker.items[0]); await until(() => !f.picker.busy);
  assert.match(f.picker.items[0].detail, /Go back or refresh/);
  f.versions.set(id, [{ version: '0.9.0', latest: true }]); f.picker.select(f.picker.items[0]); await until(() => !f.picker.busy);
  assert.match(f.picker.placeholder, /new folder.*\/defaults/); f.picker.select(f.picker.items[0]); await task;
  assert.deepEqual(f.downloads, [{ projectId: id, version: '0.9.0' }]); assert.equal(f.remembered.length, 1);
});

test('cancelling a slow transfer clears progress; a failure after files are saved offers their actual folder', async t => {
  const f = fixture(t); await f.command('studio.refreshVersions');
  f.download = (signal, progress) => new Promise((_resolve, reject) => { progress({ message: 'Receiving project files' }); signal.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')), { once: true }); });
  const download = f.message({ type: 'download', version: '0.9.0' }); await until(() => f.state().downloadProgress?.includes('Receiving project files'));
  f.cancel(); await download; assert.equal(f.state().downloadProgress, undefined); assert.match(f.infos.at(-1), /cancelled/);
  f.download = undefined; f.remember = () => { throw new Error('read-only history'); }; f.openDownload = true;
  await f.message({ type: 'download', version: '0.9.0' }); await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.infos.some(message => /files were saved.*demo-0.9.0.*library/i.test(message))); assert.equal(f.opens[0][0].fsPath, path.resolve('/defaults/demo-0.9.0'));
  assert.deepEqual(f.errors, []);
});

test('a failed download releases the controls and lets the user select a different version', async t => {
  const f = fixture(t); const choice = Promise.withResolvers(); let label;
  f.download = () => { throw new Error('Unsupported release structure'); };
  f.errorAction = (...actions) => { assert.deepEqual(actions, ['Retry', 'Choose Another Version']); label = actions[1]; return choice.promise; };
  await f.command('studio.downloadProject');
  assert.match(f.errors.at(-1), /Could not download Demo 0.9.0: Unsupported release structure/);
  assert.equal(f.state().busy, false); assert.equal(f.remembered, undefined);
  assert.equal(label, 'Choose Another Version'); f.manualPicker = true; const previous = f.picker;
  choice.resolve(label); await until(() => f.picker !== previous && !f.picker.busy);
  assert.equal(f.picker.step, 1); f.picker.cancel(); await until(() => !f.state().busy);
  assert.equal(f.downloads.length, 1);
});

test('a 401 offers sign-in, not endless refreshes, and never replays a prior account selection', async t => {
  const f = fixture(t); f.manualPicker = true; let expired = true, signIns = 0;
  f.loginForUpload = () => { signIns++; return f.connection; };
  f.read = url => expired && url.includes('/projects?') ? Response.json({ errCode: 401 }, { status: 401 }) : undefined;
  const choosing = f.command('studio.downloadProject'); await until(() => f.picker?.items[0]?.signIn);
  assert.equal(signIns, 1); const first = f.picker; expired = false; first.select(first.items[0]);
  await until(() => f.picker !== first && !f.picker.busy); assert.equal(signIns, 2); assert.equal(f.picker.step, 1);
  f.picker.cancel(); await choosing; assert.deepEqual(f.downloads, []);
});

test('a share link for another server does not start sign-in or fetch the project', async t => {
  const f = fixture(t, { signedOut: true }); await f.command('studio.importProjectFromLink', `https://other.test/share/projects/${id}/1.0.0`);
  assert.match(f.errors.at(-1), /link belongs to/); assert.equal(f.loginReason, undefined); assert.deepEqual(f.requests, []);
});

test('an account change before the progress action starts cannot download a prior selection', async t => {
  const f = fixture(t); await f.command('studio.refreshVersions');
  f.beforeProgress = () => f.accountChange({ serverUrl: 'https://other.test', accessToken: 'other-token' });
  await assert.rejects(f.message({ type: 'download', version: '0.9.0' }), /Account changed/);
  assert.equal(f.downloads.length, 0);
  assert.equal(f.state().busy, false);
});

test('stale responses and stale webview commands cannot replace or download another selection', async t => {
  const f = fixture(t); await f.command('studio.refreshVersions');
  const oldGeneration = f.state().generation;
  let release, started;
  const pending = new Promise(resolve => { started = resolve; });
  f.read = async url => {
    if (url.endsWith('/versions')) { f.read = undefined; started(); return new Promise(resolve => { release = resolve; }); }
  };
  const reading = f.command('studio.refreshVersions'); await pending;
  const other = { ...f.local, id: otherId };
  f.provider.update([other], other); await f.command('studio.refreshVersions');
  release(Response.json({ errCode: 0, data: { versions: [{ version: 'stale' }] } })); await reading;
  assert.equal(f.state().project.id, otherId); assert.equal(f.state().versions[0].version, '2.0.0');
  await f.provider.receive({ type: 'download', generation: oldGeneration, projectId: id, version: '0.9.0' });
  assert.equal(f.downloads.length, 0);
});

test('refresh retains known versions through errors and sign-out immediately removes prior account history', async t => {
  const f = fixture(t); await f.command('studio.refreshVersions');
  f.read = () => { throw new Error('unavailable'); };
  await f.command('studio.refreshVersions'); assert.equal(f.state().versions[0].version, '0.9.0'); assert.ok(f.state().error);
  f.accountChange(undefined); assert.equal(f.state().versions.length, 0); assert.equal(f.state().canDownload, false);
});

test('upload progress stays visible and can reopen a closed tab while the upload continues', async t => {
  const f = fixture(t, { language: 'zh-cn' });
  const started = Promise.withResolvers();
  f.upload = (signal, progress) => new Promise((_resolve, reject) => {
    progress({ message: '正在上传项目文件' });
    started.resolve();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  await f.command('studio.uploadProject');
  const uploading = f.submit(); await started.promise;
  assert.equal(f.uploadPanel.title, '上传项目');
  assert.match(f.uploadStatus.text, /loading~spin.*正在上传项目文件/);
  assert.equal(f.uploadStatus.alignment, 1);
  assert.equal(f.uploadState.active, true);
  assert.equal(f.uploadState.canSubmit, false);
  f.uploadPanel.dispose();
  await f.command(f.uploadStatus.command);
  await f.uploadPanel.send({ type: 'ready' });
  assert.equal(f.restoredNotes, f.notes);
  assert.equal(f.uploadState.active, true);
  await f.command('studio.uploadProject');
  await f.submit();
  assert.equal(f.uploads.length, 1);
  await f.uploadPanel.send({ type: 'cancel' }); await uploading;
  assert.equal(f.state().busy, false);
  assert.equal(f.uploadState.state, 'cancelled');
  assert.match(f.uploadStatus.text, /已取消/);
});

test('publication stays active after a cancel request and can report an unconfirmed result', async t => {
  const f = fixture(t);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  f.upload = async (signal, progress) => {
    progress({ message: 'Confirming the published version', committing: true });
    started.resolve();
    await finish.promise;
    assert.equal(signal.aborted, false);
    throw f.uncertain('Check the server Versions page');
  };
  await f.command('studio.uploadProject');
  const uploading = f.submit(); await started.promise;
  assert.equal(f.uploadState.active, true);
  assert.equal(f.uploadState.canCancel, false);
  await f.uploadPanel.send({ type: 'cancel' });
  finish.resolve(); await uploading;
  assert.equal(f.uploadState.state, 'unconfirmed');
  assert.match(f.uploadState.message, /Versions page/);
  assert.equal(f.uploadState.canSubmit, false);
  await f.uploadPanel.send({ type: 'open-console', destination: 'store' });
  assert.equal(f.browserLink, undefined);
  await f.uploadPanel.send({ type: 'open-console', destination: 'versions' });
  assert.equal(f.browserLink, `https://steamharness.test/detail/${id}/versions`);
  await f.submit();
  assert.equal(f.uploads.length, 1);
});

test('an unregistered project opens its source manifest before building or asking for release notes', async t => {
  const f = fixture(t); f.projects = [];
  f.pick = () => assert.fail('Project groups must be chosen when applying for an ID');
  await f.command('studio.uploadProject');
  assert.equal(f.uploads.length, 0); assert.equal(f.uploadPanel, undefined); assert.deepEqual(f.prepared, []);
  assert.match(f.errors.at(-1), /not registered on this server/); assert.deepEqual(f.openedManifests, [demoManifestUri]);
  assert.deepEqual(f.requests.map(({ url }) => new URL(url).pathname), [`/api/projects/${id}/upload-check`, `/api/projects/${id}`]);
  assert.ok(f.requests.every(request => request.init.method === 'GET'));
});

for (const value of [undefined, '', 'bad-uuid']) test(`preflight never looks up an inferred identity for authored ID ${value}`, async t => {
  const f = fixture(t); f.manifest.id = value;
  await f.command('studio.uploadProject');
  assert.equal(f.uploadPanel, undefined); assert.equal(f.requests.length, 0); assert.deepEqual(f.prepared, []);
  assert.deepEqual(f.openedManifests, [demoManifestUri]);
});

test('a signed-out project without an ID opens the source manifest without a login prompt', async t => {
  const f = fixture(t, { signedOut: true }); delete f.manifest.id;
  await f.command('studio.uploadProject');
  assert.equal(f.signIn, undefined); assert.equal(f.loginReason, undefined); assert.deepEqual(f.openedManifests, [demoManifestUri]);
  assert.equal(f.uploadPanel, undefined); assert.deepEqual(f.requests, []);
});

test('sign-in resumes the saved project preflight, but never submits the upload tab', async t => {
  const f = fixture(t, { signedOut: true }); f.notes = undefined;
  f.loginForUpload = async () => { f.accountChange({ serverUrl: 'https://steamharness.test', accessToken: 'current-account' }); return f.connection; };
  await f.command('studio.uploadProject'); assert.match(f.loginReason, /upload check for Demo/);
  assert.ok(f.uploadPanel); assert.deepEqual(f.uploads, []); assert.equal(f.signIn, undefined);
});

test('cancelling sign-in requires no retries and performs no remote preflight or build', async t => {
  const f = fixture(t, { signedOut: true }); await f.command('studio.uploadProject');
  assert.ok(f.loginReason); assert.equal(f.uploadPanel, undefined); assert.deepEqual(f.requests, []); assert.deepEqual(f.prepared, []);
  assert.equal(f.state().busy, false);
});

test('registration recovery rescans the same source before offering upload and never auto-submits', async t => {
  let registrations = 0;
  const f = fixture(t, { source: true, identities: { record() {}, requestForUpload: async uri => {
    assert.equal(uri.toString(), demoManifestUri); registrations++;
    f.manifest.id = otherId; f.projects.push({ id: otherId, access: { capabilities: ['upload', 'publish'] } }); return otherId;
  } } });
  f.projects = []; f.notes = undefined;
  await f.command('studio.uploadProject'); assert.equal(registrations, 0); assert.equal(f.uploadPanel, undefined);
  assert.equal(f.registrationWarning.modal, true); assert.deepEqual(f.prepared, []);
  f.proceed = true; f.rescan = () => { const next = { ...f.local, id: otherId }; f.provider.update([next], next); };
  await f.command('studio.uploadProject'); assert.equal(registrations, 1); assert.ok(f.uploadPanel.webview.html.includes(f.local.folderPath));
  assert.deepEqual(f.uploads, []); assert.deepEqual(f.prepared, [f.local.uri]);
});

test('an ID change that has not been discovered never uploads the old ID or loops registration', async t => {
  const f = fixture(t, { source: true, identities: { record() {}, requestForUpload: async () => otherId } });
  f.projects = []; f.proceed = true; await f.command('studio.uploadProject');
  assert.match(f.errors.at(-1), /Reopen the project folder/); assert.equal(f.uploadPanel, undefined); assert.deepEqual(f.uploads, []);
});

test('upload without an open project explains the missing prerequisite', async t => {
  const f = fixture(t, { noLocal: true }); await f.command('studio.uploadProject');
  assert.match(f.errors.at(-1), /Open the SteamHarness project folder/); assert.deepEqual(f.requests, []);
});

test('duplicate version stops before distribution and opening the upload tab', async t => {
  const f = fixture(t);
  f.versions.set(id, [{ version: f.manifest.version }]);
  await f.command('studio.uploadProject');
  assert.equal(f.uploadPanel, undefined); assert.deepEqual(f.prepared, []); assert.match(f.errors.at(-1), /already exists/);
});

test('submit rechecks remote permission and version even after successful preflight', async t => {
  const f = fixture(t);
  f.input = () => { f.projects[0].access.capabilities = ['read', 'upload']; };
  await f.command('studio.uploadProject'); await f.submit(); assert.match(f.uploadState.message, /system administrator for Upload projects permission.*project owner for a Developer/);
  f.projects[0].access.capabilities.push('publish');
  f.input = () => { f.versions.set(id, [{ version: f.manifest.version }]); };
  await f.submit(); assert.match(f.uploadState.message, /already exists/);
  assert.equal(f.uploads.length, 0);
});


test('source projects show their authored version without polling for upgrades', async t => {
  const f = fixture(t, { source: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.requests.length, 0);
  assert.equal(f.state().localVersion, '1.0.0');
  assert.equal(f.state().update.status, 'source');
  assert.deepEqual(f.state().versions, []);
  await f.command('studio.upgradeProject');
  assert.equal(f.downloads.length, 0);
});


test('link import dispatches Store entries to the signed-in Store installer with the shared version and origin', async t => {
  const f = fixture(t, { signedOut: true });
  f.notes = `https://store.example/projects/${id}?version=1.0.0`;
  await f.command('studio.importProjectFromLink');
  assert.deepEqual(f.storeTarget, [id, '1.0.0', 'https://store.example']);
  await f.command('studio.importProjectFromLink', `https://store.example/projects/${id}`);
  assert.deepEqual(f.storeTarget, [id, undefined, 'https://store.example']);
  assert.deepEqual(f.requests, []);
});


test('a Server share stays in the library transfer until preparation succeeds and retries the same version', async t => {
  const f = fixture(t); f.libraryRows = [];
  f.read = url => url.includes('/source-share') ? Response.json({errCode:0,data:{id,name:'Demo',version:'0.9.0'}}) : undefined;
  let fail = true;
  f.download = async (_signal, progress) => { progress({stage:'preparing',message:'Preparing runtime'}); if (fail) throw new Error('Manager unavailable'); };
  await f.command('studio.importProjectFromLink', `https://steamharness.test/share/projects/${id}/0.9.0`);
  assert.deepEqual(f.libraryRows.map(row => row.stage), ['downloading','preparing','failed']);
  assert.equal(f.workbench, undefined);
  assert.equal(f.remembered, undefined); assert.deepEqual(f.infos, []);
  fail = false;
  const transferId = f.libraryRows[0].id;
  await f.command('studio.internalControlSourceDownload',transferId,'test-owner','retry');
  assert.equal(f.libraryRows.at(-1).stage,'complete'); assert.equal(f.libraryRows.at(-1).id,transferId);
  assert.equal(f.workbench.length, 1);
  const [[owner, uri, reveal]] = f.workbench;
  assert.equal(owner, null); assert.ok(uri.startsWith('file:')); assert.equal(reveal, false);
  await f.command('studio.internalControlSourceDownload',transferId,'test-owner','open');
  assert.deepEqual(f.workbench.at(-1), [owner, uri, true]);
  assert.equal(f.downloads.at(-1).version,'0.9.0'); assert.equal(f.remembered[0].version,'0.9.0'); assert.deepEqual(f.infos, []);
});


const approvedProfile = { status: 'approved' };
const binding = { origin: 'https://steamharness.test', entryId: otherId };
const publication = { projectId: otherId, developerName: 'river_dev', canPublish: true, latestVersion: '1.0.0', listed: false, storeVersion: null, latestRevision: null, latestCode: null };
for (const [name, changes, guidance, storeAction] of [
  ['first listing', {}, /Fill in the Store listing/, 'Fill in Store listing'],
  ['draft', { latestRevision: { status: 'draft' } }, /listing is saved/, 'Review Store listing'],
  ['withdrawn profile', { latestRevision: { status: 'withdrawn' } }, /listing is saved/, 'Review Store listing'],
  ['rejected profile', { latestRevision: { status: 'rejected' } }, /Changes were requested for the Store listing/, 'Edit Store listing'],
  ['pending profile', { latestRevision: { status: 'pending' } }, /submit code now/, 'View listing review'],
  ['both reviews passed', { latestRevision: approvedProfile, latestCode: { status: 'approved', content: { version: '1.0.0' } }, readyToList: true }, /Confirm listing in the Console/, 'Open Store project'],
  ['approved profile', { latestRevision: approvedProfile }, /Submit code for review for version 1.0.0/, 'Open Store project'],
  ['pending code for a previous version', { latestRevision: approvedProfile, latestCode: { status: 'pending', content: { version: '0.9.0' } } }, /version 0.9.0 is under review/, 'Open Store project'],
  ['pending code with rejected profile', { latestRevision: { status: 'rejected' }, latestCode: { status: 'pending', content: { version: '1.0.0' } } }, /Changes were requested for the Store listing/, 'Edit Store listing'],
  ['pending profile with rejected code', { latestRevision: { status: 'pending' }, latestCode: { status: 'rejected', content: { version: '1.0.0' } } }, /Changes were requested for this code/, 'Open Store project'],
  ['pending profile after unlisting', { latestRevision: { status: 'pending' }, latestCode: { status: 'approved', content: { version: '1.0.0' } }, codeReviewValid: false }, /submit code now/, 'View listing review'],
  ['rejected code', { latestRevision: approvedProfile, latestCode: { status: 'rejected', content: { version: '1.0.0' } } }, /Changes were requested for this code/, 'Open Store project'],
  ['previous version still online', { listed: true, storeVersion: '0.9.0', latestVersion: '0.9.0', latestRevision: approvedProfile }, /Submit code for review for version 1.0.0/, 'Open Store project'],
  ['different code awaiting listing', { readyToList: true, latestRevision: approvedProfile, latestCode: { status: 'approved', content: { version: '0.9.0' } } }, /Submit code for review for version 1.0.0/, 'Open Store project'],
  ['live version', { listed: true, storeVersion: '1.0.0', canPublish: false }, /1.0.0 is live/, 'Open Store project'],
  ['no publishing grant', { canPublish: false }, /permission to publish/],
]) test(`after upload: ${name} shows the applicable manual next step`, async t => {
  const f = fixture(t);
  f.manifest.store = binding;
  f.read = url => url.includes('/api/store/') ? Response.json({ errCode: 0, data: { ...publication, ...changes } }) : undefined;
  await f.command('studio.uploadProject'); await f.submit();
  await until(() => !!f.uploadState.guidance);
  assert.equal(f.uploadState.state, 'completed');
  assert.match(f.uploadState.guidance.message, guidance);
  assert.match(f.uploadState.guidance.message, /Developer · river_dev/);
  assert.equal(f.uploadState.guidance.storeAction, storeAction);
  const paths = f.requests.filter(request => request.url.includes('/api/store/'));
  assert.deepEqual(paths.map(request => [new URL(request.url).pathname, request.init.method]), [[`/api/store/projects/${otherId}`, 'GET']]);
  const base = `https://steamharness.test/detail/${id}`;
  const store = `https://steamharness.test/store/projects/${otherId}`;
  assert.deepEqual(f.uploadState.links, { versions: `${base}/versions`, store });
  await f.uploadPanel.send({type:'open-console', destination:'versions', url:'https://other.test'});
  assert.equal(f.browserLink, `${base}/versions`);
  await f.uploadPanel.send({type:'open-console', destination:'store'});
  assert.equal(f.browserLink, storeAction ? store : `${base}/versions`);
});

for (const store of [undefined, { ...binding, origin: 'https://other.test' }]) test(`no Store lookup with ${store ? 'foreign' : 'absent'} binding`, async t => {
  const f = fixture(t);
  f.manifest.store = store;
  await f.command('studio.uploadProject'); await f.submit();
  await until(() => !!f.uploadState.guidance);
  assert.equal(f.requests.some(request => request.url.includes('/api/store/')), false);
  assert.match(f.uploadState.guidance.message, /Store binding/);
});

test('a failed Store read preserves the upload result and refresh only rechecks Store status', async t => {
  const f = fixture(t); let available = false;
  f.manifest.store = binding;
  f.read = url => !url.includes('/api/store/') ? undefined : available
    ? Response.json({errCode:0,data:publication}) : Response.json({errCode:404,errMessage:'Unavailable'}, {status:404});
  await f.command('studio.uploadProject'); await f.submit();
  await until(() => !!f.uploadState.guidance);
  assert.equal(f.uploadState.state,'completed'); assert.match(f.uploadState.guidance.message,/could not be loaded/);
  available = true; await f.uploadPanel.send({ type:'refresh-guidance' });
  assert.match(f.uploadState.guidance.message,/Fill in/); assert.equal(f.uploads.length,1);
});

test('a late publication status from the upload account is discarded after switching accounts', async t => {
  const f = fixture(t); const reply = Promise.withResolvers();
  f.manifest.store = binding;
  f.read = url => url.includes('/api/store/') ? reply.promise : undefined;
  await f.command('studio.uploadProject'); await f.submit();
  assert.equal(f.uploadState.state,'completed'); assert.ok(f.uploadState.links.versions); assert.equal(f.uploadState.guidance,undefined);
  f.accountChange({ serverUrl: 'https://other.test', accessToken: 'other-token' });
  reply.resolve(Response.json({errCode:0,data:publication}));
  await until(() => !!f.uploadState.guidance);
  assert.match(f.uploadState.guidance.message,/Switch back/); assert.equal(f.uploadState.guidance.storeAction,undefined);
});


test('a reader denied private source can open the validated share page and request access', async t => {
  const f = fixture(t);
  const link = `https://steamharness.test/share/projects/${id}/0.9.0`;
  f.read = url => url.includes('/source-share') ? Response.json({ errCode: 403, errMessage: 'Permission denied.' }, { status: 403 }) : undefined;
  f.warningAction = (message, action) => { assert.match(message, /request access/); return action; };
  await f.command('studio.importProjectFromLink', link);
  assert.equal(f.browserLink, link);
  assert.deepEqual(f.downloads, []);
});
