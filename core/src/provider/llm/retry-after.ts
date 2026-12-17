/** Only the numeric delay may cross the provider boundary, never the raw header. */
export function readRetryAfterMs(value: string | null, now = Date.now()): number {
  if (!value) return 0;
  if (/^\d{1,10}$/.test(value)) return Number(value) * 1_000;
  const date = Date.parse(value);
  return Number.isFinite(date) && new Date(date).toUTCString() === value ? Math.max(0, date - now) : 0;
}
