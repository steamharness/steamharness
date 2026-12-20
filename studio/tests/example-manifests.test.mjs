import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const compiled = await build({ stdin: { contents: "export { readProjectManifestFromDirectory } from '@steamharness/project-manifest/node';", resolveDir: root }, bundle: true, platform: 'node', format: 'esm', write: false });
const { readProjectManifestFromDirectory } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
for (const relative of ['examples/bot', 'examples/workflow', 'examples/kanban', 'examples/kanban-bot', 'examples/kanban-workflow', 'examples/kanban-kanban', 'examples/bot-kanban', 'examples/bot-workflow', 'examples/bot-bot', 'examples/workflow-workflow', 'examples/workflow-bot', 'examples/workflow-kanban', 'tests/fixtures/conversation-features', 'tests/fixtures/parameter-layout']) {
  test(`${relative} declares a runnable entry`, async () => {
    const directory = path.join(root, relative);
    const manifest = await readProjectManifestFromDirectory(directory, {});
    assert.ok(manifest.entries.some(entry => entry.entryId === manifest.defaultEntry));
    for (const entry of manifest.entries) {
      await access(path.join(directory, entry.root, entry.type === 'kanban' ? 'build.mjs' : entry.entry));
      if (entry.configuration) await access(path.join(directory, entry.root, entry.configuration));
    }
  });
}
