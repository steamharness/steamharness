import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { resolveMonorepoRoot, readJSON } from '../scripts/distribution.mjs';
import { buildProjectTemplateBundle } from '../scripts/project-template-bundle.mjs';

register();
const { getProjectCardColorContrastRatio } = await import('@steamharness/project-card-metadata');
const { installProjectDependencies, installBundledProjectDependencies, projectTemplatesRuntime } = await import('../extensions/studio-workstation/src/project-create-node.ts');
const { createImportRuntimePreparer } = await import('../extensions/studio-workstation/src/project-import-runtime-node.ts');
const { readSidebarProjectEntries } = await import('../extensions/studio-workstation/src/project-sidebar-node.ts');

async function fixture(t, managers) {
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-package-manager-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin'); await mkdir(bin);
  for (const [name, script] of Object.entries(managers)) {
    const file = path.join(bin, name);
    await writeFile(file, `#!${process.execPath}\n${script}\n`); await chmod(file, 0o755);
  }
  await writeFile(path.join(directory, 'index.ts'), 'source stays available');
  let log = '';
  return { directory, env: { ...process.env, PATH: bin }, log: message => { log += message; }, get output() { return log; } };
}

test('exact bundled templates receive independent installed modules without a package manager', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'studio-offline-project-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const project = path.join(root, 'project'), bundle = path.join(root, 'bundle'), modules = path.join(root, 'installed');
  const archives = path.join(project, 'vendor', 'steamharness');
  await mkdir(bundle);
  await mkdir(archives, { recursive: true });
  const version = '1.2.3', packages = {}, devDependencies = {};
  for (const [key, name, file] of [['core', 'steamharness', 'steamharness.tgz'], ['cli', '@steamharness/cli', 'steamharness-cli.tgz']]) {
    const source = path.join(bundle, file);
    await writeFile(source, name);
    await cp(source, path.join(archives, file));
    packages[key] = { version, sha256: createHash('sha256').update(name).digest('hex') };
    devDependencies[name] = `file:./vendor/steamharness/${file}`;
    const installed = path.join(modules, name);
    await mkdir(installed, { recursive: true });
    await writeFile(path.join(installed, 'package.json'), JSON.stringify({ name, version }));
  }
  await writeFile(path.join(bundle, 'runtime-packages.json'), JSON.stringify({ schemaVersion: 2, packages }));
  await writeFile(path.join(modules, '.package-lock.json'), '{}');
  const manifest = path.join(project, 'package.json');
  const signal = new AbortController().signal;
  await writeFile(manifest, JSON.stringify({ devDependencies: { ...devDependencies, other: '1.0.0' } }));
  assert.equal(await installBundledProjectDependencies(project, bundle, modules, signal), false);
  await writeFile(manifest, JSON.stringify({ devDependencies }));
  assert.equal(await installBundledProjectDependencies(project, bundle, modules, signal), true);
  const installed = path.join(project, 'node_modules');
  assert.equal(JSON.parse(await readFile(path.join(installed, '@steamharness/cli/package.json'), 'utf8')).version, version);
  await assert.rejects(readFile(path.join(installed, '.package-lock.json')), { code: 'ENOENT' });
  await writeFile(path.join(installed, 'steamharness/package.json'), '{}');
  assert.equal(JSON.parse(await readFile(path.join(modules, 'steamharness/package.json'), 'utf8')).version, version);
});

test('dependency setup prefers pnpm with its cache and keeps shell punctuation in cwd', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t, { pnpm: `console.log(process.argv.slice(2).join(' ')); if (!process.argv.includes('--version')) console.log(process.cwd());`,
    npm: 'process.exit(99);' });
  const directory = path.join(f.directory, "project ' $() &"); await mkdir(directory);
  await installProjectDependencies({ ...f, directory, signal: new AbortController().signal });
  assert.match(f.output, /^pnpm install$/m);
  assert.match(f.output, /^install --prefer-offline --reporter=append-only$/m);
  assert.ok(f.output.includes(directory)); assert.ok(!/^npm install$/m.test(f.output));
});

test('missing pnpm falls back to npm and missing both managers reports a recoverable error', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t, { npm: 'console.log(process.argv.slice(2).join(" "));' });
  await installProjectDependencies({ ...f, signal: new AbortController().signal });
  assert.ok(f.output.includes('npm install')); assert.ok(f.output.includes('--no-audit --no-fund'));
  const missing = await fixture(t, {});
  await assert.rejects(installProjectDependencies({ ...missing, signal: new AbortController().signal }), { code: 'package-manager-missing' });
});

