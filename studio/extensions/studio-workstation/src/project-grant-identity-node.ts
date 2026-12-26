import { execFile } from 'node:child_process';
import type { BigIntStats } from 'node:fs';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DEVELOPER_ASSISTANT_PROJECT_ID } from './assistant-workspace';
import type { GrantTarget } from './project-grants';

const execute = promisify(execFile);
const options = { timeout: 3000, maxBuffer: 128 * 1024, env: { LC_ALL: 'C' } };
type Volume = { device: string; node: string; uuid?: string };
const volumes = new Map<bigint, Promise<Volume | undefined>>();

// macOS can assign a different st_dev on every boot and reuse a number
// after an unplug. Cache successful lookups only while the device node exists.
async function deviceNode(device: string, dev: bigint) {
  const info = await lstat(device, { bigint: true }).catch(() => undefined);
  if (info?.isBlockDevice() && info.rdev === dev) return `${info.ino}:${info.ctimeNs}`;
}

async function lookupVolume(directory: string, dev: bigint): Promise<Volume | undefined> {
  const name = (await execute('/usr/bin/stat', ['-f', '%Sd', directory], options)).stdout.trim();
  if (!/^disk\d+(?:s\d+)*$/.test(name)) return;
  const device = '/dev/' + name;
  const node = await deviceNode(device, dev);
  if (!node) return;
  const { stdout } = await execute('/usr/sbin/diskutil', ['info', '-plist', device], options);
  const uuid = /<key>VolumeUUID<\/key>\s*<string>([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})<\/string>/i.exec(stdout)?.[1];
  return { device, node, uuid: uuid && /[1-9a-f]/i.test(uuid) ? uuid.toLowerCase() : undefined };
}

async function volumeUuid(directory: string, dev: bigint) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let pending = volumes.get(dev);
    if (!pending) {
      pending = lookupVolume(directory, dev).catch(() => undefined);
      volumes.set(dev, pending);
    }
    const volume = await pending;
    if (!volume || await deviceNode(volume.device, dev) === volume.node) return volume?.uuid;
    if (volumes.get(dev) === pending) volumes.delete(dev);
  }
  throw new Error('Access denied');
}

export function liveDirectoryId(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

async function directoryIdentity(directory: string) {
  const info = await stat(directory, { bigint: true });
  if (!info.isDirectory()) throw new Error('Access denied');
  const legacy = `${info.dev}:${info.ino}`;
  const live = liveDirectoryId(info);
  if (process.platform !== 'darwin') return { stable: legacy, legacy, live };
  const volume = await volumeUuid(directory, info.dev);
  // Without a UUID, keep a device-scoped binding. Do not import a historical
  // grant for a reused device number when the volume cannot be verified.
  if (!volume) return { stable: `device:${live}`, live };
  return { stable: `volume:${volume}:${info.ino}:${info.birthtimeNs}`, legacy, live };
}

type Receipt = { id: string; version?: string; storeRelease?: { entryId: string; releaseId: string } };
type Instance = { id: string; directory: string };

export async function permissionTarget(directory: string, id: string, name: string, instance?: Instance,
  installation?: (root: string) => Receipt | undefined,
  verifiedAssistant?: (root: string, liveId: string) => Promise<boolean>): Promise<GrantTarget> {
  const root = await realpath(directory);
  const filename = join(root, 'steamharness.json');
  const info = await lstat(filename).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (info && !info.isFile()) throw new Error('Access denied');
  const manifest = info ? JSON.parse(await readFile(filename, 'utf8')) : {};
  if (manifest.id && manifest.id !== id) throw new Error('Access denied');
  const store = manifest.storeInstall;
  const receipt = store && installation?.(root);
  // Only a host-recorded Store replacement may preserve a grant across a
  // directory swap. A project's own declaration cannot attest its origin.
  const installed = !!receipt?.storeRelease && !!id && manifest.id === id && receipt.id === id && receipt.version === manifest.version &&
    receipt.storeRelease.entryId === store.entryId && receipt.storeRelease.releaseId === store.releaseId;
  const folder = instance && await realpath(instance.directory);
  const project = installed ? undefined : await directoryIdentity(root);
  const workdir = folder ? await directoryIdentity(folder) : undefined;
  const identity = (key: 'legacy' | 'stable') => JSON.stringify([
    project ? ['local', project[key], !!info, manifest.id ?? null, manifest.distribution?.kind ?? 'source',
      store && [store.origin, store.entryId, store.releaseId]] : ['store', store.origin, store.entryId],
    instance && folder && workdir && [instance.id, folder, workdir[key]],
  ]);
  const legacy = (project && !project.legacy) || (workdir && !workdir.legacy) ? undefined :
    { directory: root, source: identity('legacy') };
  // The host's verified assistant can change builds without changing the Bot.
  // Keep the actual build in the live target to retire a replaced running app.
  if (instance && folder && workdir && !store && project && id === DEVELOPER_ASSISTANT_PROJECT_ID &&
    manifest.id === id && manifest.distribution?.kind === 'release' && await verifiedAssistant?.(root, project.live)) {
    return { id, name, directory: folder, source: JSON.stringify(['builtin-assistant', instance.id, workdir.stable]), legacy };
  }
  const source = identity('stable');
  return { id, name, directory: root, source, ...(legacy && source !== legacy.source && { legacy }) };
}
