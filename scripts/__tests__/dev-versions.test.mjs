import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compareStableVersions, plannedVersion, prepareDevVersions } from '../dev-versions.mjs';

test('stable components compare numerically and only an equal base advances', () => {
  assert.equal(compareStableVersions('0.2.10', '0.2.9'), 1);
  assert.equal(plannedVersion('Core', '0.2.9', '0.2.9', true), '0.2.10');
  assert.equal(plannedVersion('Core', '1.0.0', '0.10.99', true), '1.0.0');
  assert.equal(plannedVersion('Studio', '0.10.0', '0.9.99', false), '0.10.0');
  assert.throws(() => plannedVersion('Core', '0.2.9', '0.2.9', false), /must be higher/);
  assert.throws(() => plannedVersion('Core', '0.2.9', '0.2.10', true), /Sync main/);
  for (const invalid of ['0.2.09', '0.2.9-dev.20261130001', '0.2.9\n', '0.2.9007199254740992']) {
    assert.throws(() => compareStableVersions(invalid, '0.2.9'), /stable X.Y.Z/);
  }
});

async function repository(t, coreDirectory = 'core') {
  const directory = await mkdtemp(path.join(tmpdir(), 'dev-versions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: directory, stdio: 'ignore' });
  const save = async (file, value) => {
    await mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await writeFile(path.join(directory, file), JSON.stringify(value));
  };
  const read = async file => JSON.parse(await readFile(path.join(directory, file), 'utf8'));
  git('init', '-b', 'main');
  git('config', 'user.name', 'Version Test');
  git('config', 'user.email', 'versions@example.invalid');
  await save(`${coreDirectory}/package.json`, { version: '0.2.9' });
  await save('cli/package.json', { version: '0.2.9', devDependencies: { steamharness: '0.2.9' },
    peerDependencies: { steamharness: '0.2.9' } });
  await save('studio/config/product.json', { studioVersion: '0.1.1', studioVersionSeries: 'studio', version: '1.141.0' });
  git('add', '--all');
  git('commit', '-m', 'main release');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('switch', '-c', 'dev');
  return { directory, git, read, save };
}

test('advance is idempotent, keeps SDK pins in sync, and ignores the VS Code version', async t => {
  const { directory, git, read } = await repository(t);
  await assert.rejects(prepareDevVersions({ directory }), /must be higher/);
  const first = await prepareDevVersions({ directory, advance: true });
  assert.deepEqual(first.dev, { sdk: '0.2.10', studio: '0.1.2' });
  assert.deepEqual(await prepareDevVersions({ directory, advance: true }), first);
  assert.deepEqual(await prepareDevVersions({ directory }), first);
  const cli = await read('cli/package.json');
  assert.equal(cli.version, '0.2.10');
  assert.equal(cli.devDependencies.steamharness, cli.version);
  assert.equal(cli.peerDependencies.steamharness, cli.version);
  assert.equal((await read('studio/config/product.json')).version, '1.141.0');

  // A fast-forward release consumes the reserved versions, then dev reserves again.
  git('add', '--all');
  git('commit', '-m', 'next release');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  assert.deepEqual((await prepareDevVersions({ directory, advance: true })).dev, { sdk: '0.2.11', studio: '0.1.3' });
});

test('check reports skew and advance refuses to write on main or a detached checkout', async t => {
  const { directory, git, read, save } = await repository(t);
  const cli = await read('cli/package.json');
  await save('cli/package.json', { ...cli, peerDependencies: { steamharness: '^0.2.9' } });
  await assert.rejects(prepareDevVersions({ directory, advance: true }), /peerDependency/);
  assert.equal((await read('core/package.json')).version, '0.2.9');
  await save('cli/package.json', cli);
  git('switch', 'main');
  await assert.rejects(prepareDevVersions({ directory, advance: true }), /not main/);
  git('switch', '--detach');
  await assert.rejects(prepareDevVersions({ directory, advance: true }), /detached/);
  assert.equal((await read('core/package.json')).version, '0.2.9');
});

test('a pre-rename main supplies the historical SDK version while dev reads and advances core', async t => {
  const { directory, git, read } = await repository(t, 'harness');
  git('mv', 'harness', 'core');
  await assert.rejects(prepareDevVersions({ directory }), /must be higher/);
  const result = await prepareDevVersions({ directory, advance: true });
  assert.equal(result.main.sdk, '0.2.9');
  assert.equal((await read('core/package.json')).version, '0.2.10');
  assert.deepEqual(await prepareDevVersions({ directory }), result);
  await assert.rejects(read('harness/package.json'), { code: 'ENOENT' });
});