test('new projects ignore ancestor Corepack settings without changing caller environment or project files', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t, { pnpm: `
    if (process.env.COREPACK_ENABLE_PROJECT_SPEC !== '0' || process.env.COREPACK_ENABLE_AUTO_PIN !== '0') {
      console.error('This project is configured to use yarn by an ancestor'); process.exit(1);
    }
    console.log(process.argv.slice(2).join(' '));` });
  await writeFile(path.join(f.directory, 'package.json'), JSON.stringify({ packageManager: 'yarn@4.0.0' }));
  const directory = path.join(f.directory, 'new-project'); await mkdir(directory);
  const source = JSON.stringify({ name: 'new-project', private: true });
  await writeFile(path.join(directory, 'package.json'), source);
  const original = { ...f.env };
  await installProjectDependencies({ ...f, directory, signal: new AbortController().signal });
  assert.ok(f.output.includes('pnpm install')); assert.deepEqual(f.env, original);
  assert.equal(await readFile(path.join(directory, 'package.json'), 'utf8'), source);
});

test('explicit project package-manager settings remain available to Corepack', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t, { pnpm: `
    if (process.env.COREPACK_ENABLE_PROJECT_SPEC === '0') process.exit(1);
    console.log(process.argv.slice(2).join(' '));` });
  await writeFile(path.join(f.directory, 'package.json'), JSON.stringify({ packageManager: 'pnpm@10.15.1' }));
  delete f.env.COREPACK_ENABLE_PROJECT_SPEC;
  await installProjectDependencies({ ...f, signal: new AbortController().signal });
  assert.ok(f.output.includes('pnpm install'));
});

for (const manager of ['pnpm', 'npm']) test(`sealed ${manager} setup preserves the release and does not run lifecycle scripts`, { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t, { [manager]: 'console.log(process.argv.slice(2).join(" "));' });
  const directory = path.join(f.directory, 'release'), root = 'entries/main', entryId = 'main', id = '72e34bc3-7bbd-4d45-b38b-f941ff856424';
  await mkdir(path.join(directory, root), { recursive: true });
  for (const [file, value] of Object.entries({
    'steamharness.json': { id, name: 'Example', version: '1.0.0', entries: [{ entryId, root }], defaultEntry: entryId },
    'package.json': { name: 'example', packageManager: `${manager}@10.0.0`, scripts: { postinstall: 'exit 1' } },
    [`${root}/steamharness.json`]: { name: 'Main', type: 'workflow', entry: 'index.mjs' },
    [`${root}/structure.json`]: { version: 1, report: { projectId: id, entryId, projectType: 'workflow', entryName: 'Main', diagnostics: { violations: [] } }, scripts: { definedNodes: [], violations: [] } },
  })) await writeFile(path.join(directory, file), JSON.stringify(value));
  await writeFile(path.join(directory, root, 'index.mjs'), 'throw new Error("Must not execute");');
  const { readProjectReleaseSync, sealProjectRelease } = await import('@steamharness/project-manifest/release-node');
  const sealed = sealProjectRelease(directory, { kind: 'steamharness.project.release', version: 1, projectId: id, projectVersion: '1.0.0', buildId: '1'.repeat(64), inputHash: '2'.repeat(64), entries: [{ entryId, root, entry: 'index.mjs', structure: `${root}/structure.json` }] });
  const options = { ...f, directory, installedProject: { uri: pathToFileURL(directory).href, imported: [] }, signal: new AbortController().signal };
  await installProjectDependencies(options);
  assert.match(f.output, /--ignore-scripts/); assert.ok(f.output.includes(manager === 'pnpm' ? '--lockfile=false' : '--package-lock=false'));
  assert.deepEqual(readProjectReleaseSync(directory), sealed);
  await writeFile(path.join(directory, root, 'index.mjs'), 'modified');
  const before = f.output; await assert.rejects(installProjectDependencies(options), /integrity check failed/); assert.equal(f.output, before);
});

