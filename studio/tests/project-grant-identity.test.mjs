import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const bundle = await build({ stdin: {
  contents: "export * from './project-grant-identity-node'; export * from './project-grants'; export {DEVELOPER_ASSISTANT_PROJECT_ID} from './assistant-workspace';",
  resolveDir: fileURLToPath(new URL('../extensions/studio-workstation/src/', import.meta.url)),
}, bundle: true, write: false, platform: 'node', format: 'cjs' });
const volume = 'B20674F7-1306-4767-A120-7E2F09AE1250';
const folder = { id: 'bot-id', directory: '/work/folder' };
const digest = value => createHash('sha256').update(value).digest('hex');

// Recreate the host (including its volume cache) for each boot. Simulate only
// filesystem observations and macOS utilities, keeping the real key and grant code.
function boot(dev, { uuid = volume, birth = 100n, inode = 1n, platform = 'darwin' } = {}) {
  let calls = 0;
  const device = { ino: 71n, ctimeNs: 120n, rdev: dev, isBlockDevice: () => true };
  const execFile = Object.assign(() => assert.fail(), {
    [promisify.custom]: async (program, args, options) => {
      assert.ok(options.timeout > 0);
      if (program === '/usr/bin/stat') {
        assert.deepEqual(args.slice(0, 2), ['-f', '%Sd']);
        return { stdout: 'disk3s5\n' };
      }
      assert.equal(program, '/usr/sbin/diskutil');
      assert.deepEqual(args, ['info', '-plist', '/dev/disk3s5']);
      calls++;
      return { stdout: `<plist><dict><key>VolumeUUID</key>\n<string>${uuid}</string></dict></plist>` };
    },
  });
  const mod = { exports: {} };
  const fs = {
    realpath: async directory => directory,
    lstat: async file => file === '/dev/disk3s5' ? device : { isFile: () => true },
    readFile: async file => JSON.stringify(file.startsWith('/builds/') ? {
      id: mod.exports.DEVELOPER_ASSISTANT_PROJECT_ID, distribution: { kind: 'release' },
    } : { id: 'app' }),
    stat: async directory => ({
      dev, ino: directory === folder.directory ? 23n : inode, birthtimeNs: birth, isDirectory: () => true,
    }),
  };
  Function('module', 'require', 'process', bundle.outputFiles[0].text)(mod, key => {
    if (key === 'node:fs/promises') return fs;
    if (key === 'node:child_process') return { execFile };
    if (key === 'node:path') return path.posix;
    return require(key);
  }, { platform });
  const { permissionTarget, DEVELOPER_ASSISTANT_PROJECT_ID, ProjectGrants } = mod.exports;
  return {
    local: (instance, directory = '/app') => permissionTarget(directory, 'app', 'Notes', instance),
    assistant: (build, instance = folder, verify = async () => true) =>
      permissionTarget('/builds/' + build, DEVELOPER_ASSISTANT_PROJECT_ID, 'Helper', instance, undefined, verify),
    remount(nextUuid = uuid) { device.ctimeNs++; uuid = nextUuid; },
    get lookups() { return calls; },
    open(storage, { owner = 'owner', choice, lock } = {}) {
      const prompts = [];
      const grants = new ProjectGrants(storage, () => owner, digest, { showWarningMessage: async (...args) => {
        prompts.push(args);
        return choice;
      } }, () => {}, lock);
      const session = new AbortController();
      return {
        grants, prompts, session,
        ask: (target, capability = 'system', interactive = false) => grants.allows(target, capability, interactive, session.signal),
      };
    },
  };
}

function disk(rows = []) {
  let data = JSON.stringify(rows), writes = 0;
  return {
    get: async () => data, store: async (_key, value) => { data = value; writes++; },
    get writes() { return writes; }, get rows() { return JSON.parse(data); },
    onDidChange: () => ({ dispose() {} }),
  };
}

