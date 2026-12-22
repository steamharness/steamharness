import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { buildStudioNode } from '../scripts/node-extension-build.mjs';
import { verifyAssistantStoreTools } from '../scripts/release/desktop.mjs';
import inventory from '../config/capabilities.json' with { type: 'json' };

test('Windows and macOS payload checks require both Store tool registrations and explicit write approvals', () => {
  const names = ['search_store_projects', 'get_store_project', 'get_store_status', 'download_store_project', 'update_store_project', 'publish_store_project'];
  const main = { tools: names.map((name, i) => ({ name: `workflow-studio_${name}`, enabled: true, autoApprove: i < 3 })) };
  const control = { entrypoints: names.map(id => ({ id })) };
  verifyAssistantStoreTools(inventory, main, control);
  main.tools.at(-1).autoApprove = true;
  assert.throws(() => verifyAssistantStoreTools(inventory, main, control), /publish_store_project/);
  main.tools.at(-1).autoApprove = false;
  control.entrypoints.shift();
  assert.throws(() => verifyAssistantStoreTools(inventory, main, control), /search_store_projects/);
});

const source = (await buildStudioNode({ stdin: { contents: `
  export { createStudioControlHandler } from './extensions/studio-workstation/src/studio-control.ts';
  export { createStoreCatalog } from './extensions/studio-workstation/src/services/store-control.ts';
  export { registerStorePublisher } from './extensions/studio-workstation/src/services/store-publish.ts';
  export { createStoreInstaller } from './extensions/studio-workstation/src/store-install.mts';
`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, format: 'cjs', write: false, external: ['vscode'] })).outputFiles[0].text;
const origin = 'https://example.test';
const entryId = randomUUID();
const data = value => Response.json({ errCode: 0, data: value });
const file = fsPath => ({ scheme: 'file', fsPath, toString: () => pathToFileURL(fsPath).href });
const listing = { id: entryId, title: 'Notes', description: 'Write notes', version: '1.0.0', defaultEntry: 'notes',
  entries: [{ entryId: 'notes', name: 'Notes', type: 'bot' }], usesSystemAI: false };

async function fixture(t, policy = 'workspace') {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'assistant-store-')));
  const workdir = path.join(root, 'workspace');
  const projectDir = path.join(workdir, 'source');
  await mkdir(projectDir, { recursive: true });
  const manifest = { id: randomUUID(), name: 'Notes', version: '1.0.0', entries: listing.entries, defaultEntry: listing.defaultEntry };
  const filename = path.join(projectDir, 'steamharness.json');
  await writeFile(filename, JSON.stringify(manifest));
  const subscriptions = [];
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    for (const d of subscriptions) d.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const f = { root, workdir, projectDir, filename, manifest, controller, connection: { serverUrl: origin, accessToken: 'fixture-only' },
    registered: [], workbench: [], confirmations: [], commands: new Map(), packs: 0, confirm: async button => button };
  const vscode = { env: { language: 'en' }, Uri: { file }, workspace: { isTrusted: true, workspaceFolders: [{ uri: file(workdir) }] },
    commands: { registerCommand(id, handler) { f.commands.set(id, handler); return { dispose() {} }; }, async executeCommand(id, ...args) {
      if (id === 'studio.internalHoldProjectReplacement') { assert.equal(args[2], true); return { dispose() {} }; }
      if (id === 'studio.internalAddToWorkbench') { f.workbench.push(args); return true; }
      if (id === 'studio.internalEditWorkspaceHistory') { f.registered.push(args[3]); return true; }
    } },
    window: { async showWarningMessage(message, options, button) {
      assert.equal(options.modal, true);
      f.confirmations.push([message, options.detail]);
      return f.confirm(button);
    }, showInformationMessage() {} } };
  const host = { vscode, context: { subscriptions }, account: { getConnection: () => f.connection, getState: () => ({ serverUrl: origin }) }, projects: {
    readProjectDeclaration: async () => manifest,
    async packProject(dir, archive) {
      assert.equal(dir, projectDir);
      f.packs++;
      execFileSync('tar', ['-czf', archive, '-C', dir, '.'], { windowsHide: true, env: { ...process.env, COPYFILE_DISABLE: '1' } });
      f.packed = await readFile(archive);
    },
    async prepareDownloadedProject() {}, listStoreInstallations: () => f.installations ?? [],
  } };
  const module = { exports: {} };
  const require = createRequire(import.meta.url);
  new Function('require', 'module', 'exports', source)(id => id === 'vscode' ? vscode : require(id), module, module.exports);
  const { createStudioControlHandler, createStoreCatalog, registerStorePublisher, createStoreInstaller } = module.exports;
  const installer = createStoreInstaller(host, bytes => [{ type: 'file', path: 'steamharness.json', data: bytes }]);
  subscriptions.push(installer);
  const store = { catalog: createStoreCatalog(host, installer), publish: registerStorePublisher(host) };
  const execute = createStudioControlHandler({ workdir, roots: [{ uri: file(workdir).toString(), folderPath: workdir }] }, controller.signal, {}, { store });
  const call = (op, input, policy, signal) => execute(`studio.store.${op}`, input, policy, signal);
  return Object.assign(f, { call, host, publish: (action, fields) => call('publish', { projectDir, action, ...fields }, policy) });
}