const sourceId = 'cf82d82c-7941-4294-b549-5dcccd0ae431';
const sourceReceipt = { kind: 'steamharness.download', version: 1, projectId: sourceId, projectVersion: '0.1.3' };
async function downloadedSource(t) {
  const f = await fixture(t, {});
  const { directory } = f;
  const managerCli = path.join(directory, 'bin', 'manager.cjs');
  await writeFile(managerCli, 'console.log(process.argv.slice(2).join(" "));');
  const runtime = { source: 'bundled', nodePath: process.execPath, npmCli: managerCli, pnpmCli: managerCli, pathEntries: [] };
  const uri = pathToFileURL(directory).href;
  const project = { id: sourceId, version: '0.1.3', name: 'Source Bot', entries: [{ entryId: 'main', name: 'Bot', type: 'bot', root: '.', entry: 'index.ts' }], defaultEntry: 'main' };
  await writeFile(path.join(directory, 'steamharness.json'), JSON.stringify(project));
  await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name: 'bot', private: true }));
  await mkdir(path.join(directory, '.steamharness'));
  return { f, project, uri, receipt: path.join(directory, '.steamharness', 'download.json'),
    install: (imported = []) => installProjectDependencies({ ...f, installedProject: { uri, imported }, runtime, signal: new AbortController().signal }) };
}

test('a Store source download opens with its own pnpm lock and no project install hooks', async t => {
  const { f, receipt, install } = await downloadedSource(t);
  await writeFile(receipt, JSON.stringify(sourceReceipt));
  const lock = path.join(f.directory, 'pnpm-lock.yaml');
  await writeFile(lock, 'lockfileVersion: "9.0"');
  await install();
  assert.match(f.output, /pnpm install/);
  for (const flag of ['--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile', '--ignore-workspace']) assert.ok(f.output.includes(flag));
  assert.equal(await readFile(lock, 'utf8'), 'lockfileVersion: "9.0"');
  await rm(lock);
  await install();
  assert.match(f.output, /--lockfile=false/);
});

test('a legacy source download can recover from matching account history and use npm ci', async t => {
  const { f, uri, project, install } = await downloadedSource(t);
  const history = [{ uri, id: project.id, name: project.name, version: project.version }];
  await writeFile(path.join(f.directory, 'package-lock.json'), '{}');
  for (const patch of [{ uri: `${uri}-other` }, { id: 'other' }, { version: '0.1.2' }]) {
    await assert.rejects(install([{ ...history[0], ...patch }]), /downloaded project is incomplete/i);
  }
  assert.equal(f.output, '');
  await install(history);
  assert.match(f.output, /npm install\nci /);
  assert.match(f.output, /--ignore-scripts/);
});

test('invalid download markers and damaged releases cannot select source recovery', async t => {
  const { f, project, receipt, install } = await downloadedSource(t);
  for (const marker of [null, { ...sourceReceipt, kind: 'unknown' }, { ...sourceReceipt, version: 2 },
    { ...sourceReceipt, projectId: 'wrong' }, { ...sourceReceipt, projectVersion: '0.1.2' }]) {
    await writeFile(receipt, JSON.stringify(marker));
    await assert.rejects(install(), /downloaded project is incomplete/i);
  }
  await writeFile(receipt, JSON.stringify(sourceReceipt));
  await writeFile(path.join(f.directory, 'steamharness.release.json'), '{');
  await assert.rejects(install(), SyntaxError);
  await rm(path.join(f.directory, 'steamharness.release.json'));
  await writeFile(path.join(f.directory, 'steamharness.json'), JSON.stringify({ ...project, distribution: { kind: 'release', version: 1 } }));
  await assert.rejects(install(), /downloaded project is incomplete/i);
  assert.equal(f.output, '');
});

test('an explicit npm project uses npm even when pnpm is installed', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t, { pnpm: 'process.exit(99);', npm: 'console.log(process.argv.slice(2).join(" "));' });
  await writeFile(path.join(f.directory, 'package.json'), JSON.stringify({ packageManager: 'npm@10.0.0' }));
  await installProjectDependencies({ ...f, signal: new AbortController().signal });
  assert.ok(f.output.includes('npm install'));
  assert.ok(!/^pnpm install$/m.test(f.output));
});

