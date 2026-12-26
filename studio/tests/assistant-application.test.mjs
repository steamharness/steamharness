import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildStudioNode as build } from '../scripts/node-extension-build.mjs';
import fs, { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createAssistantDependencyFixture } from './assistant-dependency-fixture.mjs';

const compiled = await build({ entryPoints: ['extensions/studio-workstation/src/assistant-application.ts'], bundle: true, platform: 'node', format: 'esm', write: false,
  banner: { js: `import { createRequire as l10nRequire } from 'node:module'; const require = l10nRequire(${JSON.stringify(import.meta.url)});` } });
const { prepareAssistantApplication, assistantDependencySources } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);

test('desktop and installed Web use only the same bundled assistant, even with a development override', t => {
  const previous = process.env.STUDIO_STEAMHARNESS_SOURCE;
  t.after(() => { if (previous === undefined) delete process.env.STUDIO_STEAMHARNESS_SOURCE; else process.env.STUDIO_STEAMHARNESS_SOURCE = previous; });
  process.env.STUDIO_STEAMHARNESS_SOURCE = '/not-a-bundled-runtime';
  const app = path.resolve('Studio.app/Contents/Resources/app');
  const expected = [path.join(app, 'vendor/developer-assistant')];
  assert.deepEqual(assistantDependencySources(app, true), expected);
  assert.deepEqual(assistantDependencySources(path.join(app, 'vendor/studio-web'), true), expected);
});

test('the assistant owns its app and dependencies and never borrows the opened project runtime', async t => {
  const source = await createAssistantDependencyFixture(); t.after(source.dispose);
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-assistant-app-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const templateDir = path.join(directory, 'template');
  await mkdir(path.join(templateDir, 'skills/steamharness-generator'), { recursive: true });
  await writeFile(path.join(templateDir, 'package.json'), JSON.stringify({name:'assistant',type:'module',devDependencies:{steamharness:'link:../core'}}));
  await writeFile(path.join(templateDir, 'steamharness.json'), JSON.stringify({id:'a3aca697-b086-459b-84e4-d357ad2d9fb2',name:'steamharness assistant',version:'1.0.0'}));
  await writeFile(path.join(templateDir, 'index.ts'), 'export const executor = steamharness.defineExecutor({});');
  await writeFile(path.join(templateDir, 'skills/steamharness-generator/SKILL.md'), 'Assistant skill');
  await mkdir(path.join(templateDir, 'studio-control'));
  await writeFile(path.join(templateDir, 'studio-control/index.ts'), 'export const executor = steamharness.defineExecutor({ projectType: \'workflow\' });');
  const userProject = path.join(directory, 'opened-project');
  await mkdir(userProject);
  await writeFile(path.join(userProject, 'package.json'), JSON.stringify({ id: 'a-different-project', name: 'User project' }));
  const overlayTemplate = path.join(directory, 'overlay-template');
  await symlink(templateDir, overlayTemplate, process.platform === 'win32' ? 'junction' : 'dir');
  const options = { templateDir: overlayTemplate, storageDir: path.join(directory, 'storage'), dependencySources: [userProject, source.projectDir] };
  const [application, concurrent] = await Promise.all([prepareAssistantApplication(options), prepareAssistantApplication({ ...options, templateDir })]);
  assert.equal(application, concurrent, 'Two windows can initialize the same independent app safely.');
  assert.ok((await lstat(application)).isDirectory(), 'Only the template root is followed, not linked into the app cache.');
  assert.notEqual(application, userProject);
  assert.equal(await realpath(path.join(application, 'node_modules')), await realpath(path.join(source.projectDir, 'node_modules')));
  const manifest = JSON.parse(await readFile(path.join(application, 'package.json'), 'utf8'));
  assert.deepEqual(manifest.devDependencies, { 'steamharness': '2.3.4', '@steamharness/cli': '1.2.3' });
  assert.equal(manifest.dependencies, undefined);
  assert.equal(await readFile(path.join(application, 'skills/steamharness-generator/SKILL.md'), 'utf8'), 'Assistant skill');
  assert.equal(await readFile(path.join(application, 'studio-control/index.ts'), 'utf8'), await readFile(path.join(templateDir, 'studio-control/index.ts'), 'utf8'));
  assert.equal(await prepareAssistantApplication(options), application);
  await writeFile(path.join(templateDir, 'studio-control/index.ts'), 'export const executor = steamharness.defineExecutor({ projectType: \'workflow\', entrypoints: [] });');
  const updatedControl = await prepareAssistantApplication(options);
  assert.notEqual(updatedControl, application, 'Nested entry changes must invalidate the entire assistant template.');
  assert.notEqual(await readFile(path.join(application, 'studio-control/index.ts'), 'utf8'), await readFile(path.join(updatedControl, 'studio-control/index.ts'), 'utf8'));
  await assert.rejects(prepareAssistantApplication({ ...options, dependencySources: [userProject] }));
  await writeFile(path.join(templateDir, 'index.ts'), 'export const executor = steamharness.defineExecutor({ params: [] });');
  assert.notEqual(await prepareAssistantApplication(options), application, 'Updated assistant templates must use a fresh app without overwriting a running version.');
});

test('the first Windows launch publishes the assistant even if renames would keep failing', { skip: process.platform !== 'win32' }, async t => {
  const source = await createAssistantDependencyFixture(); t.after(source.dispose);
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-assistant-rename-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const templateDir = path.join(directory, 'template');
  const storageDir = path.join(directory, 'storage');
  await mkdir(templateDir);
  await writeFile(path.join(templateDir, 'package.json'), JSON.stringify({ name: 'assistant', type: 'module' }));
  await writeFile(path.join(templateDir, 'steamharness.json'), await readFile(path.join(source.projectDir, 'steamharness.json')));

  const rename = fs.rename;
  const blocked = t.mock.method(fs, 'rename', async () => {
    throw Object.assign(new Error('Build directory is locked for the whole launch'), { code: 'EPERM' });
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const options = { templateDir, storageDir, dependencySources: [source.projectDir] };
  const application = await prepareAssistantApplication(options);
  assert.equal(await prepareAssistantApplication(options), application);
  assert.equal(blocked.mock.callCount(), 0);
  assert.match(path.basename(application), /^[a-f0-9]{24}$/);
  const builds = path.dirname(application);
  const entries = await readdir(builds, { withFileTypes: true });
  assert.equal(entries.length, 2);
  const index = entries.find(entry => entry.isSymbolicLink());
  assert.ok(index);
  const published = path.join(builds, index.name);
  assert.equal(await realpath(published), await realpath(application));
  await rm(published);
  await rename(application, published);
  assert.equal(await prepareAssistantApplication(options), published, 'Existing builds from earlier versions still work.');
  assert.deepEqual(await readdir(builds), [path.basename(published)]);

  await rm(published, { recursive: true });
  await symlink(application, published, 'junction');
  const [recovered, concurrent] = await Promise.all([prepareAssistantApplication(options), prepareAssistantApplication(options)]);
  assert.equal(concurrent, recovered);
  assert.notEqual(recovered, published);
  assert.equal(await prepareAssistantApplication(options), recovered);
  assert.equal((await lstat(published)).isSymbolicLink(), true);
});
