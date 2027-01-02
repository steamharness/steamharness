import { createHash, createPublicKey, verify } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { satisfies, valid } from 'semver';

export interface StorePackage {
  extensionId: string; entryId: string; releaseId: string; version: string; priceCents?: number;
  title: string; titleZh?: string; category: string; formats: string[];
  engine: string; platform: string; web: boolean; size: number; sha256: string; signature: string; capability?: string;
}
export const packageId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const officialId = /^steamharness\.[a-z][a-z0-9-]{0,80}$/;
const communityId = /^sh-[a-f0-9]{16}\.[a-z][a-z0-9-]{0,80}$/;
export function isStorePackage(value: unknown): value is StorePackage {
  if (!value || typeof value !== 'object') return false;
  const p = value as StorePackage;
  const title = (s: unknown) => typeof s === 'string' && s.length > 0 && s.length <= 200 && !/[\x00-\x1f]/.test(s);
  return typeof p.entryId === 'string' && packageId.test(p.entryId) && typeof p.releaseId === 'string' && packageId.test(p.releaseId)
    && typeof p.extensionId === 'string' && (officialId.test(p.extensionId) || (communityId.test(p.extensionId) && !p.capability))
    && (p.priceCents === undefined || (Number.isSafeInteger(p.priceCents) && p.priceCents >= 0 && (!p.priceCents || communityId.test(p.extensionId))))
    && typeof p.version === 'string' && valid(p.version) === p.version
    && Number.isSafeInteger(p.size) && p.size > 0 && p.size <= 64 * 1024 * 1024 && typeof p.sha256 === 'string' && /^[a-f0-9]{64}$/.test(p.sha256)
    && Array.isArray(p.formats) && p.formats.length <= 256 && p.formats.every(s => typeof s === 'string' && /^\.[a-z0-9_-]{1,20}$/.test(s))
    && title(p.engine) && title(p.platform) && typeof p.web === 'boolean' && title(p.title) && (p.titleZh === undefined || title(p.titleZh))
    && ['preview', 'language', 'tool', 'theme', 'other'].includes(p.category) && typeof p.signature === 'string' && p.signature.length <= 128;
}
export function isBoundPreview(p: StorePackage): boolean {
  return officialId.test(p.extensionId) && p.category === 'preview' && p.formats.length > 0 && typeof p.capability === 'string' && /^preview\.[a-z][a-z0-9-]{0,63}$/.test(p.capability);
}
export function isTrustedPackage(p: StorePackage, key: string): boolean {
  try {
    if (!isStorePackage(p) || !key) return false;
    const trusted = createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' });
    const message = JSON.stringify(['steamharness.vsix.v1', p.entryId, p.releaseId, p.extensionId, p.version, p.engine, p.platform,
      p.web, p.category, p.formats, p.size, p.sha256]);
    return trusted.asymmetricKeyType === 'ed25519' && verify(null, Buffer.from(message), trusted, Buffer.from(p.signature, 'base64'));
  } catch { return false; }
}

export function compatible(p: StorePackage, engine: string, web: boolean): boolean {
  return satisfies(engine, p.engine, { includePrerelease: true }) && (!web || p.web)
    && (p.platform === 'universal' || (web && p.platform === 'web') || p.platform === `${process.platform}-${process.arch}`);
}

export async function fetchStoreBytes(url: string, limit: number, signal: AbortSignal, progress?: (received: number) => void): Promise<Buffer> {
  const origin = new URL(url);
  if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(origin.hostname))) throw new Error('Invalid Store origin');
  const response = await fetch(url, { credentials: 'omit', redirect: 'error', signal });
  return readStoreBytes(response, limit, progress);
}

export async function readStoreBytes(response: Response, limit: number, progress?: (received: number) => void): Promise<Buffer> {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel(); throw new Error('Store request failed');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new Error('Package too large');
      chunks.push(value);
      progress?.(size);
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  return Buffer.concat(chunks, size);
}

export async function installVerified(p: StorePackage, key: string, bytes: Buffer, install: (path: string) => PromiseLike<unknown>): Promise<void> {
  if (!isTrustedPackage(p, key) || bytes.length !== p.size || createHash('sha256').update(bytes).digest('hex') !== p.sha256) throw new Error('Invalid Store package');
  const directory = await mkdtemp(join(tmpdir(), 'steamharness-vsix-'));
  try {
    const file = join(directory, `${p.extensionId}-${p.version}.vsix`);
    await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
    await install(file);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
