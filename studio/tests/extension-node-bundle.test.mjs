import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { compileFunction } from 'node:vm';
import { buildStudioNode } from '../scripts/node-extension-build.mjs';

test('the desktop extension entry loads without any unbundled relative modules', async () => {
  const build = await buildStudioNode({ entryPoints: ['extensions/studio-workstation/src/extension-node.ts'],
    bundle: true, target: 'node22', format: 'cjs', external: ['vscode'], write: false });
  const load = createRequire(import.meta.url), entry = { exports: {} };
  // The extension host provides vscode. Everything else must resolve just as it would in the staged entrypoint.
  compileFunction(build.outputFiles[0].text, ['module', 'exports', 'require', '__dirname', '__filename'])(entry, entry.exports,
    name => name === 'vscode' ? {} : load(name), import.meta.dirname, import.meta.filename);
  assert.equal(typeof entry.exports.activate, 'function');
});