test('failed installation retains source and retries the same directory', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t, { pnpm: `if (!process.argv.includes('--version')) { console.error('registry unavailable'); process.exit(1); }` });
  await assert.rejects(installProjectDependencies({ ...f, signal: new AbortController().signal }), /registry unavailable/);
  assert.equal(await readFile(path.join(f.directory, 'index.ts'), 'utf8'), 'source stays available');
  await writeFile(path.join(f.directory, 'bin/pnpm'), `#!${process.execPath}\nconsole.log('ready');`);
  await installProjectDependencies({ ...f, signal: new AbortController().signal });
  assert.ok(f.output.includes('ready'));
});

test('cancellation stops lifecycle descendants before a retry can begin', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t, { pnpm: `
    if (process.argv.includes('--version')) { console.log('10.15.1'); }
    else {
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: 'ignore' });
      setTimeout(() => console.log('descendant:' + child.pid), 200);
      setInterval(() => {}, 1000);
    }` });
  const controller = new AbortController();
  const installing = installProjectDependencies({ ...f, signal: controller.signal });
  for (let i = 0; i < 100 && !/descendant:(\d+)/.test(f.output); i++) { await new Promise(resolve => setTimeout(resolve, 30)); }
  const pid = Number(/descendant:(\d+)/.exec(f.output)?.[1]); assert.ok(pid);
  controller.abort(); await assert.rejects(installing, { name: 'AbortError' });
  for (let i = 0; i < 50; i++) {
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') { return; } throw error; }
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.fail('A cancelled lifecycle script survived the installation.');
});

