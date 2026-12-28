import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';
import { desktopProfileFolderName } from '../scripts/desktop-profile.mts';
import { workspaceArgs } from '../scripts/web/launcher.mjs';

const source = ts.createSourceFile('studio.mjs', await readFile(new URL('../scripts/studio.mjs', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const functions = ['build', 'main'].map(name => {
  const declaration = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  assert.ok(declaration, name);
  return declaration.getText(source);
}).join('\n');

function launch(command, failure, args = [], product = {}, attached = false, platform = 'linux') {
  const events = [], launches = [];
  const upstream = { directory: '/source/upstream/vscode', commit: 'same-kernel-commit' };
  let output = 'old workbench without the newly applied patch';
  const context = {
    command, args, path, ROOT: '/source', productHome: '/home/test/.steamharness', corepack: 'corepack',
    process: { platform, pid: 1, execPath: '/node', env: {} },
    console: { log() {}, warn() {} },
    prepareDesktopWorkbench: async directory => {
      assert.equal(directory, upstream.directory);
      events.push('bundle');
      return 'f'.repeat(64);
    },
    stopEsbuild: async () => { await Promise.resolve(); events.push('compiler stopped'); },
    hasDesktopTerminal: () => attached, desktopProfileFolderName,
    runDesktopSession: async () => { events.push('session'); return 130; },
    prepare: async () => { events.push('prepare'); return { upstream, product: { nameShort: 'Studio', applicationName: 'studio', ...product } }; },
    requireDependencies: async () => {},
    // Reproduce an existing build whose recorded HEAD still matches after a patch.
    buildReady: async () => true,
    exists: async () => true,
    readFile: async () => 'test-electron',
    electronVersion: async () => 'test-electron',
    electronEnvironment: async () => ({}),
    ensureDefaultExtensions: async () => {},
    resolveDesktopUserDataDir: value => value,
    resolveMonorepoRoot: async () => '/monorepo',
    desktopWebControl: async () => ({ env: {}, async close() {} }),
    flagValue: flag => args.find(argument => argument.startsWith(`${flag}=`))?.slice(flag.length + 1) ?? args[args.indexOf(flag) + 1],
    webDirectory: () => '/source/.studio/web-server-data', projectWebData: profile => path.join(profile, 'web'),
    webBuiltins: async () => '/builtins', workspaceArgs,
    webConfig: async () => ({}),
    runManagedWeb: async ({ prepare }) => {
      const settings = await prepare();
      await context.launch(upstream, 'managed-web', settings.args);
    },
    hasFlag: flag => args.some(argument => argument === flag || argument.startsWith(`${flag}=`)),
    run: async (executable, args, directory) => {
      if (!args.includes('build-fast')) return;
      assert.equal(executable, 'corepack');
      assert.deepEqual([...args], ['pnpm', 'run', 'build-fast']);
      assert.equal(directory, upstream.directory);
      events.push('build-fast');
      if (failure) throw failure;
      output = 'workbench with the applied patch';
    },
    launch: async (_upstream, script, args, env) => {
      launches.push({ script, args, env });
      events.push('launch');
      assert.equal(output, 'workbench with the applied patch');
    },
  };
  return { run: () => vm.runInNewContext(`${functions}\nmain()`, context), events, launches, context };
}

test('Windows desktop builds the current workbench before bundling and supports source debugging', async () => {
  const bundled = launch('dev', undefined, ['/my-project'], {}, false, 'win32');
  await bundled.run();
  assert.deepEqual(bundled.events, ['prepare', 'build-fast', 'bundle', 'compiler stopped', 'launch']);
  assert.equal(bundled.launches[0].env.STEAMHARNESS_STUDIO_DEV_WORKBENCH, 'f'.repeat(64));
  assert.equal(bundled.launches[0].args.at(-1), '/my-project');
  const raw = launch('workflow', undefined, ['--unbundled'], {}, false, 'win32');
  await raw.run();
  assert.deepEqual(raw.events, ['prepare', 'build-fast', 'launch']);
  assert.equal(raw.launches[0].args.at(-1), '/monorepo');
  assert.equal(raw.launches[0].env.STEAMHARNESS_STUDIO_DEV_WORKBENCH, '');
  const fallback = launch('dev', undefined, [], {}, false, 'win32');
  fallback.context.prepareDesktopWorkbench = async () => { throw new Error('bundle is locked'); };
  await fallback.run();
  assert.deepEqual(fallback.events, ['prepare', 'build-fast', 'compiler stopped', 'launch']);
  assert.equal(fallback.launches[0].env.STEAMHARNESS_STUDIO_DEV_WORKBENCH, '');
  const vite = launch('dev', undefined, [], {}, false, 'win32');
  vite.context.process.env.VSCODE_DEV_SERVER_URL = 'http://localhost:5173';
  await vite.run();
  assert.deepEqual(vite.events, ['prepare', 'build-fast', 'launch']);
});

test('interactive desktop launches start their own session before building', async () => {
  for (const command of ['dev', 'workflow']) {
    const desktop = launch(command, undefined, [], {}, true);
    await desktop.run();
    assert.deepEqual(desktop.events, ['session']);
  }

  const web = launch('web', undefined, [], {}, true);
  await web.run();
  assert.deepEqual(web.events, ['prepare', 'build-fast', 'launch']);
});

test('the desktop launcher accepts named profiles and rejects invalid directory names before building', async () => {
  const profile = launch('dev');
  profile.context.process.env.STEAMHARNESS_STUDIO_PROFILE = 'review-2';
  await profile.run();
  assert.equal(profile.launches.length, 1);

  for (const name of ['../../studio', 'review\\alternate', 'Review', 'review\n', '-review', 'x'.repeat(33)]) {
    const invalid = launch('dev');
    invalid.context.process.env.STEAMHARNESS_STUDIO_PROFILE = name;
    await assert.rejects(invalid.run(), /Invalid STEAMHARNESS_STUDIO_PROFILE/);
    assert.deepEqual(invalid.events, []);
  }
});

test('ordinary desktop and web launches pass no workspace targets', async () => {
  const desktop = launch('dev');
  const web = launch('web');
  await Promise.all([desktop.run(), web.run()]);
  assert.deepEqual([...desktop.launches[0].args.slice(-2)], ['--disable-telemetry', '--disable-workspace-trust']);
  assert.equal(web.launches[0].args.includes('--default-folder'), false);
  assert.equal(web.launches[0].args.includes('--default-workspace'), false);
});

test('a desktop product default does not prevent the user from re-enabling Workspace Trust', async () => {
  const desktop = launch('dev', undefined, ['/external-project'], { workspaceTrustEnabledByDefault: false });
  await desktop.run();
  assert.deepEqual([...desktop.launches[0].args.slice(-2)], ['--disable-telemetry', '/external-project']);
});

test('explicit folder and workspace arguments still reach the launcher', async () => {
  const workspace = '/my-project.code-workspace';
  const desktop = launch('dev', undefined, ['/my-project']);
  const web = launch('web', undefined, ['--default-workspace', workspace]);
  await Promise.all([desktop.run(), web.run()]);
  assert.equal(desktop.launches[0].args.at(-1), '/my-project');
  assert.equal(web.launches[0].args.at(-1), `--default-workspace=${path.resolve(workspace)}`);
});

test('workflow development shortcuts still open the monorepo by default', async () => {
  const desktop = launch('workflow');
  const web = launch('workflow:web');
  await Promise.all([desktop.run(), web.run()]);
  assert.equal(desktop.launches[0].args.at(-1), '/monorepo');
  assert.equal(web.launches[0].args.at(-1), '--default-folder=/monorepo');
});

test('the Web launcher does not accept upstream authentication or bind overrides', () => {
  for (const args of [['--without-connection-token'], ['--connection-token=x'], ['--host=0.0.0.0'], ['--socket-path=example']]) {
    assert.throws(() => workspaceArgs(args));
  }
});

test('Web bundles are the default, with an explicit source mode for developers', () => {
  assert.equal(workspaceArgs([]).bundleClient, true);
  assert.deepEqual(workspaceArgs(['--unbundled', '--port', '3040']), { bundleClient: false, port: '3040', serverArgs: [] });
  assert.throws(() => workspaceArgs(['--unbundled=true']));
});

for (const args of [['--user-data-dir', '/custom-profile'], ['--user-data-dir=/custom-profile']]) {
  test(`dev rejects user data directory overrides supplied as ${args[0]}`, async () => {
    const fixture = launch('dev', undefined, args);
    await assert.rejects(fixture.run(), /stores desktop data/);
    assert.equal(fixture.launches.length, 0);
  });
}

for (const command of ['dev', 'workflow', 'web', 'workflow:web']) {
  test(`${command} checks incremental build inputs after preparation even when the kernel HEAD is unchanged`, async () => {
    const fixture = launch(command);
    await fixture.run();
    assert.deepEqual(fixture.events, ['prepare', 'build-fast', 'launch']);
  });

  test(`${command} does not launch stale output when rebuilding a patch fails`, async () => {
    const failure = new Error('patch compilation failed');
    const fixture = launch(command, failure);
    await assert.rejects(fixture.run(), error => error === failure);
    assert.deepEqual(fixture.events, ['prepare', 'build-fast']);
  });
}
