import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

export function initPatchRepository(directory) {
  const git = args => execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-q']);
  // The expected files are raw Git blobs. Preserve their line endings on Windows.
  git(['config', '--local', 'core.autocrlf', 'false']);
  return git;
}

export function assertReplayFile(file, actual, expected) {
  // Node's assertion diff can exhaust memory expanding large buffers byte by byte.
  assert.ok(isDeepStrictEqual(actual, expected), `Patch replay differs at ${file}`);
}