for (const policy of ['auto', 'workspace']) test(`Assistant Store publication uses no native UI after tool approval (${policy})`, async t => {
  const f = await fixture(t, policy);
  for (const method of ['showWarningMessage', 'showInformationMessage', 'showQuickPick', 'withProgress']) {
    f.host.vscode.window[method] = () => assert.fail(`Unexpected Store UI: ${method}`);
  }
  const revisionId = randomUUID(), codeId = randomUUID(), avatarMediaId = randomUUID();
  const project = { entryId, listed: false, canPublish: true, latestRevision: null, latestCode: null };
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer fixture-only');
    assert.equal(options.redirect, 'error');
    if (options.method !== 'POST') {
      assert.equal(url, `${origin}/api/store/projects/${entryId}?pageSize=1`);
      return data(project);
    }
    posts.push(url);
    if (url.endsWith('/apply')) return data({ entryId, requestId: JSON.parse(options.body).requestId });
    if (url.endsWith('/draft?newDraft=1') || url.endsWith('/draft')) {
      const content = JSON.parse(options.body);
      if (project.latestRevision) {
        assert.equal(content.revisionId, revisionId);
        assert.equal(content.avatarMediaId, avatarMediaId);
      } else assert.ok(url.endsWith('?newDraft=1'));
      project.latestRevision = { entryId, id: revisionId, status: 'draft', content: { ...content, avatarMediaId } };
      return data(project.latestRevision);
    }
    if (url.endsWith(`/${entryId}/revisions/${revisionId}/submit`)) {
      project.latestRevision.status = 'pending';
      return data({ submit: true });
    }
    assert.equal(url, `${origin}/api/store/projects/${entryId}/code?version=1.0.0`);
    assert.equal(options.headers['Content-Type'], 'application/gzip');
    assert.deepEqual(Buffer.from(options.body), f.packed);
    project.latestCode = { id: codeId, status: 'pending', content: { version: '1.0.0' } };
    return data({ id: codeId });
  });
  const status = () => f.call('status', { projectDir: 'source' }, 'read-only');
  assert.equal((await status()).status, 'notApplied');
  assert.equal((await f.publish('apply')).entryId, entryId);
  assert.deepEqual(JSON.parse(await readFile(f.filename)), { ...f.manifest, store: { origin, entryId } });
  assert.equal((await f.publish('apply')).profile.status, 'unsubmitted');
  assert.equal(posts.length, 1);
  const fields = { title: 'Notes', description: 'Shared notes', usesSystemAI: false };
  assert.equal((await f.publish('saveProfile', fields)).revisionId, revisionId);
  await assert.rejects(f.publish('saveProfile', fields), /profile changed/);
  await assert.rejects(f.publish('submitProfile', { revisionId: randomUUID() }), /profile changed/);
  await f.publish('saveProfile', { ...fields, revisionId, description: 'Revised' });
  assert.equal((await status()).profile.description, 'Revised');
  const submit = () => f.publish('submitCode', { version: '1.0.0' });
  assert.equal(f.packs, 0);
  await assert.rejects(f.publish('submitCode', { version: '2.0.0' }), /version/);
  const sensitive = path.join(f.projectDir, 'private.txt');
  await writeFile(sensitive, `password="${'x'.repeat(32)}"`);
  await assert.rejects(submit(), /Not uploaded/);
  assert.equal(posts.length, 3);
  await rm(sensitive);
  const [profileResult, codeResult] = await Promise.all([f.publish('submitProfile', { revisionId }), submit()]);
  assert.equal(profileResult.status, 'pending');
  assert.equal(codeResult.reviewUrl, `${origin}/store/submissions/${codeId}`);
  assert.equal((await status()).profile.status, 'pending');
  assert.equal((await status()).code.status, 'pending');
  await assert.rejects(submit(), /already in review/);
  project.latestCode.status = 'approved';
  assert.equal((await status()).readyToList, false);
  await assert.rejects(submit(), /already approved/);
  assert.equal(f.packs, 2, 'do not repackage approved code while the profile is pending');
  project.latestRevision.status = 'approved';
  project.readyToList = true;
  const ready = await status();
  assert.equal(ready.nextAction, 'confirmListingInConsole');
  assert.equal(ready.consoleUrl, `${origin}/store/projects/${entryId}`);
  await assert.rejects(submit(), /Confirm listing/);
  await assert.rejects(f.publish('list'), /Unsupported/);
  assert.equal(f.packs, 2);
  assert.equal(posts.length, 5);
  assert.ok(!JSON.stringify(await status()).includes('fixture-only'));
  project.readyToList = false;
  project.codeReviewValid = false;
  project.current = { version: '1.0.0' };
  const unlisted = await status();
  assert.equal(unlisted.code.approvalValid, false);
  assert.equal(unlisted.nextAction, 'resubmitCode');
  assert.equal((await submit()).status, 'pending');
  assert.equal(f.packs, 3, 'unlisted code needs a new review even when the original review passed');
});

