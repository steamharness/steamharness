import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: ['extensions/studio-workstation/src/notification-service-node.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['vscode'],
  write: false,
});
const require = createRequire(import.meta.url);

async function sync({ permission, platform = 'macos', focused = false, enabled = true, web = false, signOut = false, shown = true }) {
  const commands = new Map(),
    receipts = [],
    alerts = [],
    subscriptions = [];
  const wait = Promise.withResolvers();
  const row = {
    id: 'approval',
    title: 'Review',
    detail: 'Approved',
    origin: 'online',
    category: 'store',
    level: 'important',
    time: Date.now(),
    version: 1,
    read: false,
    archived: false,
  };
  const vscode = {
    UIKind: { Web: 2 },
    env: { language: 'en', uiKind: web ? 2 : 1 },
    window: { state: { focused } },
    workspace: { getConfiguration: () => ({ get: () => enabled }) },
    commands: {
      registerCommand(name, handler) {
        commands.set(name, handler);
        return {
          dispose() {
            commands.delete(name);
          },
        };
      },
      async executeCommand(name, value) {
        if (name === 'studio.internalGetDesktopNotificationStatus') return { permission, platform };
        if (name === 'studio.internalPostDesktopNotification') {
          alerts.push(value.id);
          return shown;
        }
        if (name === 'studio.internalChatNotifications') return [];
      },
    },
  };
  let owner = 'alice',
    change;
  const account = {
    getConnection: () => owner && { serverUrl: 'https://account.example.test', accessToken: 'fixture' },
    getAccountScopeKey: () => owner,
    workspace: () => undefined,
    waitForWorkspaceAccount: async () => {},
    onDidChange(listener) {
      change = listener;
      return { dispose() {} };
    },
  };
  const module = { exports: {} };
  runInNewContext(outputFiles[0].text, {
    module,
    exports: module.exports,
    AbortController,
    AbortSignal,
    URL,
    URLSearchParams,
    TextDecoder,
    process,
    require: (id) =>
      id === 'vscode' ? vscode : id === 'node:timers/promises' ? { setTimeout: () => wait.promise } : require(id),
    fetch: async (url, init) => {
      const route = new URL(url).pathname.slice('/api/notifications'.length);
      const response = (data) => Response.json({ errCode: 0, data });
      if (route === '/stream')
        return new Promise((_, reject) =>
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }),
        );
      if (route === '/summary') return response({ unread: 1, version: 1, latest: row, counts: { store: 1 } });
      if (route === '/preferences') return response({ zone: 'UTC', locale: 'en', disabled: {} });
      if (!route) return response({ items: [row], version: 1 });
      if (route === '/receipt') {
        const { active, ids, reserve, reservation } = JSON.parse(init.body);
        receipts.push(reserve ? 'reserve' : reservation ? 'confirmed' : active);
        return response({ claimed: active ? ids : [], ...(reserve && { reservation: 'reserved' }) });
      }
      throw new Error(route);
    },
  });
  module.exports.registerNotifications({ subscriptions }, account);
  try {
    const state = await commands.get('studio.internalNotifications')(owner, { kind: 'summary' });
    assert.equal(state.unread, 1);
    if (signOut) {
      owner = undefined;
      change();
    }
    wait.resolve();
    await setImmediate();
    return { receipts, alerts };
  } finally {
    for (const subscription of subscriptions) subscription.dispose();
  }
}

test('a resident launchpad leaves Web Push available when native alerts cannot be displayed', async () => {
  for (const options of [
    { permission: 'denied' },
    { permission: 'not-determined' },
    { permission: 'unknown' },
    { platform: 'windows', permission: 'unsupported' },
    { enabled: false },
    { web: true },
    { permission: 'granted', signOut: true },
  ]) {
    assert.deepEqual(await sync(options), { receipts: [false], alerts: [] }, JSON.stringify(options));
  }
});

test('a focused launchpad claims immediately, a supported resident desktop waits its turn', async () => {
  assert.deepEqual(await sync({ focused: true, permission: 'denied' }), { receipts: [true], alerts: ['approval'] });
  assert.deepEqual(await sync({ focused: true, web: true }), { receipts: [true], alerts: [] });
  for (const options of [{ permission: 'granted' }, { platform: 'windows', permission: 'unknown' }]) {
    assert.deepEqual(await sync(options), { receipts: [false, 'reserve', 'confirmed'], alerts: ['approval'] });
  }
});

test('a rejected resident desktop post leaves the reservation unconfirmed for Web Push', async () => {
  assert.deepEqual(await sync({ permission: 'granted', shown: false }), {
    receipts: [false, 'reserve'], alerts: ['approval'],
  });
});

test('only the displayed revision is read and a settled local alert is dismissed across windows', async (t) => {
  const runs = await mkdtemp(join(tmpdir(), 'studio-notification-'));
  const commands = new Map(), subscriptions = [], posted = [], dismissed = [];
  t.after(async () => {
    for (const item of subscriptions) item.dispose();
    await rm(runs, { recursive: true, force: true });
  });
  const vscode = {
    UIKind: { Web: 2 }, env: { language: 'en', uiKind: 1 },
    commands: {
      registerCommand(id, handler) {
        commands.set(id, handler);
        return { dispose: () => commands.delete(id) };
      },
      async executeCommand(id, value) {
        if (id === 'studio.internalPostDesktopNotification') posted.push(value.id);
        if (id === 'studio.internalDismissDesktopNotification') dismissed.push(value);
        return true;
      },
    },
  };
  const module = { exports: {} };
  runInNewContext(outputFiles[0].text, {
    module, exports: module.exports, AbortController, AbortSignal, URL, URLSearchParams, TextDecoder, process,
    require: (id) => id === 'vscode' ? vscode : require(id),
  });
  module.exports.registerNotifications({ subscriptions }, {
    workspace: () => ({ runs, owner: 'local' }),
    getAccountScopeKey: () => undefined,
    getConnection: () => undefined,
    waitForWorkspaceAccount: async () => {},
    onDidChange: () => ({ dispose() {} }),
  });
  const request = (op) => commands.get('studio.internalNotifications')('local', op);
  const emit = (id) => request({ kind: 'transfer', operation: 'install', stage: 'failed', id, title: id });
  const read = ({ latest, heads }) => request({ kind: 'change', action: 'read', ids: [latest.id], heads });
  await emit('First');
  const first = await request({ kind: 'summary' });
  await emit('Second');
  await read(first);
  const second = await request({ kind: 'summary' });
  assert.equal(second.unread, 1);
  assert.equal(second.latest.id, first.latest.id);
  assert.equal(second.latest.title, 'Download or installation failed × 2');
  assert.deepEqual(posted, [first.latest.id]);
  assert.deepEqual(dismissed, []);
  await read(second);
  assert.equal((await request({ kind: 'summary' })).unread, 0);
  assert.deepEqual(dismissed, [first.latest.id]);
});
