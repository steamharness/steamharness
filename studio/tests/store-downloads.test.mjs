import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createStoreInstaller } from '../extensions/studio-workstation/src/store-install.mts';
import { registerStoreProjectUpdates } from '../extensions/studio-workstation/src/store-project-updates.mts';

const origin = 'https://store.example';
const file = fsPath => ({ fsPath, scheme: 'file', toString: () => pathToFileURL(fsPath).href });

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'studio-downloads-'));
  const directory = path.join(root, 'project'), filename = path.join(directory, 'steamharness.json');
  const target = { uri: file(directory).toString(), waitForInstall: true };
  const entryId = randomUUID(), version = '1.1.0';
  const manifest = { id: randomUUID(), version: '1.0.0', storeInstall: { origin, entryId } };
  await mkdir(directory);
  await writeFile(filename, JSON.stringify(manifest));
  const bytes = Buffer.from(JSON.stringify({ id: randomUUID(), name: 'Notes', version, defaultEntry: 'main', entries: [{entryId:'main'}] }));
  const release = { version, id: randomUUID(), size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const saved = path.join(root, 'notes.tar.gz');
  const f = { events: [], phases: [], requests: [], confirmations: 0, opens: 0, saved, bytes, release, entryId, manifest,
    scope: 'owner', read: async () => JSON.parse(await readFile(filename, 'utf8')) };
  t.mock.method(globalThis, 'fetch', async url => {
    const base = origin + '/api/store/entries/' + entryId;
    const data = value => Response.json({ errCode: 0, data: value });
    if (url === base) return data({id: entryId, title: 'Notes', version});
    if (url === base + '/technical') return data({ access: f.access, releases: [release] });
    assert.equal(url, base + '/releases/' + release.id + '/download');
    f.requests.push(url);
    return new Response(bytes);
  });
  const commands = new Map();
  const host = {
    account: { getConnection: () => ({serverUrl:origin, accessToken:'test-only'}), getAccountScopeKey: () => f.scope },
    projects: { async prepareDownloadedProject() {} },
    vscode: { env: { language: 'en' }, Uri: {file},
      window: {
        showSaveDialog: async () => file(saved),
        async showWarningMessage(message, options, accept) {
          assert.equal(options.modal, true);
          assert.equal(accept, 'Close and Install');
          f.confirmations++;
          return accept;
        },
      },
      commands: { async executeCommand(command, ...args) {
        if (command === 'studio.internalProjectTransfer') {
          const [progress, reveal] = args;
          f.events.push({ ...progress, reveal });
          if (progress.stage === 'ready') f.ready.resolve(progress);
          return true;
        }
        if (command === 'studio.internalHoldProjectReplacement') return {dispose() {}};
        if (command === 'studio.internalEditWorkspaceHistory') return true;
        if (command === 'studio.internalAddToWorkbench') { f.opens++; return true; }
        return commands.get(command)(...args);
      } },
    },
  };
  const install = createStoreInstaller(host, data => [{type:'file', path:'steamharness.json', data}]);
  t.after(async () => { install.dispose(); await rm(root, { recursive: true, force: true }); });
  registerStoreProjectUpdates({
    getServer: () => origin, directory: input => input.uri === target.uri ? directory : undefined, signedIn: () => true,
    upgrade: install.upgrade, publish: (_target, status) => f.phases.push(status?.phase ?? null),
    warn: error => assert.fail(error), register: (id, handler) => commands.set(id, handler),
  });
  f.ready = Promise.withResolvers();
  return Object.assign(f, { install, start: () => commands.get('studio.upgradeStoreInstallation')(target) });
}

test('Downloads can cancel, retry, confirm and open the same update without stealing navigation', {timeout:10000}, async t => {
  const f = await fixture(t);
  const first = f.start();
  const {id, scope} = await f.ready.promise;
  assert.deepEqual(await f.read(), f.manifest);
  await f.install.control(id, 'other', 'install');
  assert.equal(f.confirmations, 0);
  await f.install.control(id, scope, 'cancel');
  assert.equal(await first, false);
  assert.equal(f.events.at(-1).stage, 'cancelled');
  assert.deepEqual(await f.read(), f.manifest);
  f.ready = Promise.withResolvers();
  const retry = f.install.control(id, scope, 'retry');
  assert.equal((await f.ready.promise).id, id);
  assert.equal(f.confirmations, 0);
  assert.equal(await f.start(), false, 'retry still participates in the per-installation lock');
  await f.install.control(id, scope, 'install');
  await retry;
  assert.equal(f.confirmations, 1);
  assert.equal(f.requests.length, 2);
  assert.equal(f.opens, 0);
  assert.ok(f.events.every(event => !event.reveal && event.kind === 'update' && event.id === id));
  assert.deepEqual(f.events.slice(-5).map(event => event.stage), ['ready','confirming','installing','preparing','complete']);
  assert.deepEqual(f.phases.slice(-4), ['ready','confirming','installing',null]);
  assert.equal((await f.read()).version, f.release.version);
  assert.equal((await f.read()).id, f.manifest.id);
  await f.install.control(id, scope, 'open');
  await f.install.control(id, scope, 'dismiss');
  await f.install.control(id, scope, 'open');
  assert.equal(f.opens, 1);
});

test('an unpaid item cannot be saved or imported even if an old release is known', async t => {
  const f = await fixture(t);
  f.access = 'required';
  for (const action of [f.install.savePackage, f.install]) {
    await assert.rejects(action(f.entryId, f.release.id), { status: 402, code: 'purchaseRequired' });
  }
  assert.equal(f.requests.length, 0);
  assert.equal(f.confirmations, 0);
  assert.equal(f.opens, 0);
  f.access = 'purchased';
  assert.equal(await f.install.savePackage(f.entryId, f.release.id), true);
  assert.deepEqual(await readFile(f.saved), f.bytes);
});

test('saving a package reports real bytes and never offers to open an uninstalled project', async t => {
  const f = await fixture(t);
  assert.equal(await f.install.savePackage(f.entryId, f.release.id), true);
  assert.deepEqual(await readFile(f.saved), f.bytes);
  assert.deepEqual(f.events.map(event => event.stage), ['downloading','downloading','verifying','complete']);
  assert.equal(f.events[1].received, f.bytes.length);
  assert.ok(f.events.every(event => !event.reveal && event.kind === 'package' && event.total === f.bytes.length));
  assert.equal(f.events.at(-1).controllable, false);
  assert.deepEqual(await f.read(), f.manifest);
});
