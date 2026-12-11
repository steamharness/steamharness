import { afterEach, expect, it, vi } from 'vitest';
import { createOutputPathChecks } from '../web/ui/output-path-checks';

afterEach(() => vi.useRealTimers());

it('waits for capability, deduplicates streaming checks and accepts only the matching reply', async () => {
  vi.useFakeTimers();
  const sent: { requestId: string; paths: string[] }[] = [];
  const checks = createOutputPathChecks(request => sent.push(request));
  const first = checks.check(['/work/first.md', '/work/missing.md']);
  await vi.advanceTimersByTimeAsync(100);
  expect(sent).toHaveLength(0);
  checks.enable(1);
  const next = checks.check(['/work/first.md', '/work/other.md']);
  await vi.advanceTimersByTimeAsync(100);
  expect(sent).toHaveLength(1);
  expect(sent[0].paths).toEqual(['/work/first.md', '/work/missing.md', '/work/other.md']);
  checks.receive({ version: 1, requestId: 'foreign', available: sent[0].paths });
  checks.receive({ version: 1, requestId: sent[0].requestId, available: ['/work/first.md', '/work/other.md', '/work/unsolicited.md'] });
  expect(await first).toEqual(new Set(['/work/first.md']));
  expect(await next).toEqual(new Set(['/work/first.md', '/work/other.md']));
  expect(await checks.check(['/work/first.md', '/work/missing.md'])).toEqual(new Set(['/work/first.md']));
  expect(sent).toHaveLength(1);
  checks.dispose();
});

it('bounds batches and resolves as text on timeout, unsupported hosts and disposal', async () => {
  vi.useFakeTimers();
  const sent: { requestId: string; paths: string[] }[] = [];
  const checks = createOutputPathChecks(request => sent.push(request));
  const unsupported = checks.check(['/work/legacy.md']);
  checks.enable(0);
  expect(await unsupported).toEqual(new Set());
  expect(await checks.check(['/work/plain.md'])).toEqual(new Set());
  expect(sent).toHaveLength(0);
  checks.enable(1);
  const paths = Array.from({ length: 37 }, (_, i) => `/work/${i}.md`);
  const result = checks.check(paths);
  await vi.advanceTimersByTimeAsync(200);
  expect(sent.map(request => request.paths.length)).toEqual([32]);
  await vi.advanceTimersByTimeAsync(2600);
  expect(sent.map(request => request.paths.length)).toEqual([32, 5]);
  checks.receive({ version: 1, requestId: sent[0].requestId, available: paths.slice(0, 32) });
  checks.dispose();
  expect(await result).toEqual(new Set());
});
