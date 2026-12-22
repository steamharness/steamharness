import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { register } from 'tsx/esm/api';

register();
const { resolveProjectCli } = await import('../extensions/studio-workstation/src/workflow-cli-process.ts');
const { hasImportedRuntime } = await import('../extensions/studio-workstation/src/project-import-runtime-node.ts');
const { installProjectDependencies } = await import('../extensions/studio-workstation/src/project-create-node.ts');

test('reopening a Studio project changes the host pair without installing packages or accepting ancestor packages', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'studio follow '));
  const directory = path.join(root, 'project');
  const previous = process.env.STEAMHARNESS_STUDIO_PROJECT_MODULES;
  t.after(async () => {
    if (previous === undefined) delete process.env.STEAMHARNESS_STUDIO_PROJECT_MODULES;
    else process.env.STEAMHARNESS_STUDIO_PROJECT_MODULES = previous;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(directory);
  await writeFile(path.join(directory, 'steamharness.json'), '{}');
  const manifest = path.join(directory, 'package.json');
  const contents = JSON.stringify({ steamharnessRuntimeSource: 'studio' });
  await writeFile(manifest, contents);
  const pair = async (parent, version) => {
    const modules = path.join(parent, 'node_modules');
    for (const name of ['steamharness', '@steamharness/cli']) {
      const dest = path.join(modules, name);
      await mkdir(dest, { recursive: true });
      await writeFile(path.join(dest, 'package.json'), JSON.stringify({ name, version, bin: './index.js',
        exports: { '.': { types: './index.d.ts', import: './index.js' }, './agent': { types: './agent.d.ts', import: './index.js' } } }));
      await writeFile(path.join(dest, 'index.js'), '');
      await writeFile(path.join(dest, 'index.d.ts'), 'export declare const sdk: string;');
      await writeFile(path.join(dest, 'agent.d.ts'), 'export declare const bot: string;');
    }
    return modules;
  };
  await pair(root, '0.1.0');
  for (const version of ['1.0.0', '1.1.0']) {
    const modules = await pair(path.join(root, version), version);
    process.env.STEAMHARNESS_STUDIO_PROJECT_MODULES = modules;
    assert.equal((await resolveProjectCli(directory)).version, version);
    assert.equal(await hasImportedRuntime(directory), true);
    await installProjectDependencies({ directory, env: { PATH: '' }, signal: AbortSignal.timeout(3000), log: assert.fail });
    assert.equal(await readFile(manifest, 'utf8'), contents);
    await assert.rejects(readFile(path.join(directory, 'node_modules')), { code: 'ENOENT' });
  }
  const plugin = path.join(root, 'extension/node_modules/@steamharness/studio-types');
  await mkdir(plugin, { recursive: true });
  await cp('extensions/studio-workstation/runtime/studio-types.cjs', path.join(plugin, 'index.js'));
  const file = path.join(directory, 'index.ts');
  const requests = [
    ['open', { file, fileContent: 'import { sdk } from "steamharness";\nimport { bot } from "steamharness/agent";' }],
    ['definition', { file, line: 1, offset: 25 }],
    ['definition', { file, line: 2, offset: 25 }],
  ];
  const out = execFileSync(process.execPath, ['node_modules/typescript/lib/tsserver.js', '--globalPlugins',
    '@steamharness/studio-types', '--pluginProbeLocations', path.join(root, 'extension'), '--disableAutomaticTypingAcquisition'], {
    input: requests.map(([command, args], i) => JSON.stringify({ seq: i + 1, type: 'request', command, arguments: args })).join('\n') + '\n',
    encoding: 'utf8', timeout: 25_000,
  });
  const definitions = out.split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line))
    .filter(message => message.command === 'definition').map(message => message.body[0].file);
  assert.equal(definitions.length, 2);
  assert.match(definitions[0], /1\.1\.0\/node_modules\/steamharness\/index\.d\.ts$/);
  assert.match(definitions[1], /1\.1\.0\/node_modules\/steamharness\/agent\.d\.ts$/);
  await rm(path.join(process.env.STEAMHARNESS_STUDIO_PROJECT_MODULES, 'steamharness/index.js'));
  await assert.rejects(resolveProjectCli(directory), { code: 'runtime-packages-unavailable' });
  await writeFile(manifest, '{}');
  assert.equal(await hasImportedRuntime(directory), false);
  assert.equal((await resolveProjectCli(directory)).version, '0.1.0');
});
