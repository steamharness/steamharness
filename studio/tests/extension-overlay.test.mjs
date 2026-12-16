import assert from 'node:assert/strict';
import { test } from 'node:test';
import { context } from 'esbuild';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { overlayExtensionBuildPlugin, stageOverlayExtension } from '../scripts/extension-overlay.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'studio-overlay-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), stage = path.join(root, 'stage');
  await fs.mkdir(path.join(source, 'dist/document-preview'), { recursive: true });
  await fs.mkdir(stage);
  await fs.writeFile(path.join(stage, 'package.json'), '{"edition":"overlay"}');
  await fs.writeFile(path.join(source, 'dist/extension.js'), 'module.exports = "first";');
  await fs.writeFile(path.join(source, 'dist/extension-web.js'), 'module.exports = "web";');
  await fs.writeFile(path.join(source, 'dist/document-preview/main.js'), 'first renderer');
  return { root, source, stage };
}

test('overlay migration keeps executable paths owned and preview assets linked to subsequent builds', async t => {
  const { source, stage } = await fixture(t);
  await fs.symlink(path.join(source, 'dist'), path.join(stage, 'dist'), process.platform === 'win32' ? 'junction' : 'dir');
  await stageOverlayExtension(source, stage);
  for (const name of ['extension.js', 'extension-web.js']) {
    assert.equal(path.relative(await fs.realpath(stage), await fs.realpath(path.join(stage, 'dist', name))), path.join('dist', name));
    assert.equal(await fs.readFile(path.join(stage, 'dist', name), 'utf8'), await fs.readFile(path.join(source, 'dist', name), 'utf8'));
  }
  await fs.writeFile(path.join(source, 'dist/document-preview/main.js'), 'updated renderer');
  assert.equal(await fs.readFile(path.join(stage, 'dist/document-preview/main.js'), 'utf8'), 'updated renderer');
  assert.equal(await fs.readFile(path.join(stage, 'package.json'), 'utf8'), '{"edition":"overlay"}');
});

test('restaging repairs legacy template, localization and preview links after the source moves', async t => {
  const { root, source, stage } = await fixture(t);
  await fs.writeFile(path.join(source, 'dist/project-templates.mjs'), 'export default ["workflow-starter"];');
  await fs.writeFile(path.join(source, 'package.nls.json'), '{"displayName":"Studio"}');
  await fs.mkdir(path.join(stage, 'dist'));
  for (const file of ['package.nls.json', 'dist/project-templates.mjs']) {
    if (process.platform === 'win32') await fs.link(path.join(source, file), path.join(stage, file));
    else await fs.symlink(path.join(source, file), path.join(stage, file), 'file');
  }
  await fs.symlink(path.join(source, 'dist/document-preview'), path.join(stage, 'dist/document-preview'), process.platform === 'win32' ? 'junction' : 'dir');
  const moved = path.join(root, 'moved-source');
  await fs.rename(source, moved);
  // One old link still resolves, but it belongs to a different checkout now.
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'package.nls.json'), '{"displayName":"Old"}');

  await Promise.all(['extension.js', 'extension-web.js'].map(entry => stageOverlayExtension(moved, stage, [entry])));
  assert.deepEqual((await import(pathToFileURL(path.join(stage, 'dist/project-templates.mjs')).href)).default, ['workflow-starter']);
  assert.equal(JSON.parse(await fs.readFile(path.join(stage, 'package.nls.json'), 'utf8')).displayName, 'Studio');
  assert.equal(await fs.readFile(path.join(stage, 'dist/document-preview/main.js'), 'utf8'), 'first renderer');
  assert.equal(JSON.parse(await fs.readFile(path.join(source, 'package.nls.json'), 'utf8')).displayName, 'Old');
});

test('new overlay asset links survive moving the checkout', async t => {
  const { root, source, stage } = await fixture(t);
  await fs.writeFile(path.join(source, 'package.nls.json'), '{"displayName":"Studio"}');
  await stageOverlayExtension(source, stage);
  const checkout = path.join(root, 'moved-checkout');
  await fs.mkdir(checkout);
  await fs.rename(source, path.join(checkout, 'source'));
  const movedStage = path.join(checkout, 'stage');
  await fs.rename(stage, movedStage);
  // Windows directory junctions are absolute and get refreshed during prepare.
  if (process.platform === 'win32') await stageOverlayExtension(path.join(checkout, 'source'), movedStage);
  assert.equal(await fs.readFile(path.join(movedStage, 'package.nls.json'), 'utf8'), '{"displayName":"Studio"}');
  assert.equal(await fs.readFile(path.join(movedStage, 'dist/document-preview/main.js'), 'utf8'), 'first renderer');
});

