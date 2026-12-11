import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, platform } from 'node:os';
import path from 'node:path';
import { normalizeAuthServer, type DeviceIdentity } from './index';

/** A profile-local marker survives logout. Never transmit a hardware identifier. */
export async function nodeDeviceIdentity(
  directory: string,
  issuer: string,
  client: 'studio' | 'cli',
  channel: string,
  entry?: 'cli' | 'cli-web',
): Promise<DeviceIdentity> {
  const scope = createHash('sha256')
    .update(JSON.stringify([normalizeAuthServer(issuer), client, channel]))
    .digest('hex');
  const file = path.join(directory, `device-${scope}.id`);
  let instanceId: string;
  try {
    instanceId = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const candidate = randomUUID(),
      tmp = `${file}.${candidate}.tmp`;
    try {
      await writeFile(tmp, candidate, { mode: 0o600, flag: 'wx' });
      // The winner publishes a complete marker even when two CLI processes start together.
      try {
        await link(tmp, file);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
      instanceId = await readFile(file, 'utf8');
    } finally {
      await rm(tmp, { force: true });
    }
  }
  const system = platform();
  return {
    instanceId,
    client,
    name: hostname(),
    os: system === 'darwin' ? 'macOS' : system === 'win32' ? 'Windows' : system === 'linux' ? 'Linux' : system,
    ...(entry ? { entry } : {}),
  };
}
