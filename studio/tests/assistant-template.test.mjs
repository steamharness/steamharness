import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { register } from 'tsx/esm/api';
import { copyAssistantTemplate, linkedAssistantCliNeedsBuild } from '../scripts/assistant-template.mjs';

register();
const { resolveProjectEntry } = await import('../../shared/project-manifest/node.ts');

test('development refreshes an outdated linked CLI without changing independently installed project CLIs', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'studio-linked-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = path.join(root, 'cli'), project = path.join(root, 'assistant');
  const dependency = path.join(project, 'node_modules/@steamharness/cli');
  await mkdir(dependency, { recursive: true });
  await mkdir(path.join(cli,'src/web/ui'), { recursive: true });
  assert.equal(await linkedAssistantCliNeedsBuild(root, project), false);
  await rm(dependency, {recursive:true});
  await symlink(cli, dependency, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await linkedAssistantCliNeedsBuild(root, project), true);
  await mkdir(path.join(cli, 'dist/web'), { recursive: true });
  for (const file of ['src/web.ts','src/web/ui/main.ts','dist/index.js','dist/web/workflow-ui.js','dist/web/workflow-ui.css']) {
    await writeFile(path.join(cli, file), '');
    const time = file.startsWith('src') ? 1000 : 2000;
    await utimes(path.join(cli, file), time, time);
  }
  assert.equal(await linkedAssistantCliNeedsBuild(root, project), false);
  await utimes(path.join(cli, 'src/web/ui/main.ts'), 3000, 3000);
  assert.equal(await linkedAssistantCliNeedsBuild(root, project), true);
});

test('assistant bundles resolve every registered entry', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'studio-assistant-template-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'source'), destination = path.join(directory, 'bundle');
  await mkdir(path.join(source, 'studio-control'), { recursive: true });
  await mkdir(path.join(source, 'skills'), { recursive: true });
  const manifest = { id: 'a3aca697-b086-459b-84e4-d357ad2d9fb2', name: 'Assistant', version: '0.1.9',
    defaultEntry: 'main', entries: [
      { entryId: 'main', name: 'Assistant', type: 'bot', root: '.', entry: 'index.ts', configuration: 'configuration.json' },
      { entryId: 'studio-control', root: 'studio-control' },
    ],
  };
  const child = { name: 'Control', type: 'workflow', entry: 'index.ts', configuration: 'configuration.json', projectCard: { icon: 'cpu' } };
  const files = { 'package.json': JSON.stringify({ name: 'assistant-npm', version: '9.0.0', type: 'module' }),
    'steamharness.json': JSON.stringify(manifest), 'studio-control/steamharness.json': JSON.stringify(child),
    'config.json': JSON.stringify({ version: 1 }),
    'configuration.json': '{"version":1,"fields":[]}', 'index.ts': 'export {};',
    'studio-control/index.ts': 'export {};', 'studio-control/configuration.json': '{"version":1,"fields":[]}',
    'skills/SKILL.md': 'Assistant skills', '.env': 'PRIVATE_VALUE=excluded', 'vitest.config.ts': 'export {};',
  };
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(source, name), content);
  await mkdir(destination); await writeFile(path.join(destination, 'stale.ts'), 'obsolete');
  await copyAssistantTemplate(source, destination);
  const main = await resolveProjectEntry(destination, 'main');
  assert.equal(main.manifest.name, 'Assistant');
  assert.equal(main.manifest.version, '0.1.9');
  assert.equal((await resolveProjectEntry(destination, 'studio-control')).registration.projectCard.icon, 'cpu');
  for (const name of ['steamharness.json', 'studio-control/steamharness.json']) {
    assert.equal(await readFile(path.join(destination, name), 'utf8'), files[name]);
  }
  for (const entryId of ['main', 'studio-control']) {
    const entry = await resolveProjectEntry(destination, entryId);
    assert.equal(await readFile(entry.modulePath, 'utf8'), 'export {};');
    assert.equal(await readFile(entry.configurationPath, 'utf8'), files['configuration.json']);
  }
  assert.equal(await readFile(path.join(destination, 'skills/SKILL.md'), 'utf8'), files['skills/SKILL.md']);
  const names = await readdir(destination);
  for (const excluded of ['.env', 'config.json', 'vitest.config.ts', 'stale.ts']) assert.equal(names.includes(excluded), false);
});