function legacyGrant(dev, capability = 'system') {
  const source = JSON.stringify([['local', dev + ':1', true, 'app', 'source', null], ['bot-id', '/work/folder', dev + ':23']]);
  return { id: digest(JSON.stringify(['owner', 'app', source, '/app', capability])), owner: 'owner',
    name: 'Old name', directory: '/app', capability };
}

test('a reboot can renumber both project and Bot volumes without repeating permanent consent', async () => {
  const storage = disk(), initial = boot(11n), restarted = boot(18n, { uuid: volume.toLowerCase() });
  const original = initial.open(storage, { choice: 'Always allow' });
  for (const instance of [undefined, folder]) {
    assert.ok(await original.ask(await initial.local(instance), 'system', true));
  }
  original.grants.dispose();
  const next = restarted.open(storage, { choice: 'Deny' });
  for (const instance of [undefined, folder]) {
    const target = await restarted.local(instance);
    assert.ok(await next.ask(target, 'system', true));
    for (const capability of ['background', 'custom', 'account']) assert.equal(await next.ask(target, capability), false);
  }
  assert.equal(next.prompts.length, 0);
  assert.equal(restarted.lookups, 1);
  assert.equal(storage.writes, 2);
  assert.equal(await restarted.open(storage, { owner: 'other' }).ask(await restarted.local(folder)), false);
  for (const changed of [boot(18n, { uuid: '12345678-1234-1234-1234-1234567890AB' }), boot(18n, { birth: 101n }),
    boot(18n, { inode: 2n }), boot(18n, { uuid: '' })]) {
    assert.equal(await next.ask(await changed.local(folder)), false);
  }
  assert.equal(await next.ask(await restarted.local(folder, '/moved')), false);
  assert.equal(await next.ask(await restarted.local({ ...folder, id: 'different' })), false);
  assert.equal(await next.ask(await restarted.local({ ...folder, directory: '/other' })), false);
  restarted.remount();
  assert.ok(await next.ask(await restarted.local(folder)), 'the same volume can be remounted');
  assert.equal(restarted.lookups, 2);
  restarted.remount('12345678-1234-1234-1234-1234567890AB');
  assert.equal(await next.ask(await restarted.local(folder)), false, 'an unplugged device cannot use its cached UUID');
});

test('only the verified folder assistant follows a new build, still bound to its own work folder', async () => {
  const storage = disk(), before = boot(11n), after = boot(17n, { inode: 27n });
  const first = before.open(storage, { choice: 'Always allow' });
  const old = await before.assistant('v1');
  assert.equal(await first.ask(old, 'system', true), true);
  assert.equal(first.prompts.length, 1);
  assert.ok(first.prompts[0][1].detail.startsWith(folder.directory + '\n'));
  const app = after.open(storage);
  const current = await after.assistant('v2');
  assert.notEqual(old.legacy.directory, current.legacy.directory);
  assert.ok(await app.ask(current));
  assert.equal(await app.ask(await after.assistant('v2', folder, async () => false)), false);
  assert.equal(await app.ask(await after.assistant('v2', { ...folder, id: 'clone' })), false);
  assert.equal(await app.ask(await after.assistant('v2', { ...folder, directory: '/other' })), false);
  assert.equal(await app.ask(await boot(17n, { birth: 999n }).assistant('v2')), false);
  assert.equal(await app.ask(current, 'background'), false);
  await app.grants.revoke((await app.grants.list())[0].id);
  assert.equal(await first.ask(old), false);
});

test('the original assistant grant must match its build and instance before it can follow an upgrade', async () => {
  const host = boot(11n);
  const app = await host.assistant('v1');
  const source = JSON.stringify([['local', '11:1', true, app.id, 'release', null], [folder.id, folder.directory, '11:23']]);
  const saved = { id: digest(JSON.stringify(['owner', app.id, source, '/builds/v1', 'system'])), owner: 'owner',
    name: app.name, directory: '/builds/v1', capability: 'system' };
  const storage = disk([saved]);
  const first = host.open(storage);
  assert.equal(await first.ask(await host.assistant('v2')), false);
  assert.equal(await first.ask(await host.assistant('v1', { ...folder, id: 'other' })), false);
  assert.equal(storage.writes, 0);
  assert.ok(await first.ask(app));
  assert.equal(storage.rows[0].directory, folder.directory);
  const next = boot(22n, { inode: 99n });
  assert.ok(await next.open(storage).ask(await next.assistant('v2')));
  assert.equal(storage.writes, 1);
});

