import assert from 'node:assert/strict';
import { test } from 'node:test';
import { usageFixture } from './account-usage-fixture.mjs';
const { accountBillingPreview, accountBillingSections } = await import('../extensions/studio-workstation/src/services/account-billing.ts');

test('top-up stays visible with an explanation until both payment and a model are available', () => {
  for (const zh of [true, false]) for (const checkoutEnabled of [undefined, false, true]) for (const balanceAvailable of [true, false]) {
    const catalog = { balance: 1, checkoutEnabled, sources: [{ balanceAvailable }] };
    const [overview] = accountBillingSections({ catalog, failures: [], stale: false }, zh);
    const topUp = overview.actions.find(action => action.id === 'balance');
    assert.equal(topUp.label, zh ? '充值' : 'Top up');
    assert.equal(!topUp.disabledReason, checkoutEnabled === true && balanceAvailable);
    assert.equal(overview.actions.some(action => action.id === 'plans'), false);
  }
});

test('recent orders distinguish payment expiry from cancellation in both languages', () => {
  const recent = ['expired', 'cancelled'].map(status => ({
    status, kind: 'pack', name: 'Pack', amountCents: 500, currency: 'CNY', createdAt: '2026-12-01T00:00:00Z',
  }));
  for (const zh of [true, false]) {
    const sections = accountBillingSections({ orders: { recent, orderCount: 2, paymentCount: 0 }, failures: [] }, zh);
    const orders = sections.find(section => section.id === 'orders');
    assert.deepEqual(orders.recentOrders.map(row => row.status), zh ? ['超时关闭', '已取消'] : ['Expired', 'Cancelled']);
    assert.equal(orders.summary, undefined);
    const snapshot = { recent: [...recent, ...recent], orderCount: 9, paymentCount: 7 };
    const preview = accountBillingSections({ orders: snapshot, failures: [], stale: true }, zh).find(section => section.id === 'orders');
    assert.equal(preview.recentOrders.length, 3);
    assert.equal(preview.summary, zh ? '显示最近 3 笔，共 9 笔' : 'Showing the latest 3 of 9');
    assert.ok(preview.warning && preview.message);
    const missing = accountBillingSections({ orders: { ...snapshot, recent: [] }, failures: [], stale: false }, zh).find(section => section.id === 'orders');
    assert.ok(missing.warning);
    assert.equal(missing.message, zh ? '订单摘要暂不可用。' : 'Order summary unavailable.');
  }
});

test('the hover uses the same bounded plan display as settings and never projects account or order identifiers', async () => {
  for (const language of ['zh-cn', 'en']) {
    const zh = language === 'zh-cn';
    const preview = await usageFixture(language);
    assert.equal(preview.balance, '$26.75');
    assert.equal(preview.plans[0].kind, zh ? '月包' : 'Monthly plan');
    assert.equal(preview.plans[1].kind, zh ? '额度包' : 'Credit pack');
    assert.equal(preview.plans[1].meters[0].value, 3.25);
    const catalog = { balance: 29.8559221, entitlements: [
      { status: 'active', id: 'secret-id', product: { name: '<u>text</u>', kind: 'subscription', models: ['private-model'] },
        windows: [{ period: 'daily', limit: 3, used: 2.55555555, resetsAt: '2027-01-06T12:00:00Z' }], expiresAt: null },
      { status: 'exhausted', product: { name: 'Pack', kind: 'pack', quotaUsd: 8, models: [] }, remainingUsd: 0 },
      { status: 'unavailable', product: { name: 'Unavailable', kind: 'pack', quotaUsd: 5, models: [] }, remainingUsd: 5 },
      { status: 'active', product: { name: 'Bad data', kind: 'subscription', models: [] } },
      { status: 'refunded', product: { name: 'Refunded' } }, { status: 'expired', product: { name: 'Expired' } },
    ] };
    const summary = { totalRequests: 1, totalTokens: 100, totalActualCostUsd: 576.21123938 };
    const details = accountBillingSections({ catalog, summary, stale: true, failures: [] }, zh);
    const info = accountBillingPreview(catalog, zh);
    assert.equal(info.balance, '$29.86');
    assert.equal(details.find(s => s.id === 'overview').metrics[0].value, info.balance);
    assert.equal(details.find(s => s.id === 'usage').metrics[0].value, '$576.21');
    assert.equal(info.plans.length, 4);
    assert.deepEqual(info.plans[0].meters, details.find(s => s.id === 'entitlement-0').meters);
    assert.equal(info.plans[0].meters[0].text, '$2.55555555 / $3.00');
    assert.match(info.plans[0].meters[0].detail, zh ? /重置/ : /Resets/);
    assert.equal(info.plans[0].meters[1].max, null);
    assert.equal(info.plans[0].meters[1].text, zh ? '未单独设限' : 'No extra cap');
    assert.equal(info.plans[1].meters[0].value, 8);
    assert.equal(info.plans[1].warning, zh ? '额度已用尽' : 'Quota exhausted');
    for (const plan of info.plans.slice(2)) {
      assert.equal(plan.warning, zh ? '暂不可用' : 'Unavailable');
      assert.deepEqual(plan.meters, []);
    }
    assert.doesNotMatch(JSON.stringify(info), /secret-id|private-model|Refunded|Expired/);
    assert.equal(accountBillingPreview({ balance: 1, entitlements: [] }, zh).empty, zh ? '暂无生效中的套餐。' : 'No active plans.');
    assert.equal(accountBillingPreview({}, zh).balance, zh ? '暂不可用' : 'Unavailable');
  }
});
