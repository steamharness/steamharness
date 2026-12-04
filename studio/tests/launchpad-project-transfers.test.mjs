import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

async function load(window, file) {
  const entry = fileURLToPath(new URL(`../upstream/vscode/src/vs/${file}.ts`, import.meta.url));
  const { outputFiles } = await build({ entryPoints: [entry], bundle: true, platform: 'browser', format: 'iife', globalName: 'studio', write: false });
  return window.eval(`${outputFiles[0].text}\nstudio;`);
}

test('a library transfer shows real byte progress and clears account-specific rows', async t => {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  const { LaunchpadTransfers } = await load(window, 'workbench/browser/studioLaunchpadTransfers');
  const view = new LaunchpadTransfers((en, zh) => zh);
  t.after(() => { view.dispose(); window.close(); });
  const row = { id: 'one', scope: 'owner', title: 'Folder assistant', version: '0.1.1', total: 1000, received: 0, stage: 'downloading' };
  view.setScope('owner');
  view.update(row);
  view.update({ ...row, received: 438 });
  assert.match(view.element.textContent, /Folder assistant · v0.1.1.*下载中 43%/);
  assert.equal(view.element.querySelector('progress').value, 438);
  view.update({ ...row, stage: 'verifying', received: 1000 });
  assert.match(view.element.textContent, /校验/);
  view.update({ ...row, stage: 'failed' });
  assert.match(view.element.textContent, /导入失败/);
  view.element.querySelector('button').click();
  assert.equal(view.element.hidden, true);
  view.update(row);
  view.update({ ...row, id: 'two' });
  assert.equal(view.element.children.length, 2);
  view.setScope('another');
  view.update({ ...row, stage: 'complete' });
  assert.equal(view.element.children.length, 0);
});

test('desktop import accepts only the current channel, Store entry and immutable version', async t => {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  t.after(() => window.close());
  const { parseStudioStoreImport } = await load(window, 'platform/url/common/studioStoreImport');
  const id = '5a8475bf-c977-408d-9e97-f35d9ad5b8e8';
  const uri = { scheme: 'steamharness-studio-dev', authority: 'store', path: `/import/${id}/0.1.1`, query: '', fragment: '' };
  assert.equal(parseStudioStoreImport(uri, uri.scheme).entryId, id);
  assert.equal(parseStudioStoreImport(uri, uri.scheme).version, '0.1.1');
  for (const patch of [{scheme:'steamharness-studio'}, {authority:'other'}, {path:`/import/${id}/latest`}, {path:'/import/invalid/0.1.1'}, {query:'url=elsewhere'}, {fragment:'external'}]) {
    assert.equal(parseStudioStoreImport({ ...uri, ...patch }, uri.scheme), undefined);
  }
});