test('the shipped template runtime uses the host locale and exact bundled versions', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-template-runtime-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const extension = path.join(directory, 'extension'); await mkdir(path.join(extension, 'dist'), { recursive: true });
  await buildProjectTemplateBundle(path.resolve('vendor/project-templates'), path.join(extension, 'dist/project-templates.mjs'));
  const monorepo = await resolveMonorepoRoot();
  const [harness, cli] = await Promise.all(['core', 'cli'].map(name => readJSON(path.join(monorepo, name, 'package.json'))));
  await writeFile(path.join(extension, 'dist/project-template-versions.json'), JSON.stringify({ harness: harness.version, cli: cli.version }));
  const runtime = projectTemplatesRuntime(extension, 'zh-cn');
  const templates = await runtime.templates();
  assert.deepEqual(templates.map(template => template.id), ['workflow-starter', 'bot-starter', 'bot-llm', 'kanban-starter', 'workflow-hello', 'workflow-dev-server', 'kanban-shadcn']);
  await t.test('every template persists the high-contrast pair drawn for that creation', async t => {
    const random = t.mock.method(Math, 'random');
    const cards = new Map();
    for (const sample of [0.15, 0.75]) {
      random.mock.mockImplementation(() => sample);
      for (const { id, projectType } of templates) {
        const created = await runtime.create({ templateId: id, name: `${id}-${sample}`, parentDirectory: directory });
        const { projectCard } = JSON.parse(await readFile(path.join(created.directory, 'steamharness.json'), 'utf8'));
        assert.equal(projectCard.icon, { workflow: 'workflow', bot: 'bot', kanban: 'boxes' }[projectType]);
        assert.ok(getProjectCardColorContrastRatio(projectCard.iconColor, projectCard.iconBackgroundColor) >= 4.5);
        if (cards.has(id)) assert.notEqual(projectCard.iconBackgroundColor, cards.get(id));
        cards.set(id, projectCard.iconBackgroundColor);
      }
    }
  });
  assert.equal(templates[0].name, '\u5de5\u4f5c\u6d41');
  const english = await projectTemplatesRuntime(extension, 'en').templates();
  for (const catalog of [templates, english]) {
    assert.deepEqual(catalog.filter(template => template.projectType === 'bot').map(({ name, kind }) => [name, kind]), [
      ['Core Agent', 'starter'], ['Core LLM', 'starter'],
    ]);
  }
  assert.match(templates.find(template => template.id === 'bot-llm').description, /不启动 Agent 会话/u);
  assert.match(english.find(template => template.id === 'bot-llm').description, /without starting an Agent session/u);
  assert.equal(templates.find(template => template.id === 'kanban-shadcn').name, '港湾发布工作台 · shadcn/ui');
  assert.equal(english.find(template => template.id === 'kanban-shadcn').name, 'Harbor Release Workspace · shadcn/ui');
  for (const [templateId, engine] of [['bot-starter', 'agent'], ['bot-llm', 'llm']]) {
    const bot = await runtime.create({ templateId, name: templateId, parentDirectory: directory });
    assert.equal(bot.projectType, 'bot');
    assert.match(await readFile(path.join(bot.directory, 'index.ts'), 'utf8'), new RegExp(`steamharness\\.defineBot\\(\\{\\s*engine: "${engine}",`, 'u'));
    const [entry] = await readSidebarProjectEntries(bot.directory);
    assert.equal(entry.type, 'bot');
    assert.equal(entry.defaultEntry, true);
    assert.equal(entry.folderContext, engine === 'agent' ? true : undefined);
  }
  const input = { templateId: 'workflow-starter', name: 'Created', parentDirectory: directory };
  await runtime.validate(input);
  await assert.rejects(runtime.validate({ ...input, name: '../escape' }), { code: 'invalid-name' });
  await assert.rejects(runtime.validate({ ...input, name: 'CON' }), { code: 'invalid-name' });
  await assert.rejects(runtime.validate({ ...input, parentDirectory: 'relative' }), { code: 'invalid-parent' });
  await assert.rejects(runtime.validate({ ...input, parentDirectory: path.join(directory, 'missing') }), { code: 'invalid-parent' });
  await runtime.validate({ ...input, name: "中文 & ' $()" });
  const created = await runtime.create(input);
  await assert.rejects(runtime.validate(input), { code: 'directory-exists' });
  await assert.rejects(runtime.create(input), { code: 'directory-exists' });
  const manifest = JSON.parse(await readFile(path.join(created.directory, 'steamharness.json'), 'utf8'));
  const pkg = JSON.parse(await readFile(path.join(created.directory, 'package.json'), 'utf8'));
  assert.equal(pkg.steamharnessRuntimeSource, 'studio');
  assert.equal(pkg.devDependencies, undefined);
  const card = manifest.projectCard;
  assert.equal(card.icon, 'workflow');
  assert.ok(getProjectCardColorContrastRatio(card.iconColor, card.iconBackgroundColor) >= 4.5);
  assert.match(created.id, /^[a-f0-9-]{36}$/);
  assert.equal(manifest.id, created.id);
  const request = t.mock.method(globalThis, 'fetch', async url => {
    const name = decodeURIComponent(url.split('/').at(-1));
    const versions = ['1.1.0', '1.2.0', '1.10.0', name === 'steamharness' ? '1.11.0' : '1.12.0', '2.0.0-beta.1'];
    return Response.json({ name, versions: Object.fromEntries(versions.map(version => [version, { version }])) });
  });
  const independent = await runtime.create({ ...input, name: 'Independent' });
  assert.notEqual(independent.id, created.id);
  assert.equal(request.mock.callCount(), 0);
  for (const template of templates) {
    const npm = await runtime.create({ ...input, name: 'npm ' + template.id, templateId: template.id, dependencyMode: 'npm' });
    const pkg = JSON.parse(await readFile(path.join(npm.directory, 'package.json'), 'utf8'));
    assert.equal(pkg.devDependencies.steamharness, '1.10.0');
    assert.equal(pkg.devDependencies['@steamharness/cli'], '1.10.0');
    assert.equal(pkg.steamharnessRuntimeSource, undefined);
  }
  request.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  await assert.rejects(runtime.create({ ...input, name: 'Unavailable', dependencyMode: 'npm' }), { code: 'npm-runtime-unavailable' });
  await assert.rejects(readFile(path.join(directory, 'Unavailable/package.json')), { code: 'ENOENT' });
  request.mock.restore();

  const bundled = path.join(directory, 'local bundle');
  const local = projectTemplatesRuntime(extension, 'en', bundled);
  const localInput = { ...input, dependencyMode: 'fixed', name: 'Portable', templateId: 'bot-starter' };
  await assert.rejects(local.create(localInput), { code: 'runtime-packages-unavailable' });
  await mkdir(bundled);
  const packages = {};
  for (const [key, file] of [['core', 'steamharness.tgz'], ['cli', 'steamharness-cli.tgz']]) {
    await writeFile(path.join(bundled, file), file);
    packages[key] = { version: '9.8.7', sha256: createHash('sha256').update(file).digest('hex') };
  }
  const bundleMetadata = path.join(bundled, 'runtime-packages.json');
  await writeFile(bundleMetadata, JSON.stringify({ schemaVersion: 1, packages }));
  await assert.rejects(local.create(localInput), { code: 'runtime-packages-unavailable' });
  await writeFile(bundleMetadata, JSON.stringify({ schemaVersion: 2, packages }));
  const portable = await local.create(localInput);
  const [portableEntry] = await readSidebarProjectEntries(portable.directory);
  assert.equal(portableEntry.folderContext, true);
  const verifyPortableDependencies = async ({ directory }) => {
    const portableManifest = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
    assert.equal(Object.hasOwn(portableManifest, 'steamharnessRuntime'), false);
    assert.equal(portableManifest.devDependencies.steamharness, 'file:./vendor/steamharness/steamharness.tgz');
    assert.equal(portableManifest.devDependencies['@steamharness/cli'], 'file:./vendor/steamharness/steamharness-cli.tgz');
  };
  await verifyPortableDependencies(portable);
  for (const { id } of await local.templates()) {
    await verifyPortableDependencies(await local.create({ ...localInput, templateId: id, name: `Portable ${id}` }));
  }
  await writeFile(path.join(bundled, 'steamharness-cli.tgz'), 'damaged');
  await assert.rejects(local.create({ ...localInput, name: 'Damaged' }, undefined,
    async () => { assert.fail('Validation must precede Server id allocation'); }), { code: 'runtime-packages-unavailable' });
  await assert.rejects(readFile(path.join(directory, 'Damaged/package.json')), { code: 'ENOENT' });
  await local.validate({ ...localInput, name: 'Damaged' });
  await rm(bundled, { recursive: true });
  assert.equal(await readFile(path.join(portable.directory, 'vendor/steamharness/steamharness-cli.tgz'), 'utf8'), 'steamharness-cli.tgz');
});

