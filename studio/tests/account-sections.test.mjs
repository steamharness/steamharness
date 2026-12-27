import assert from 'node:assert/strict';
import { test } from 'node:test';
import { register } from 'tsx/esm/api';

register();
const { AccountSections } = await import('../extensions/studio-workstation/src/account-sections.ts');
const { createSystemAiAccountProvider } = await import('../extensions/studio-workstation/src/services/system-ai-account.ts');
const connection = { serverUrl: 'https://server.example', accessToken: 'account-token' };
const data = [{ id: 'details', title: 'Details', rows: [{ label: 'Value', value: 'Current' }], actions: [{ id: 'manage', label: 'Manage' }] }];
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('the first account paint can reuse an avatar balance without waiting for the usage summary or orders', async t => {
  const orders = deferred(), summary = deferred(), balanceShown = deferred(), summaryShown = deferred();
  let reads = 0;
  const manager = new AccountSections(([state]) => {
    if (state?.sections.some(s => s.id === 'overview')) balanceShown.resolve(state);
    if (state?.sections.some(s => s.id === 'usage')) summaryShown.resolve(state);
  });
  t.after(() => manager.dispose());
  const ok = data => Response.json({ errCode: 0, data });
  manager.register(createSystemAiAccountProvider({ env: { language: 'en' } }, async url => {
    if (url.endsWith('/usage')) return ok({ balance: ++reads, entitlements: [], sources: [] });
    if (url.endsWith('/summary')) return ok(await summary.promise);
    if (url.endsWith('/account-overview')) return ok(await orders.promise);
    assert.fail('Unexpected model catalogue read');
  }));
  manager.setConnection(connection);
  assert.equal((await manager.billingPreview(manager.billingScope(connection), false)).balance, '$1.00');
  const pending = manager.refresh();
  const first = await balanceShown.promise;
  assert.equal(first.loading, true);
  assert.deepEqual(first.sections.map(section => section.id), ['overview', 'plans']);
  assert.equal(first.sections[0].metrics[0].value, '$1.00');
  assert.equal(first.updatedAt, undefined);
  summary.resolve({ summary: { totalRequests: 4, totalTokens: 12, totalActualCostUsd: 2 } });
  assert.deepEqual((await summaryShown.promise).sections.map(s => s.id), ['overview', 'usage', 'plans']);
  orders.resolve({ orderCount: 0, paymentCount: 0, recent: [] });
  await pending;
  assert.equal(reads, 1);
  assert.equal(manager.getStates()[0].loading, false);
  assert.equal(manager.getStates()[0].sections.at(-1).id, 'orders');
  await manager.refresh('manual');
  assert.equal(manager.getStates()[0].sections[0].metrics[0].value, '$2.00');
});

test('a slow balance cannot block recent orders, and a late first paint cannot follow the user to a different account', async t => {
  const balance = deferred(), first = deferred(), events = [];
  const manager = new AccountSections(states => {
    events.push(states);
    if (states[0]?.sections.some(s => s.id === 'orders')) first.resolve(states[0]);
  });
  t.after(() => manager.dispose());
  const ok = data => Response.json({ errCode: 0, data });
  manager.register(createSystemAiAccountProvider({ env: { language: 'zh-cn' } }, async url => {
    if (url.endsWith('/usage')) return ok(await balance.promise);
    if (url.endsWith('/summary')) return ok({ summary: { totalRequests: 0, totalTokens: 0, totalActualCostUsd: 0 } });
    return ok({ orderCount: 0, paymentCount: 0, recent: [] });
  }));
  manager.setConnection(connection);
  const pending = manager.refresh();
  assert.ok(!(await first.promise).sections.some(s => s.id === 'overview'));
  manager.setConnection({ ...connection, accessToken: 'second-account' });
  const before = events.length;
  balance.resolve({ balance: 99, entitlements: [], sources: [] });
  await pending;
  assert.equal(events.length, before);
  assert.deepEqual(manager.getStates()[0].sections, []);
});

test('discarding the avatar preview on blur forces a new balance read on account open', async t => {
  const manager = new AccountSections(() => {});
  t.after(() => manager.dispose());
  let reads = 0;
  manager.register(createSystemAiAccountProvider({ env: { language: 'en' } }, async url => Response.json({
    errCode: 0, data: url.endsWith('/usage') ? { balance: ++reads, entitlements: [] } : { recent: [] },
  })));
  manager.setConnection(connection);
  await manager.billingPreview(manager.billingScope(connection), false);
  manager.invalidateBillingPreview();
  await manager.refresh();
  assert.equal(manager.getStates()[0].sections[0].metrics[0].value, '$2.00');
});

test('opening account while the avatar is loading joins that read and survives an interrupted hover', async () => {
  for (const blur of [false, true]) {
    const manager = new AccountSections(() => {});
    const hover = deferred(), ordersStarted = deferred();
    let reads = 0;
    manager.register(createSystemAiAccountProvider({ env: { language: 'en' } }, async url => {
      if (url.endsWith('/usage')) {
        const balance = ++reads;
        if (balance === 1) await hover.promise;
        return Response.json({ errCode: 0, data: { balance, entitlements: [] } });
      }
      if (url.endsWith('/account-overview')) ordersStarted.resolve();
      return Response.json({ errCode: 0, data: { recent: [], orderCount: 0, paymentCount: 0 } });
    }));
    manager.setConnection(connection);
    const preview = manager.billingPreview(manager.billingScope(connection), false);
    const pending = manager.refresh();
    await ordersStarted.promise;
    assert.equal(reads, 1);
    if (blur) manager.invalidateBillingPreview();
    hover.resolve();
    await Promise.all([pending, preview]);
    assert.equal(reads, blur ? 2 : 1);
    assert.equal(manager.getStates()[0].sections[0].metrics[0].value, blur ? '$2.00' : '$1.00');
    manager.dispose();
  }
});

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
