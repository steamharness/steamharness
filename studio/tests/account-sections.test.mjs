import assert from 'node:assert/strict';
import { test } from 'node:test';
import { register } from 'tsx/esm/api';

register();
const { AccountSections } = await import('../extensions/studio-workstation/src/account-sections.ts');
const connection = { serverUrl: 'https://server.example', accessToken: 'account-token' };
const data = [{ id: 'details', title: 'Details', rows: [{ label: 'Value', value: 'Current' }], actions: [{ id: 'manage', label: 'Manage' }] }];
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('billing previews match the verified connection and never leak into account section events', async t => {
  const snapshots = [], requests = [];
  const manager = new AccountSections(states => snapshots.push(states));
  t.after(() => manager.dispose());
  const provider = manager.register({ id: 'system-ai', title: 'AI', load: async () => [],
    loadBillingPreview(conn, signal) {
      const request = deferred(); requests.push({ ...request, conn, signal }); return request.promise;
    },
  });
  manager.setConnection(connection);
  const scope = manager.billingScope(connection);
  const next = { ...connection, accessToken: 'another' };
  assert.ok(scope);
  assert.equal(manager.billingScope(next), undefined);
  const first = manager.billingPreview(scope, false);
  manager.invalidateBillingPreview();
  const second = manager.billingPreview(scope, false);
  assert.equal(requests[0].signal.aborted, true);
  requests[0].resolve({ balance: '$10', plans: [] });
  assert.equal(await first, undefined);
  requests[1].resolve({ balance: '$7', plans: [] });
  assert.equal((await second).balance, '$7');
  assert.equal((await manager.billingPreview(scope, false)).balance, '$7');
  assert.equal(requests.length, 2);
  manager.setConnection(next);
  assert.notEqual(manager.billingScope(next), scope);
  assert.equal(await manager.billingPreview(scope, false), undefined);
  const third = manager.billingPreview(manager.billingScope(next), false);
  provider.dispose();
  requests[2].resolve({ balance: '$12', plans: [] });
  assert.equal(await third, undefined);
  assert.ok(requests.every(request => request.signal.aborted));
  assert.doesNotMatch(JSON.stringify(snapshots), /balance|account-token|another/);
});

test('the account page has no contributed data until a provider and verified connection exist', async () => {
  const manager = new AccountSections(() => {});
  manager.setConnection(connection);
  await manager.refresh();
  assert.deepEqual(manager.getStates(), []);
  manager.setConnection(undefined);
  let calls = 0;
  manager.register({ id: 'extension', title: 'Extension', load: async () => { calls++; return data; } });
  await manager.refresh();
  assert.equal(calls, 0);
  assert.deepEqual(manager.getStates(), []);
});

test('refreshes coalesce, use a 30 second cache, and keep previous content after a failure', async () => {
  const snapshots = [], pending = deferred();
  const manager = new AccountSections(states => snapshots.push(JSON.stringify(states)));
  let calls = 0, fail = false;
  manager.register({ id: 'extension', title: 'Extension', load: async conn => {
    assert.deepEqual(conn, connection);
    calls++;
    if (fail) { throw new Error('upstream echoed account-token'); }
    await pending.promise;
    return data;
  } });
  manager.setConnection({ ...connection, aiAccessToken: 'other-token' });
  const first = manager.refresh();
  const second = manager.refresh('manual');
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(manager.getStates()[0].loading, true);
  pending.resolve(); await Promise.all([first, second]);
  await manager.refresh(); assert.equal(calls, 1);
  fail = true;
  const refresh = manager.refresh('manual');
  assert.deepEqual(manager.getStates()[0].sections, data);
  await refresh;
  assert.equal(manager.getStates()[0].failed, true);
  assert.deepEqual(manager.getStates()[0].sections, data);
  fail = false;
  const retry = manager.refresh('manual');
  assert.equal(manager.getStates()[0].failed, true, 'Keep the previous warning in place until retry succeeds');
  await retry;
  assert.equal(manager.getStates()[0].failed, false);
  assert.ok(snapshots.every(snapshot => !snapshot.includes('account-token') && !snapshot.includes('other-token')));
});

test('a focus check leaves the loaded account intact and a manual refresh joins it', async () => {
  const snapshots = [], pending = deferred();
  const manager = new AccountSections(states => snapshots.push(states));
  let calls = 0;
  manager.register({ id: 'system-ai', title: 'Account', load: async () => ++calls === 1 ? data : pending.promise });
  manager.setConnection(connection);
  await manager.refresh();
  const before = snapshots.length;
  const first = manager.refresh('focus');
  const second = manager.refresh('focus');
  await Promise.resolve();
  assert.equal(calls, 2);
  assert.equal(snapshots.length, before);
  assert.equal(manager.getStates()[0].loading, false);
  const manual = manager.refresh('manual');
  assert.equal(manager.getStates()[0].loading, true);
  assert.equal(manager.getStates()[0].sections, data);
  pending.resolve([{ id: 'new', title: 'New balance' }]);
  await Promise.all([first, second, manual]);
  assert.equal(calls, 2);
  assert.equal(manager.getStates()[0].sections[0].id, 'new');
  assert.equal(manager.getStates()[0].loading, false);
  manager.dispose();
});

test('changing accounts or servers aborts requests and ignores old results, including after sign out', async () => {
  const manager = new AccountSections(() => {}), requests = [];
  manager.register({ id: 'extension', title: 'Extension', load: (conn, signal) => {
    const request = deferred(); requests.push({ ...request, conn, signal }); return request.promise;
  } });
  manager.setConnection(connection);
  const first = manager.refresh(); await Promise.resolve();
  manager.setConnection({ ...connection, serverUrl: 'https://other.example' });
  assert.equal(requests[0].signal.aborted, true);
  const second = manager.refresh(); await Promise.resolve();
  requests[1].resolve(data); await second;
  requests[0].resolve([{ id: 'old', title: 'Old account' }]); await first;
  assert.deepEqual(manager.getStates()[0].sections, data);
  manager.setConnection({ ...connection, accessToken: 'different-account' });
  const third = manager.refresh(); await Promise.resolve();
  assert.deepEqual(manager.getStates()[0].sections, []);
  manager.setConnection(undefined);
  requests[2].resolve(data); await third;
  assert.equal(requests[2].signal.aborted, true);
  assert.deepEqual(manager.getStates(), []);
});

test('only published actions run, and unregistering a provider cancels its pending work', async () => {
  const manager = new AccountSections(() => {}), actions = [];
  const disabled = { id: 'billing', title: 'Balance', actions: [{ id: 'balance', label: 'Top up', disabledReason: 'Unavailable' }] };
  const provider = manager.register({ id: 'extension', title: 'Extension', load: async () => [...data, disabled], onAction: (action, conn) => { actions.push({ action, conn }); } });
  manager.setConnection(connection); await manager.refresh();
  await manager.runAction('extension', 'balance');
  await manager.runAction('extension', 'unexpected');
  await manager.runAction('unknown', 'manage');
  await manager.runAction('extension', 'manage');
  assert.deepEqual(actions, [{ action: 'manage', conn: connection }]);
  provider.dispose();
  assert.deepEqual(manager.getStates(), []);
  const pending = deferred(); let signal;
  manager.register({ id: 'pending', title: 'Pending', load: (_conn, value) => { signal = value; return pending.promise; } });
  const refresh = manager.refresh(); await Promise.resolve(); manager.dispose();
  assert.equal(signal.aborted, true);
  pending.resolve(data); await refresh;
  assert.deepEqual(manager.getStates(), []);
});