test('exact legacy migration is scoped and cannot revive a revoked grant when an earlier device number returns', async () => {
  const old = legacyGrant(12), current = legacyGrant(19);
  const storage = disk([old, current]);
  const host = boot(19n), app = host.open(storage), target = await host.local(folder);
  assert.equal(await app.ask(await host.local({ ...folder, id: 'clone' })), false);
  assert.equal(await app.ask(target, 'custom'), false);
  assert.equal(await host.open(storage, { owner: 'other' }).ask(target), false);
  assert.equal(await host.open(storage).ask(await boot(23n).local(folder)), false, 'name and path are insufficient');
  assert.equal(storage.writes, 0);
  assert.ok(await app.ask(target));
  assert.equal(app.prompts.length, 0);
  assert.equal(storage.writes, 1);
  assert.deepEqual(storage.rows[0], old);
  assert.equal(storage.rows[1].name, 'Notes');
  const restart = boot(12n), reopened = restart.open(storage);
  const prior = await restart.local(folder);
  assert.ok(await reopened.ask(prior));
  await app.grants.revoke(current.id); // page opened before the migration
  assert.deepEqual((await reopened.grants.list()).map(row => row.id), [old.id]);
  assert.equal(await reopened.ask(prior), false);
  const once = restart.open(storage, { choice: 'Allow once' });
  assert.ok(await once.ask(prior, 'system', true));
  once.session.abort();
  assert.equal(await restart.open(storage).ask(prior), false);
  assert.ok(await restart.open(storage, { choice: 'Always allow' }).ask(prior, 'system', true));
  assert.ok(await host.open(storage).ask(target));
  assert.equal(storage.rows.length, 1);
});

test('a missing or invalid volume identity cannot resurrect an old permission', async () => {
  for (const uuid of ['', 'not-a-volume', '00000000-0000-0000-0000-000000000000']) {
    const host = boot(11n, { uuid });
    const storage = disk([legacyGrant(11)]);
    const app = host.open(storage, { choice: 'Always allow' });
    const target = await host.local(folder);
    assert.equal(await app.ask(target), false);
    assert.equal(storage.writes, 0);
    assert.ok(await app.ask(target, 'system', true));
    assert.ok(await host.open(storage).ask(target));
    assert.equal(await app.ask(await boot(12n, { uuid }).local(folder)), false);
  }
});

test('a revoked or cancelled legacy grant cannot be saved during a delayed migration', async () => {
  const host = boot(11n), target = await host.local(folder), old = legacyGrant(11);
  for (const mode of ['revoked', 'cancelled', 'reset']) {
    const storage = disk([old]);
    const app = host.open(storage, { lock: async run => {
      if (mode === 'revoked') await host.open(storage).grants.revoke(old.id);
      if (mode === 'cancelled') app.session.abort();
      if (mode === 'reset') app.grants.reset();
      return run();
    } });
    assert.equal(await app.ask(target, 'system', true), false);
    assert.equal(app.prompts.length, 0);
    assert.deepEqual(storage.rows, mode === 'revoked' ? [] : [old]);
  }
});

test('Windows and Linux keep existing device scoping without invoking macOS utilities', async () => {
  for (const platform of ['win32', 'linux']) {
    const host = boot(11n, { platform }), storage = disk([legacyGrant(11)]);
    const app = host.open(storage);
    assert.ok(await app.ask(await host.local(folder)));
    assert.equal(storage.writes, 0);
    assert.equal(host.lookups, 0);
    assert.equal(await app.ask(await boot(15n, { platform }).local(folder)), false);
  }
});