test('manual Store commands still require confirmation and cannot opt into silent publishing', async t => {
  const f = await fixture(t);
  const uri = file(f.projectDir);
  f.host.vscode.workspace.workspaceFolders = [{ uri }];
  f.confirm = () => undefined;
  const requests = t.mock.method(globalThis, 'fetch', () => assert.fail('no request after cancellation'));
  const result = await f.commands.get('studio.publishProjectToStore')({ uri: uri.toString(), silent: true });
  assert.equal(result.status, 'cancelled');
  assert.equal(f.confirmations.length, 1);
  assert.equal(f.confirmations[0][0], 'Request Store Publication');
  assert.equal(requests.mock.callCount(), 0);
});

test('Store control rejects credential injection, escaped paths, read-only writes and stale sessions', async t => {
  const f = await fixture(t);
  const outside = path.join(f.root, 'other');
  await mkdir(outside);
  await symlink(outside, path.join(f.workdir, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  const requests = t.mock.method(globalThis, 'fetch', () => assert.fail('no network operation allowed'));
  for (const op of ['download', 'update', 'publish']) await assert.rejects(f.call(op, {}, 'read-only'), /Read-only/);
  for (const input of [{ query: 'x', serverUrl: origin }, { page: 0 }, { type: 'unknown' }, { permissionPolicy: 'auto' }]) {
    await assert.rejects(f.call('search', input), /Unsupported/);
  }
  await assert.rejects(f.call('get', { entryId: '../other' }), /Unsupported/);
  await assert.rejects(f.call('download', { entryId, parentDir: 'outside' }), /registered workspace/);
  await assert.rejects(f.call('status', { projectDir: outside }), /registered workspace/);
  await assert.rejects(f.publish('apply', { version: '1.0.0' }), /Unsupported/);
  await assert.rejects(f.publish('saveProfile', { title: 'T', description: 'D', usesSystemAI: 'false' }), /Unsupported/);
  await assert.rejects(f.publish('apply', { silent: true }), /Unsupported/);
  f.host.projects.readProjectDeclaration = async () => { f.connection.accessToken = 'changed'; return f.manifest; };
  await assert.rejects(f.publish('apply'), /account changed/);
  f.host.projects.readProjectDeclaration = async () => { f.host.vscode.workspace.isTrusted = false; return f.manifest; };
  await assert.rejects(f.publish('apply'), /Trust/);
  assert.equal(f.confirmations.length, 0);
  assert.equal(requests.mock.callCount(), 0);
});

test('a Store installation from another server is never looked up or updated on this server', async t => {
  const f = await fixture(t);
  await writeFile(f.filename, JSON.stringify({ ...f.manifest, storeInstall: { entryId, origin: 'https://other.example', releaseId: randomUUID() } }));
  const requests = t.mock.method(globalThis, 'fetch', () => assert.fail('cross-server request'));
  await assert.rejects(f.call('status', { projectDir: 'source' }), /different Store/);
  await assert.rejects(f.call('update', { projectDir: 'source', entryId }), /different Store/);
  await assert.rejects(f.publish('apply'), /unavailable/);
  assert.equal(requests.mock.callCount(), 0);
});

test('Store catalog supports signed-out browsing, then imports and updates only the chosen instance', async t => {
  const f = await fixture(t);
  const releases = ['1.0.0', '1.1.0'].map(version => {
    const bytes = Buffer.from(JSON.stringify({ ...f.manifest, version }));
    return { id: randomUUID(), version, bytes, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  let downloads = 0, technical = 0, enabled = true, version = '1.0.0';
  const prefix = `/api/store/entries/${entryId}`;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { origin: server, pathname, searchParams } = new URL(url);
    assert.equal(server, origin);
    assert.equal(options.redirect, 'error');
    if (pathname === '/api/store/entries') {
      assert.equal(options.headers, undefined);
      assert.equal(searchParams.get('q'), 'notes & plans');
      assert.equal(searchParams.get('type'), 'bot');
      return data({ items: [listing], page: 1, pageSize: 12, total: 1 });
    }
    if (pathname === prefix) return data({ ...listing, version, downloadsEnabled: enabled });
    assert.equal(options.headers.Authorization, 'Bearer fixture-only');
    if (pathname === `${prefix}/technical`) {
      technical++;
      return data({ releases: releases.map(({ bytes, ...rest }) => rest) });
    }
    const release = releases.find(item => pathname === `${prefix}/releases/${item.id}/download`);
    assert.ok(release);
    downloads++;
    return new Response(release.bytes);
  });
  const connection = f.connection;
  f.connection = undefined;
  const search = await f.call('search', { query: 'notes & plans', type: 'bot' }, 'read-only');
  assert.equal(search.items[0].entryId, entryId);
  const details = () => f.call('get', { entryId }, 'read-only');
  assert.equal((await details()).signedIn, false);
  assert.equal(technical, 0);
  await assert.rejects(f.call('download', { entryId }), /Sign in/);
  f.connection = connection;
  assert.equal((await details()).releases.length, 2);
  f.confirm = () => undefined;
  assert.equal((await f.call('download', { entryId })).status, 'cancelled');
  assert.equal(downloads, 0);
  assert.deepEqual(f.workbench, []);
  f.confirm = button => button;
  const first = await f.call('download', { entryId, version: '1.0.0', parentDir: '.' });
  const second = await f.call('download', { entryId });
  assert.equal(first.status, 'installed');
  assert.equal(path.dirname(first.projectDir), f.workdir);
  assert.notEqual(second.projectId, first.projectId);
  const update = () => f.call('update', { entryId, projectDir: first.projectDir });
  assert.equal((await update()).status, 'noUpdate');
  assert.equal(downloads, 2);
  version = '1.1.0';
  const outside = path.join(f.root, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'steamharness.json'), await readFile(path.join(first.projectDir, 'steamharness.json')));
  f.installations = [outside, first.projectDir, second.projectDir];
  const result = await details();
  assert.deepEqual(result.installations.map(item => item.projectDir), [first.projectDir, second.projectDir]);
  assert.equal(result.installations[0].updateAvailable, true);
  assert.ok(!JSON.stringify(result).includes('fixture-only'));
  await assert.rejects(f.call('update', { entryId: randomUUID(), projectDir: first.projectDir }), /Unsupported/);
  await assert.rejects(f.call('update', { entryId, projectDir: f.projectDir }), /Unsupported/);
  enabled = false;
  await assert.rejects(update(), /paused downloads/);
  enabled = true;
  const status = project => f.call('status', { projectDir: project.projectDir });
  f.confirm = () => undefined;
  assert.equal((await update()).status, 'cancelled');
  assert.equal((await status(first)).version, '1.0.0');
  f.confirm = button => button;
  f.host.projects.prepareDownloadedProject = async () => { throw new Error('sensitive subprocess output'); };
  await assert.rejects(update(), /Store operation failed/);
  assert.equal((await status(first)).version, '1.0.0');
  f.host.projects.prepareDownloadedProject = async () => {};
  const updated = await update();
  assert.equal(updated.status, 'updated');
  assert.equal(updated.projectId, first.projectId);
  assert.equal((await status(first)).version, '1.1.0');
  assert.equal((await status(second)).version, '1.0.0');
  assert.equal(f.registered.length, 3);
  assert.equal(f.workbench.length, 2, 'updating a project does not silently rejoin it');
  assert.ok(f.workbench.every(([owner, uri, reveal]) => owner === null && uri.startsWith('file:') && !reveal));
  assert.notEqual(f.workbench[0][1], f.workbench[1][1]);
  assert.equal(f.registered.at(-1).releaseId, releases[1].id);
});

test('aborting a silent Assistant request before registration prevents a late application', async t => {
  const f = await fixture(t);
  const request = new AbortController();
  f.host.projects.readProjectDeclaration = async () => { request.abort(); return f.manifest; };
  const requests = t.mock.method(globalThis, 'fetch', () => assert.fail('no operation after cancellation'));
  await assert.rejects(f.call('publish', { projectDir: f.projectDir, action: 'apply' }, 'auto', request.signal), { name: 'AbortError' });
  assert.equal(requests.mock.callCount(), 0);
});
