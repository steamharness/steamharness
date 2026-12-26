import assert from 'node:assert/strict';
import { register } from 'tsx/esm/api';

register();
const { createSystemAiAccountProvider } = await import('../extensions/studio-workstation/src/services/system-ai-account.ts');

export function usageCatalog(language) {
  const zh = language.startsWith('zh');
  return {
    balance: 26.75, balanceCreditCnyCents: 100, entitlements: [
      { id: 'private-order', status: 'active', expiresAt: '2027-01-19T12:00:00Z',
        product: { name: zh ? '双模型月包' : 'Two-model subscription', kind: 'subscription', models: ['test-model'] },
        windows: [{ period: 'daily', used: 1.45, limit: 4 }, { period: 'weekly', used: 11, limit: 18 }, { period: 'monthly', used: 23.6, limit: 50 }] },
      { id: 'private-entitlement', status: 'active', expiresAt: null,
        product: { name: zh ? 'DeepSeek 轻量额度包' : 'DeepSeek starter', kind: 'pack', models: ['test-model'], quotaUsd: 12 },
        remainingUsd: 8.75, windows: [] },
    ],
  };
}

export async function usageFixture(language) {
  const snapshot = usageCatalog(language);
  const provider = createSystemAiAccountProvider({ env: { language } }, async (url, options) => {
    assert.equal(url, 'https://account.test/api/ai/usage');
    assert.equal(options.method, 'GET');
    return Response.json({ errCode: 0, data: snapshot });
  });
  const value = await provider.loadBillingPreview({ serverUrl: 'https://account.test', accessToken: 'fixture-only' }, new AbortController().signal);
  assert.doesNotMatch(JSON.stringify(value), /test-model|private-|fixture-only|account\.test/);
  return value;
}

export async function checkUsageCard(page, anchor, above, language) {
  const card = page.locator('.studio-account-usage');
  const original = await anchor.boundingBox();
  await anchor.hover();
  await card.waitFor({ timeout: 3500 });
  const box = await card.boundingBox();
  assert.ok(above ? box.y + box.height <= original.y : box.y >= original.y + original.height, JSON.stringify({ above, original, box }));
  const { width, height } = page.viewportSize();
  assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height);
  assert.deepEqual(await anchor.boundingBox(), original, 'Hover must never move its anchor');
  assert.notEqual(await card.evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)', 'The card must cover the content beneath it');
  assert.equal(await card.locator('header strong').innerText(), language === 'zh-cn' ? '余额与套餐' : 'Balance and plans');
  assert.equal(await card.locator('.studio-usage-balance strong').innerText(), '$26.75');
  assert.equal(await card.locator('.studio-usage-plan').count(), 2);
  assert.deepEqual(await card.locator('.studio-usage-amount').allTextContents(),
    ['$1.45 / $4.00', '$11.00 / $18.00', '$23.60 / $50.00', '$3.25 / $12.00']);
  assert.equal(await card.getByRole('progressbar').count(), 4);
  assert.match(await card.innerText(), /\$8\.75/);
  assert.equal(await card.evaluate(el => el.scrollWidth <= el.clientWidth && [...el.querySelectorAll('section, .studio-usage-row, .studio-usage-content')].every(node => node.scrollWidth <= node.clientWidth + 1)), true);
  return card;
}