test('assets resolve when the staging directory is reached through a directory alias', async t => {
  const { root, source, stage } = await fixture(t);
  const physical = path.join(root, 'nested', 'checkout', 'stage');
  await fs.mkdir(path.dirname(physical), { recursive: true });
  await fs.rename(stage, physical);
  await fs.symlink(physical, stage, process.platform === 'win32' ? 'junction' : 'dir');
  await fs.writeFile(path.join(source, 'package.nls.json'), '{"displayName":"Studio"}');
  // Read the actual registered path, rather than realpath() first. On Windows
  // the kernel can reject a relative file symlink opened through a junction.
  const accountScript = 'dist/account-ui.js';
  await fs.writeFile(path.join(source, accountScript), 'initial settings');
  await fs.writeFile(path.join(source, 'dist/account-ui.css'), 'initial styles');
  await stageOverlayExtension(source, stage);
  for (const file of ['package.nls.json', accountScript, 'dist/account-ui.css', 'dist/document-preview/main.js']) {
    assert.deepEqual(await fs.readFile(path.join(stage, file)), await fs.readFile(path.join(source, file)));
  }
  const script = path.join(source, accountScript);
  await fs.writeFile(script, 'watched settings');
  assert.equal(await fs.readFile(path.join(stage, accountScript), 'utf8'), 'watched settings');
  await fs.writeFile(`${script}.next`, 'rebuilt settings');
  await fs.rename(`${script}.next`, script);
  await stageOverlayExtension(source, physical, []);
  assert.equal(await fs.readFile(path.join(stage, accountScript), 'utf8'), 'rebuilt settings');
});

test('webview assets stay inside the staged root so VS Code serves settings and preview resources', async t => {
  const { source, stage } = await fixture(t);
  await fs.writeFile(path.join(source, 'dist/account-ui.js'), 'settings script');
  await fs.writeFile(path.join(source, 'dist/account-ui.css'), 'settings styles');
  await fs.mkdir(path.join(source, 'dist/codicons'), { recursive: true });
  await fs.writeFile(path.join(source, 'dist/codicons/codicon.css'), 'icon styles');
  // Older stages linked the whole output directory to the source checkout.
  await fs.symlink(path.join(source, 'dist'), path.join(stage, 'dist'), process.platform === 'win32' ? 'junction' : 'dir');
  await stageOverlayExtension(source, stage);
  const root = await fs.realpath(path.join(stage, 'dist'));
  for (const asset of ['dist/account-ui.js', 'dist/account-ui.css', 'dist/codicons/codicon.css', 'dist/document-preview/main.js']) {
    const resolved = await fs.realpath(path.join(stage, asset));
    assert.equal(path.relative(root, resolved), path.join(...asset.split('/').slice(1)), 'Webview resources must resolve inside the localResourceRoots directory');
    assert.equal(await fs.readFile(resolved, 'utf8'), await fs.readFile(path.join(source, asset), 'utf8'));
  }
  // Rebuilds that replace an output update the staged asset on the next preparation.
  await fs.writeFile(path.join(source, 'dist/account-ui.js.next'), 'rebuilt settings');
  await fs.rename(path.join(source, 'dist/account-ui.js.next'), path.join(source, 'dist/account-ui.js'));
  await stageOverlayExtension(source, stage, []);
  assert.equal(await fs.readFile(path.join(stage, 'dist/account-ui.js'), 'utf8'), 'rebuilt settings');
  // Outputs removed from the source do not linger in the stage.
  await fs.rm(path.join(source, 'dist/account-ui.css'));
  await stageOverlayExtension(source, stage, []);
  await assert.rejects(fs.access(path.join(stage, 'dist/account-ui.css')), { code: 'ENOENT' });
});

test('successful extension rebuilds update the staged entry while a failed rebuild preserves its last working bundle', async t => {
  const { source, stage } = await fixture(t);
  await stageOverlayExtension(source, stage);
  const entry = path.join(source, 'entry.cjs'), output = path.join(source, 'dist/extension.js');
  await fs.writeFile(entry, 'module.exports = "first";');
  const builder = await context({ entryPoints: [entry], outfile: output, bundle: true, platform: 'node', format: 'cjs',
    logLevel: 'silent', plugins: [overlayExtensionBuildPlugin(source, stage, 'extension.js')] });
  t.after(() => builder.dispose());
  for (const value of ['second', 'third']) {
    await fs.writeFile(entry, `module.exports = ${JSON.stringify(value)};`);
    await builder.rebuild();
    assert.equal(await fs.readFile(path.join(stage, 'dist/extension.js'), 'utf8'), await fs.readFile(output, 'utf8'));
    assert.match(await fs.readFile(output, 'utf8'), new RegExp(value));
  }
  const working = await fs.readFile(path.join(stage, 'dist/extension.js'), 'utf8');
  await fs.writeFile(entry, 'module.exports = (');
  await assert.rejects(builder.rebuild());
  assert.equal(await fs.readFile(path.join(stage, 'dist/extension.js'), 'utf8'), working);
});

test('public extension builds do not create an overlay stage', async t => {
  const { source, root } = await fixture(t), stage = path.join(root, 'absent');
  const builder = await context({ entryPoints: [path.join(source, 'dist/extension.js')], outfile: path.join(source, 'rebuilt.js'),
    platform: 'node', logLevel: 'silent', plugins: [overlayExtensionBuildPlugin(source, stage, 'extension.js')] });
  t.after(() => builder.dispose());
  await builder.rebuild();
  await assert.rejects(fs.access(stage), { code: 'ENOENT' });
});
