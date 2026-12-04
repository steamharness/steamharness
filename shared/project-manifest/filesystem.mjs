import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export function userHomeDirectory() {
  try { return os.homedir(); }
  catch (error) {
    // libuv may not fit a deep USERPROFILE into its home-directory buffer.
    const profile = process.env.USERPROFILE;
    if (process.platform === 'win32' && error.info?.code === 'ENOBUFS' && profile && path.isAbsolute(profile) && path.parse(profile).root.length > 1) return profile;
    throw error;
  }
}

export function defaultProjectParentDirectory() {
  return path.join(userHomeDirectory(), 'Documents', 'steamharness-projects');
}

/** Keep the native namespace at the I/O boundary, not in manifests, keys or child environments. */
export async function createTempDirectory(parent, prefix) {
  if (!prefix || prefix === '.' || prefix === '..' || /[\\/\0]/u.test(prefix)) throw new Error('Invalid temporary directory prefix.');
  const directory = await mkdtemp(path.toNamespacedPath(path.join(parent, prefix)));
  return path.join(parent, path.basename(directory));
}

/** Only pass the result to SQLite. Filesystem operations still need the original filename. */
export function sqliteFilename(file, { immutable = false } = {}) {
  if (file === ':memory:') return file;
  if (process.platform === 'win32') {
    // The default Windows VFS has its own pathname limit even with a \\?\ prefix.
    // Encode the whole native name so UNC paths and literal %, # and ? are not URI syntax.
    const native = path.toNamespacedPath(path.resolve(file));
    return `file:${encodeURIComponent(native)}?vfs=win32-longpath${immutable ? '&immutable=1' : ''}`;
  }
  return immutable ? `${pathToFileURL(file).href}?immutable=1` : file;
}
