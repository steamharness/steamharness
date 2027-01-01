import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { transform } from 'esbuild';
import { prepareDesktopWorkbench } from '../scripts/desktop-workbench.mjs';

test('minified Git sync counters keep the desktop startup bundle within Latin-1', async () => {
  const scm = new URL('../upstream/vscode/src/vs/workbench/contrib/scm/browser/studioGitSCM.ts', import.meta.url);
  const { code } = await transform(await readFile(scm, 'utf8'), {
    loader: 'ts', target: 'es2024', minify: true, tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
  });
  // esbuild escapes string literals by default, but preserves regex literals.
  assert.doesNotMatch(code, /[^\x00-\xff]/u);
});

async function fixture(t) {
  const kernel = await mkdtemp(path.join(tmpdir(), 'Studio 调试 '));
  t.after(() => rm(kernel, { recursive: true, force: true }));
  const root = path.join(kernel, 'out/studio-desktop');
  const build = path.join(kernel, '.build/build-fast');
  const source = path.join(kernel, 'out/vs/workbench');
  await mkdir(build, { recursive: true });
  await mkdir(source, { recursive: true });
  const setState = dirty => writeFile(path.join(build, 'state.json'), JSON.stringify({
    schema: 2, recipe: 4, environment: 'test', client: { head: 'same-commit', dirty },
  }));
  await setState({});
  const entry = path.join(source, 'workbench.desktop.main.js');
  await writeFile(entry, "import './first.css'; export { main } from './desktop.js';");
  const desktop = path.join(source, 'desktop.js');
  await writeFile(desktop, "export function main() { return 'original'; }");
  await writeFile(path.join(source, 'first.css'), "body { background-image: url('./image.svg'); }");
  await writeFile(path.join(source, 'image.svg'), '<svg/>');
  const generate = async () => path.join(root, await prepareDesktopWorkbench(kernel));
  return { root, desktop, entry, setState, generate, build };
}

test('the desktop cache includes CSS and assets, reuses a verified build and follows local edits at the same HEAD', async t => {
  const f = await fixture(t);
  const first = await f.generate();
  const script = path.join(first, 'workbench.js');
  const module = await import(pathToFileURL(script));
  assert.equal(module.main(), 'original');
  const assets = await readdir(first);
  const icon = assets.find(name => name.endsWith('.svg'));
  assert.ok(icon && (await readFile(path.join(first, 'workbench.css'), 'utf8')).includes(icon));
  const originalTime = (await stat(script)).mtimeMs;
  assert.equal(await f.generate(), first);
  assert.equal((await stat(script)).mtimeMs, originalTime);
  await writeFile(f.desktop, "export function main() { return 'edited'; }");
  await f.setState({ 'src/desktop.ts': 'new fingerprint' });
  const second = await f.generate();
  assert.notEqual(first, second);
  assert.equal((await import(pathToFileURL(path.join(second, 'workbench.js')))).main(), 'edited');
  assert.ok((await stat(script)).isFile(), 'the previous generation remains readable');
});

test('a missing asset or damaged bundle is rebuilt and an unavailable snapshot cannot select stale output', async t => {
  const f = await fixture(t);
  const dir = await f.generate();
  const script = path.join(dir, 'workbench.js');
  const bytes = await readFile(script);
  const media = path.join(dir, (await readdir(dir)).find(name => name.endsWith('.svg')));
  await rm(media);
  assert.equal(await f.generate(), dir);
  assert.equal(await readFile(media, 'utf8'), '<svg/>');
  await writeFile(script, Buffer.alloc(bytes.length));
  await f.generate();
  assert.deepEqual(await readFile(script), bytes);
  await rm(path.join(f.build, 'state.json'));
  await assert.rejects(f.generate, { code: 'ENOENT' });
});

test('concurrent desktop launches publish a complete generation and never cache an unresolved entry', async t => {
  const f = await fixture(t);
  const paths = await Promise.all([f.generate(), f.generate()]);
  assert.equal(paths[0], paths[1]);
  await f.setState({ 'src/desktop.ts': 'broken' });
  await writeFile(f.entry, "import 'unresolved-contribution'; export function main() {}");
  await assert.rejects(f.generate, /standalone main/);
  assert.deepEqual(await readdir(f.root), [path.basename(paths[0])]);
});
