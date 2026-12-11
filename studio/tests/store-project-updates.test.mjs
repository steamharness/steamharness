import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStoreUpdateDetector, registerStoreProjectUpdates } from '../extensions/studio-workstation/src/store-project-updates.mts';

const entryId = '11111111-1111-4111-8111-111111111111';
const origin = 'https://store-server.example';

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-store-updates-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const write = (version, installation = { origin, entryId }) => writeFile(path.join(directory, 'steamharness.json'), JSON.stringify({ version, storeInstall: installation }));
  return { directory, write };
}

test('Store update detection reads the installed binding, compares numerically and reuses catalog lookups', async t => {
  const { directory, write } = await fixture(t);
  await write('1.9.0');
  let calls = 0;
  const detect = createStoreUpdateDetector(() => origin, async (url, options) => {
    assert.equal(url.href, `${origin}/api/store/entries/${entryId}`);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    calls++;
    return Response.json({ errCode: 0, data: { id: entryId, version: '1.10.0' } });
  });
  assert.deepEqual(await Promise.all([detect(directory), detect(directory)]), ['1.10.0','1.10.0']);
  await write('1.10.0');
  assert.equal(await detect(directory), undefined);
  await write('1.11.0');
  assert.equal(await detect(directory), undefined);
  await write('1.0.0', { origin: 'https://other.example', entryId });
  assert.equal(await detect(directory), undefined);
  assert.equal(calls, 1);
});

test('Store update detection hides paused versions and disregards catalog responses from a previous server', async t => {
  const { directory, write } = await fixture(t);
  await write('1.0.0');
  const paused = createStoreUpdateDetector(() => origin, async () => Response.json({ errCode: 0,
    data: { id: entryId, version: '1.0.1', downloadsEnabled: false } }));
  assert.equal(await paused(directory), undefined);
  let server = origin;
  const changed = createStoreUpdateDetector(() => server, async () => {
    server = 'https://other.example';
    return Response.json({ errCode: 0, data: { id: entryId, version: '1.0.1' } });
  });
  assert.equal(await changed(directory), undefined);
});

test('Store upgrades publish progress and wait for a separate install action', async () => {
  const commands = new Map();
  const published = [];
  const target = { uri: 'file:///project', waitForInstall: true };
  let attempts = 0;
  const controller = new AbortController();
  registerStoreProjectUpdates({
    getServer: () => origin,
    directory: input => input?.uri === target.uri ? '/project' : undefined,
    signedIn: () => true,
    signIn: async () => assert.fail('Should already be signed in'),
    upgrade: async (_directory, { report, waitForInstall }) => {
      attempts++;
      report('ready', '1.0.1');
      await waitForInstall(controller.signal);
      report('confirming', '1.0.1');
      report('installing', '1.0.1');
      return true;
    },
    warn: error => assert.fail(error),
    publish: (_target, status) => published.push(status?.phase ?? null),
    register: (name, run) => commands.set(name, run),
  });
  const status = commands.get('studio.internalGetStoreProjectUpgradeStatus');
  const upgrade = commands.get('studio.upgradeStoreInstallation');
  const operation = upgrade(target);
  assert.deepEqual(status(target), { phase: 'ready', version: '1.0.1' });
  assert.equal(await upgrade(target), false);
  assert.equal(await upgrade({ uri: 'file:///other', install: true }), false);
  assert.equal(attempts, 1);
  assert.deepEqual(published, ['downloading', 'ready']);
  await upgrade({ ...target, install: true });
  assert.equal(await operation, true);
  assert.deepEqual(published, ['downloading', 'ready', 'confirming', 'installing', null]);
  assert.equal(status(target), undefined);
});
