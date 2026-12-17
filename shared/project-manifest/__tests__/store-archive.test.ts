import { expect, it } from 'vitest';
import { archivePathKey, ProjectArchiveError } from '../archive-node';
import { createStoreArchiveReader } from '../store-archive';

function read(path: string, size = 0) {
  return createStoreArchiveReader({ archivePathKey, ProjectArchiveError,
    readProjectArchive: () => [{ path, type: 'file', data: Buffer.alloc(size) }],
  })(Buffer.alloc(0));
}

it.each(['docs/CON.log', 'files/name:stream', 'files/aux', 'dir./main.ts', '.SteamHarness/download.json'])(
  'rejects a path Studio cannot install: %s', path => expect(() => read(path)).toThrow(/path/));

it('accepts portable names and enforces the installer manifest size limit', () => {
  expect(read('docs/console.md')).toHaveLength(1);
  expect(() => read('steamharness.json', 2_000_000)).toThrow(/too large/);
});
