const ANSI_ESCAPE_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\u001B(?:\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

const LOCAL_URL_PATTERN =
  /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\[::\]|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*):\d{1,5}(?:\/[^\s"'<>)\]]*)?/g;

const MAX_URLS = 8;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_PATTERN, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function extractLocalUrls(text: string, existing: readonly string[] = []): string[] {
  const urls = [...existing];
  const seen = new Set(urls);
  for (const match of text.match(LOCAL_URL_PATTERN) ?? []) {
    if (urls.length >= MAX_URLS) break;
    const cleaned = match.replace(/[.,;:!?]+$/, '');
    let normalized = cleaned;
    try {
      const parsed = new URL(cleaned);
      if (parsed.hostname === '0.0.0.0' || parsed.hostname === '[::]') {
        parsed.hostname = 'localhost';
      }
      normalized = parsed.href;
      if (normalized.endsWith('/') && !cleaned.endsWith('/')) {
        normalized = normalized.slice(0, -1);
      }
    } catch {
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      urls.push(normalized);
    }
  }
  return urls;
}

export function formatRunDuration(ms: number, live = false): string {
  const clamped = Math.max(0, ms);
  if (clamped < 60_000) {
    return live ? `${Math.floor(clamped / 1000)}s` : `${(clamped / 1000).toFixed(1)}s`;
  }
  const totalSeconds = Math.floor(clamped / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  return `${minutes}m ${seconds}s`;
}
