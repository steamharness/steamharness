import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { nodeDeviceIdentity } from '../node';

test('CLI and CLI Web share a per-profile, issuer and channel identifier even on concurrent first login', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'sh-device-'));
  try {
    const [one, two] = await Promise.all([
      nodeDeviceIdentity(root, 'http://localhost:7126', 'cli', 'dev', 'cli'),
      nodeDeviceIdentity(root, 'http://127.0.0.1:7126', 'cli', 'dev', 'cli-web'),
    ]);
    expect(one.instanceId).toBe(two.instanceId);
    expect(two.entry).toBe('cli-web');
    expect((await nodeDeviceIdentity(root, 'http://localhost:7127', 'cli', 'dev')).instanceId).not.toBe(one.instanceId);
    expect((await nodeDeviceIdentity(root, 'http://localhost:7126', 'studio', 'dev')).instanceId).not.toBe(
      one.instanceId,
    );
    expect((await nodeDeviceIdentity(root, 'http://localhost:7126', 'cli', 'main')).instanceId).not.toBe(
      one.instanceId,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
