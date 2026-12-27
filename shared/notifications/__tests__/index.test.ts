import { it, expect } from 'vitest';
import { allowsAlert, isTarget, matchesNotice, summarize, type Notice } from '../index';
const base: Notice = {
  origin: 'online',
  id: 'a',
  kind: 'published',
  category: 'store',
  level: 'important',
  title: 'One',
  detail: 'Two',
  time: 12,
  version: 1,
  read: false,
  archived: false,
};
it('counts one per business event and real chat unread totals independently', () => {
  const rows: Notice[] = [
    base,
    { ...base, id: 'b', origin: 'chat', category: 'collaboration', count: 13 },
    { ...base, id: 'c', archived: true, time: 200 },
  ];
  expect(summarize(rows)).toMatchObject({ unread: 14, counts: { store: 1, collaboration: 13 }, latest: { id: 'b' } });
  expect(matchesNotice({ ...base, read: true, task: 'open' }, { filter: 'pending', q: 'two' })).toBe(true);
  expect(matchesNotice(rows[2], {})).toBe(false);
});
it('validates resource navigation and overnight muting', () => {
  expect(isTarget({ type: 'project', id: 'entry-1' })).toBe(true);
  for (const bad of [
    { type: 'project', id: '../file' },
    { type: 'command' },
    { type: 'orders', url: 'https://invalid.test' },
    {},
  ])
    expect(isTarget(bad)).toBe(false);
  const prefs = {
    locale: 'en',
    zone: 'UTC',
    quiet: { start: '21:00', end: '08:00' },
    disabled: { store: ['email'] },
  } as const;
  const p = { ...prefs, disabled: { store: ['email' as const] } };
  expect(allowsAlert(base, p, 'desktop', Date.UTC(2026, 8, 1, 3))).toBe(false);
  expect(allowsAlert(base, p, 'push', Date.UTC(2026, 8, 1, 8))).toBe(true);
  expect(allowsAlert({ ...base, level: 'urgent' }, p, 'email', 0)).toBe(false);
});

it('applies an optional minimum alert level without hiding inbox records', () => {
  const p = { locale: 'en', zone: 'UTC', minimumLevel: 'urgent', disabled: {} } as const;
  expect(allowsAlert(base, p, 'push', 0)).toBe(false);
  expect(allowsAlert({ ...base, level: 'urgent' }, p, 'desktop', 0)).toBe(true);
  expect(matchesNotice(base, { filter: 'unread' })).toBe(true);
});
