const entryIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const versionPattern = /^\d+\.\d+\.\d+$/;

/** A web link to a public listing. A pinned version is independent of the current release. */
export function storeShareUrl(origin: string, entryId: string, version: string): string {
  if (!entryIdPattern.test(entryId) || !versionPattern.test(version)) throw new Error('Invalid Store release');
  const url = new URL(`/projects/${entryId}`, origin);
  url.searchParams.set('version', version);
  return url.href;
}

export function parseStoreShareLink(value: string): { origin: string; entryId: string; version?: string } | undefined {
  const text = value.trim();
  if (text.length > 4096 || /[\\\x00-\x20\x7f]/.test(text)) return;
  try {
    const url = new URL(text);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
    const match = /^\/projects\/([^/]+)\/?$/.exec(url.pathname);
    if (!match || !entryIdPattern.test(match[1])) return;
    if (url.hash && !['#about', '#technical', '#background'].includes(url.hash)) return;
    if (url.searchParams.size === 0) return { origin: url.origin, entryId: match[1] };
    const version = url.searchParams.get('version');
    if (url.searchParams.size === 1 && version && versionPattern.test(version)) {
      return { origin: url.origin, entryId: match[1], version };
    }
  } catch { /* Not an absolute Store link. */ }
}
