import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildStudioNode } from '../scripts/node-extension-build.mjs';

const cliEntry = path.resolve(process.env.STUDIO_WORKSPACE_CLI || fileURLToPath(new URL('../../cli/dist/index.js', import.meta.url)));
const file = fsPath => ({ fsPath, scheme: 'file', toString: () => pathToFileURL(fsPath).href });
const require = createRequire(import.meta.url);
const { outputFiles } = await buildStudioNode({
  stdin: { resolveDir: path.resolve('extensions/studio-workstation/src'), loader: 'ts', contents: `
    export { runWorkspaceTransfer } from './steamharness-server-projects-node';
    export { registerStorePublisher } from './services/store-publish';
    export { createStoreInstaller } from './services/store-install';
    export { registerNotifications } from './notification-service-node';
    export { LocalNotifications } from './notification-store';
  ` },
  bundle: true, format: 'cjs', write: false, external: ['vscode'],
});

// Studio owns publication and download. The CLI only packs the project root.
for (const type of ['workflow', 'bot', 'kanban']) {
  test(`built CLI and Studio publish, install and notify for a ${type} project`, async t => {
    if (!process.env.STUDIO_WORKSPACE_CLI) {
      try { await readFile(cliEntry); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return t.skip('Build the CLI to exercise its packaged pack entrypoint.');
      }
    }
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'studio-store-transfer-')));
    const source = path.join(root, 'source'), parentDir = path.join(root, 'downloads');
    const entryId = randomUUID(), releaseId = randomUUID(), projectId = randomUUID(), version = '1.2.3';
    const controller = new AbortController(), scope = { signal: controller.signal, check: () => controller.signal.throwIfAborted() };
    const label = `${type}-sample`, owner = 'owner', accountToken = randomUUID();
    const requests = [], subscriptions = [], commands = new Map(), history = [];
    const inbox = { owner, runs: path.join(root, 'runs') };
    const project = '/api/store/projects/' + entryId, entry = '/api/store/entries/' + entryId;
    let archive, corrupt = false;
    const server = createServer(async (req, res) => {
      requests.push([req.method, req.url, req.headers.authorization]);
      const json = data => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ errCode: 0, data })); };
      if (req.headers.authorization !== 'Bearer ' + accountToken) { res.writeHead(401).end(); return; }
      if (req.url === project + '?pageSize=1') return json({ entryId, listed: false, canPublish: true, latestRevision: null, latestCode: null });
      if (req.url === project + '/code?version=' + version && req.method === 'POST' && req.headers['content-type'] === 'application/gzip') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        archive = Buffer.concat(chunks);
        return json({ id: releaseId });
      }
      if (req.url === entry) return json({ id: entryId, title: label, version });
      if (archive && req.url === entry + '/technical') {
        return json({ releases: [{ id: releaseId, version, size: archive.length, sha256: createHash('sha256').update(archive).digest('hex') }] });
      }
      if (archive && req.url === entry + '/releases/' + releaseId + '/download') {
        const bytes = Buffer.from(archive);
        if (corrupt) bytes[0] ^= 1;
        res.end(bytes);
        return;
      }
      res.writeHead(404).end();
    });
    t.after(async () => {
      controller.abort();
      for (const disposable of subscriptions) disposable.dispose();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const serverUrl = 'http://127.0.0.1:' + server.address().port;
    const connection = { serverUrl, accessToken: accountToken };
    const manifest = { id: projectId, name: label, version, defaultEntry: 'main', store: { origin: serverUrl, entryId },
      entries: [{ entryId: 'main', type, name: 'Main', root: '.', entry: type === 'kanban' ? 'index.html' : 'index.ts' }] };
    const pkg = { name: label, version, scripts: { postinstall: 'node -e "throw new Error()"' } };
    await mkdir(source); await mkdir(parentDir);
    await writeFile(path.join(source, 'steamharness.json'), JSON.stringify(manifest));
    await writeFile(path.join(source, 'package.json'), JSON.stringify(pkg));
    await writeFile(path.join(source, 'index.ts'), "throw new Error('Source must not execute');\n");
    if (type === 'kanban') await writeFile(path.join(source, 'index.html'), '<!doctype html><title>Sample</title>');
    await writeFile(path.join(source, 'image.bin'), Buffer.from([0, 1, 255]));
    await writeFile(path.join(source, '.steamharnessignore'), 'node_modules\n');

    const account = {
      getConnection: () => connection, getAccountScopeKey: () => owner, workspace: () => inbox,
      onDidChange: () => ({ dispose() {} }), waitForWorkspaceAccount: async () => {},
    };
    const vscode = {
      UIKind: { Web: 2 }, env: { language: 'en', uiKind: 1 }, Uri: { file },
      window: { showWarningMessage: async (_message, _options, accept) => accept },
      workspace: { isTrusted: true, workspaceFolders: [] },
      commands: {
        registerCommand(name, handler) { commands.set(name, handler); return { dispose() { commands.delete(name); } }; },
        async executeCommand(name, ...args) {
          if (name === 'studio.internalEditWorkspaceHistory') { history.push(args); return true; }
          if (name === 'studio.internalAddToWorkbench') return true;
          if (name !== 'studio.internalProjectTransfer') return;
          const [{ scope, id, kind: operation, stage, title, version }] = args;
          if (!['complete', 'failed', 'cancelled'].includes(stage)) return;
          // Deliver the same terminal event twice, as when the launchpad reconnects.
          for (let i = 0; i < 2; i++) await commands.get('studio.internalNotifications')(scope,
            { kind: 'transfer', id, title, version, stage, operation });
        },
      },
    };
    const module = { exports: {} };
    new Function('require', 'module', 'exports', outputFiles[0].text)(name => name === 'vscode' ? vscode : require(name), module, module.exports);
    const { runWorkspaceTransfer, registerStorePublisher, createStoreInstaller, registerNotifications, LocalNotifications } = module.exports;
    const projects = {
      async packProject(directory, output, signal) {
        const options = { cliEntry, nodePath: process.execPath, runtimeDirectory: root, connection, signal };
        const packed = await runWorkspaceTransfer(options, ['pack', projectId, '--layout', 'project', '--path', directory, '--output', output], root);
        assert.equal(packed, output);
      },
      async prepareDownloadedProject() {},
    };
    const host = { account, vscode, projects, context: { subscriptions } };
    registerNotifications(host.context, account);
    const publish = registerStorePublisher(host), installer = createStoreInstaller(host);
    subscriptions.push(installer);
    const review = await publish(source, { action: 'submitCode', version }, scope);
    assert.equal(review.status, 'pending');
    assert.equal(review.revisionId, releaseId);
    assert.ok(archive.length);
    const install = () => installer.transferForAssistant(entryId, { ...scope, version, parentDir });
    const first = await install(), second = await install();
    assert.notEqual(first.projectDir, second.projectDir);
    assert.notEqual(first.projectId, second.projectId);
    for (const { projectDir, projectId: localId } of [first, second]) {
      assert.notEqual(localId, projectId);
      const saved = JSON.parse(await readFile(path.join(projectDir, 'steamharness.json')));
      assert.equal(saved.id, localId);
      assert.equal(saved.store, undefined);
      assert.deepEqual(saved.storeInstall, { origin: serverUrl, entryId, releaseId });
      assert.deepEqual(saved.entries, manifest.entries);
      assert.deepEqual(JSON.parse(await readFile(path.join(projectDir, 'package.json'))), pkg);
      assert.deepEqual(await readFile(path.join(projectDir, 'image.bin')), Buffer.from([0, 1, 255]));
      assert.match(await readFile(path.join(projectDir, 'index.ts'), 'utf8'), /Source must not execute/);
    }
    assert.equal(history.length, 2);
    const notices = new LocalNotifications(inbox.runs);
    // Both copies exist in history. The repeated callbacks for each transfer contribute only once.
    assert.equal(notices.summary().unread, 1);
    const installs = notices.page({ filter: 'unread' }).items;
    assert.deepEqual(installs.map(n => n.kind), ['install']);
    assert.equal(installs[0].title, 'Installation completed × 2');
    assert.deepEqual(installs[0].target, { type: 'download' });
    corrupt = true;
    await assert.rejects(install(), error => error.code === 'integrityFailed');
    assert.equal((await readdir(parentDir)).length, 2);
    assert.equal(notices.summary().unread, 2);
    assert.equal(notices.summary().latest.kind, 'transferFailed');
    assert.equal(notices.summary().latest.title, 'Download or installation failed');
    assert.equal(notices.summary().latest.target.type, 'download');
    assert.ok(!JSON.stringify(notices.page({})).includes(accountToken));
    assert.ok(requests.every(([,url,auth]) => url.startsWith('/api/store/') && auth === 'Bearer ' + accountToken));
  });
}