test('the standalone snapshot matches CLI source when checked out together', async () => {
  const source = path.resolve('../cli/src');
  try { await readFile(path.join(source, 'project-templates.ts')); } catch (error) { if (error.code === 'ENOENT') { return; } throw error; }
  for (const file of ['project-templates.ts', 'project-runtime-packages.ts']) {
    assert.equal(await readFile(path.join('vendor/project-templates', file), 'utf8'), await readFile(path.join(source, file), 'utf8'));
  }
  const { readdir } = await import('node:fs/promises');
  for (const name of await readdir('vendor/project-templates/project-templates', { recursive: true, withFileTypes: true })) {
    if (!name.isFile()) { continue; }
    const relative = path.relative(path.resolve('vendor/project-templates/project-templates'), path.join(name.parentPath, name.name));
    assert.equal(await readFile(path.join(name.parentPath, name.name), 'utf8'), await readFile(path.join(source, 'project-templates', relative), 'utf8'), relative);
  }
});


test('a retained source copy prepares once on concurrent opens and a warm reopen does not call the manager', async t => {
  const { f, project, uri, receipt } = await downloadedSource(t);
  await writeFile(receipt, JSON.stringify(sourceReceipt));
  const manager = path.join(f.directory, 'bin', 'manager.cjs');
  await writeFile(manager, `const fs = require('node:fs');
    if (process.argv.includes('install')) {
      fs.appendFileSync('installs', '1');
      for (const name of ['steamharness', '@steamharness/cli']) {
        const dir = 'node_modules/' + name;
        fs.mkdirSync(dir, {recursive:true});
        fs.writeFileSync(dir+'/package.json', JSON.stringify({name, version:'1.0.0', bin:{steamharness:'cli.cjs'}}));
        fs.writeFileSync(dir+'/cli.cjs', '');
      }
    }`);
  const prepare = createImportRuntimePreparer();
  const options = { ...f, installedProject: { uri, imported:[] }, signal:new AbortController().signal,
    runtime:{source:'bundled', nodePath:process.execPath, npmCli:manager, pnpmCli:manager, pathEntries:[]} };
  const original = await readFile(path.join(f.directory,'steamharness.json'),'utf8');
  await Promise.all([prepare(options), prepare(options)]);
  await prepare(options);
  assert.equal(await readFile(path.join(f.directory,'installs'),'utf8'), '1');
  assert.equal(await readFile(path.join(f.directory,'steamharness.json'),'utf8'), original);
  await assert.rejects(prepare({ ...options, installedProject:{uri, imported:[], verifiedDownload:{id:project.id,version:'9.0.0'}} }), /incomplete/i);
  await rm(path.join(f.directory,'index.ts'));
  await assert.rejects(prepare(options), /ENOENT/);
});
