import { afterEach, expect, it, vi } from 'vitest';
import { ConversationPages } from '../web/conversation-pages';

function fixture() {
  vi.useFakeTimers();
  const detach = vi.fn();
  return { pages: new ConversationPages(detach), detach };
}
afterEach(() => vi.useRealTimers());

it('releases an HTTP-only page that never opened an event stream', () => {
  const { pages, detach } = fixture();
  const page = pages.touch('page')!;
  vi.advanceTimersByTime(14_999);
  expect(page.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(page.aborted).toBe(true);
  expect(detach).toHaveBeenCalledExactlyOnceWith('page');
});

it('expires a silent page even if a relay keeps its event stream connected', () => {
  const { pages, detach } = fixture();
  const page = pages.touch('page', 'heartbeat')!;
  vi.advanceTimersByTime(20_000);
  pages.heartbeat('page');
  vi.advanceTimersByTime(64_999);
  expect(page.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(page.aborted).toBe(true);
  pages.heartbeat('page');
  expect(detach).toHaveBeenCalledExactlyOnceWith('page');
});

it('preserves short reconnects and ignores delayed requests from a closed document', () => {
  const { pages, detach } = fixture();
  const first = pages.touch('first', 'heartbeat')!;
  pages.disconnect('first', first);
  vi.advanceTimersByTime(2_500);
  expect(pages.touch('first', 'heartbeat')).toBe(first);
  vi.advanceTimersByTime(500);
  expect(first.aborted).toBe(false);
  pages.leave('first');
  expect(first.aborted).toBe(true);
  expect(pages.touch('first')).toBeUndefined();
  expect(detach).toHaveBeenCalledExactlyOnceWith('first');
  pages.leave('not-yet-connected');
  expect(pages.touch('not-yet-connected', 'heartbeat')).toBeUndefined();
  expect(pages.touch('restored')).toBeDefined();
  pages.close();
});
