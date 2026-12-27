import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { register } from 'tsx/esm/api';

register();
const { reconcileImNotifications } = await import(
  '../extensions/studio-workstation/src/services/im-notification-state.ts'
);

test('IM bursts share one alert across windows while each account advances its own unread watermark', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'im-alert-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const posts = [];
  const observe = (key, at, count, succeed = true) =>
    reconcileImNotifications({
      directory,
      key,
      current: () => true,
      sample: {
        at,
        total: count,
        unread: count ? { chat: { count, latest: { time: count, id: String(count) } } } : {},
      },
      async deliver(total) {
        if (total) posts.push([key, total]);
        return succeed;
      },
    });
  await observe('a', 100, 1);
  for (let i = 2; i < 30; i++) await observe('a', 100 * i, i);
  await observe('b', 200, 1);
  await observe('a', 31_000, 29);
  assert.deepEqual(
    posts,
    [
      ['a', 1],
      ['b', 1],
    ],
    'no delayed replay when the cooldown ends',
  );
  await observe('a', 32_000, 30);
  await observe('a', 32_100, 0);
  await observe('a', 32_200, 1, false);
  await observe('a', 32_300, 1);
  await observe('a', 32_301, 2);
  assert.deepEqual(
    posts.slice(2),
    [
      ['a', 30],
      ['a', 1],
      ['a', 1],
    ],
    'reading everything resets the window and failures can retry',
  );
});
