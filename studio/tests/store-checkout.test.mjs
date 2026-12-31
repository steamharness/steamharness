import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { registerStoreView } from '../extensions/studio-workstation/src/store-view-node.mts';

test('the Store opens fixed checkout pages and exposes access reads only for the selected account', async (t) => {
  const capabilities = JSON.parse(await readFile(new URL('../config/capabilities.json', import.meta.url), 'utf8'));
  assert.equal(capabilities.storePurchases.checkout, 'external');
  const server = 'https://accounts.example',
    entryId = randomUUID();
  const opened = [],
    requests = [];
  let receive, provider, response;
  const connection = { serverUrl: server, accessToken: 'test-session' };
  registerStoreView({
    context: { subscriptions: [] },
    account: { getConnection: () => connection, getState: () => ({ status: 'authenticated' }) },
    vscode: {
      env: { language: 'en' },
      window: {
        registerWebviewViewProvider(_, value) {
          provider = value;
          return { dispose() {} };
        },
      },
    },
    getServer: () => server,
    storeUrl: () => 'https://store.example/?surface=studio',
    openExternal: async (url) => {
      opened.push(url);
      return true;
    },
  });
  provider.resolveWebviewView(
    {
      visible: true,
      onDidChangeVisibility() {},
      onDidDispose() {},
      webview: {
        onDidReceiveMessage(cb) {
          receive = cb;
          return { dispose() {} };
        },
        postMessage(m) {
          response = m;
        },
      },
    },
    undefined,
    { isCancellationRequested: false },
  );
  const send = async (data) => {
    await receive({ requestId: randomUUID(), ...data });
    return response.status;
  };
  const checkout = { type: 'store-open-account', page: 'store-checkout', entryId, revision: 2 };
  assert.equal(await send(checkout), 200);
  assert.deepEqual(opened, [server + '/settings/orders/checkout/store/' + entryId + '/2']);
  for (const invalid of [
    { entryId: '../orders' },
    { entryId: 'https://elsewhere.invalid' },
    { revision: '2' },
    { revision: 0 },
    { page: 'pay' },
  ]) {
    assert.equal(await send({ ...checkout, ...invalid }), 403);
  }
  assert.equal(opened.length, 1);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push(String(url));
    assert.equal(init.headers.Authorization, 'Bearer test-session');
    assert.equal(init.redirect, 'error');
    return Response.json({ errCode: 0, data: { access: 'purchased' } });
  });
  const path = '/api/store/extensions/' + entryId + '/access';
  const read = { type: 'store-request', method: 'GET', path };
  assert.equal(await send(read), 200);
  assert.equal(JSON.parse(response.body).data.access, 'purchased');
  for (const bad of [
    path + '/pay',
    path + '?userId=other',
    '/api/store/account/summary',
    '/api/store/account/orders',
    '/api/store/account/transfers',
  ]) {
    assert.equal(await send({ ...read, path: bad }), 403);
  }
  assert.equal(await send({ ...read, method: 'POST' }), 403);
  assert.deepEqual(requests, [server + path]);
});
