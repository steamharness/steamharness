import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const compiled = await build({ stdin: { contents: `export { readProjectManifestFromDirectory } from '@steamharness/project-manifest/node';
  export {compareProjectCapabilities,PROJECT_CAPABILITIES} from '@steamharness/project-manifest';`, resolveDir: root }, bundle: true, platform: 'node', format: 'esm', write: false });
const { readProjectManifestFromDirectory, compareProjectCapabilities, PROJECT_CAPABILITIES } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
test('the inventory example has compatible declarations, not a machine binding',async()=>{
  const inventory = JSON.parse(await readFile(path.join(root,'config/capabilities.json'),'utf8'));
  assert.deepEqual(inventory.projectDependencies,{manifest:['imports','exports'],selector:'entries.project',types:Object.keys(PROJECT_CAPABILITIES)});
  const [consumer,provider] = await Promise.all(['consumer','provider'].map(async name=>{
    const directory = path.join(root,'examples/project-dependencies',name);
    const manifest = await readProjectManifestFromDirectory(directory);
    await access(path.join(directory,manifest.entries[0].entry));
    return manifest;
  }));
  assert.notEqual(consumer.projectId,provider.projectId);
  assert.deepEqual(compareProjectCapabilities(consumer.imports.inventory,provider.exports),[]);
});
for (const relative of ['examples/bot', 'examples/workflow', 'examples/kanban', 'examples/kanban-bot', 'examples/kanban-workflow', 'examples/kanban-kanban', 'examples/bot-kanban', 'examples/bot-workflow', 'examples/bot-bot', 'examples/workflow-workflow', 'examples/workflow-bot', 'examples/workflow-kanban', 'examples/orbit-dispatch', 'tests/fixtures/conversation-features', 'tests/fixtures/parameter-layout']) {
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
