// The distribution is frozen. A document can select a file from the index, never a URL.
export const mirrors = [
  'https://ftp.math.utah.edu/pub/tex/historic/systems/texlive/2025/tlnet-final/',
  'https://ftp.tu-chemnitz.de/pub/tug/historic/systems/texlive/2025/tlnet-final/',
];

export type Archive = { size: number; sha512: string };
export type TexPackage = Archive & {
  id: string;
  files: string[];
  maps?: string[];
  bundled?: boolean;
};
export const packageId = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,99}$/;
export const maxArchiveBytes = 96 * 1024 * 1024;
export const maxPackageBytes = 192 * 1024 * 1024;
export const maxPackages = 64;

export async function verified(archive: Archive, data: Uint8Array): Promise<boolean> {
  if (data.length !== archive.size) return false;
  const digest = await crypto.subtle.digest('SHA-512', data as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') === archive.sha512;
}

export async function fetchArchive(path: string, archive: Archive, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  if (!/^(?:tlpkg\/texlive\.tlpdb|archive\/[\w][\w.+-]*\.tar)\.xz$/.test(path)
    || !Number.isSafeInteger(archive.size) || archive.size < 1 || archive.size > maxArchiveBytes) throw new RangeError('Invalid archive');
  for (const base of mirrors) {
    signal.throwIfAborted();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25_000);
    try {
      const response = await fetch(base + path, {
        signal: AbortSignal.any([signal, controller.signal]), redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
      });
      if (!response.ok || !response.body) continue;
      const data = new Uint8Array(archive.size);
      let offset = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        data.set(value, offset);
        offset += value.length;
      }
      if (offset === data.length && await verified(archive, data)) return data;
    } catch { signal.throwIfAborted(); }
    finally { clearTimeout(timeout); controller.abort(); }
  }
  throw new Error('No mirror returned a verified archive');
}
