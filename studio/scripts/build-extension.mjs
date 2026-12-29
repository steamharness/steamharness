import * as esbuild from 'esbuild';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, builtinProjectDirectory, resolveMonorepoRoot, readJSON } from './distribution.mjs';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildDocumentPreviews } from './document-preview.mjs';
import { normalizeServiceChannel } from '../../shared/service-urls/index.ts';
import store from '../config/store.json' with { type: 'json' };
import { copyAssistantTemplate } from './assistant-template.mjs';
import { buildBuiltinProjectRelease, stageBuiltinKanban } from './builtin-project-release.mjs';
import { optionalNativeExternals, sshCapabilityProbe } from './node-extension-build.mjs';
import { buildProjectTemplateBundle } from './project-template-bundle.mjs';
import { stageIm } from './im-component.mjs';
import { installStudioTypes } from './workbench-payload.mjs';

export async function buildExtension({ watch = false } = {}) {
  const directory = path.join(ROOT, 'extensions/studio-workstation');
  await installStudioTypes(directory);
  await buildProjectTemplateBundle(path.join(ROOT, 'vendor/project-templates'), path.join(directory, 'dist/project-templates.mjs'));
  const monorepo = await resolveMonorepoRoot();
  const [harness, cli] = await Promise.all(['core', 'cli'].map(name => readJSON(path.join(monorepo, name, 'package.json'))));
  await fs.writeFile(path.join(directory, 'dist/project-template-versions.json'), JSON.stringify({ harness: harness.version, cli: cli.version }));
  const packaged = process.env.STEAMHARNESS_STUDIO_PACKAGED === '1';
  if (!packaged && !process.env.STEAMHARNESS_PROJECT_PACKAGE_DIR) {
    const { packProjectRuntime } = await import('../../scripts/pack-project-runtime.mjs');
    const npmCli = process.env.npm_execpath?.endsWith('npm-cli.js') ? process.env.npm_execpath
      : process.platform === 'win32' ? path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : undefined;
    await packProjectRuntime({ sourceRoot: monorepo, destination: path.join(ROOT, '.runtime/project-packages'), useExistingBuild: true,
      npm: (args, cwd) => promisify(execFile)(npmCli ? process.execPath : 'npm', npmCli ? [npmCli, ...args] : args, { cwd, windowsHide: true }) });
  }
  const channel = packaged ? 'main' : normalizeServiceChannel(process.env.STEAMHARNESS_SERVICE_CHANNEL) ?? 'main';
  const shared = {
    absWorkingDir: directory,
    entryPoints: ['src/extension.ts'],
    bundle: true,
    external: ['vscode'],
    format: 'cjs',
    sourcemap: !packaged,
    minify: packaged,
    logLevel: 'info',
    define: { __STEAMHARNESS_STUDIO_PACKAGED__: JSON.stringify(packaged), __STEAMHARNESS_STORE_VERIFY_KEY__: JSON.stringify(packaged ? store.verifyKey : process.env.STEAMHARNESS_STORE_VERIFY_KEY?.trim() || store.verifyKey),
      __STEAMHARNESS_SERVICE_CHANNEL__: JSON.stringify(channel),
      __STEAMHARNESS_STUDIO_RUNTIME_VERSIONS__: JSON.stringify({ coreVersion: harness.version, cliVersion: cli.version }) },
  };
  const options = [
    { ...shared, define: { ...shared.define, 'import.meta.dirname': '__dirname' }, plugins: [sshCapabilityProbe], external: [...shared.external, ...optionalNativeExternals], entryPoints: ['src/extension-node.ts'], platform: 'node', target: 'node22', outfile: 'dist/extension.js' },
    { ...shared, platform: 'browser', target: 'es2022', outfile: 'dist/extension-web.js' },
  ];
  const worker = { absWorkingDir: directory, bundle: true, platform: 'node', target: 'node22' };
  for (const options of [
    { ...worker, entryPoints: ['src/workflow-process-service.ts'], format: 'cjs', outfile: 'dist/workflow-process-service.cjs' },
    { ...worker, entryPoints: ['src/project-usage-worker.ts'], format: 'cjs', outfile: 'dist/project-usage-worker.cjs' },
    { ...worker, entryPoints: ['src/bot-management-worker.ts'], format: 'esm', outfile: 'dist/bot-management-worker.mjs',
      banner: { js: "import { createRequire as __workerCreateRequire } from 'node:module'; const require = __workerCreateRequire(import.meta.url);" } },
  ]) {
    if (watch) { await (await esbuild.context(options)).watch(); }
    else { await esbuild.build(options); }
  }
  for (const option of options) {
    if (watch) {
      await (await esbuild.context(option)).watch();
    } else {
      await esbuild.build(option);
    }
  }
  const webviews = Object.fromEntries(['account', 'login', 'trace', 'versions', 'welcome', 'schedules'].map(name => [name, `webview/${name}.ts`]));
  webviews['project-appearance'] = path.join(monorepo, 'cli/src/web/ui/studio-project-appearance-standalone.ts');
  webviews['git-review'] = path.join(monorepo, 'cli/src/web/ui/studio-git-review.ts');
  webviews['bot-management'] = path.join(monorepo, 'cli/src/web/ui/bot-management-standalone.ts');
  // A compatible project may predate launchpad navigation. Ship the same UI,
  // not a second project runtime or any of its account data.
  webviews['bot-chat'] = path.join(directory, 'webview/bot-chat.js');
  webviews['workflow-workbench'] = path.join(directory, 'webview/workflow-workbench.js');
  webviews['kanban-launch'] = path.join(directory, 'webview/kanban-launch.js');
  const modelIconDirectory = path.join(monorepo, 'shared/model-icons/resources/model-icons');
  for (const [name, entry] of Object.entries(webviews)) {
    const ui = {
      absWorkingDir: directory, entryPoints: [entry], bundle: true, platform: 'browser',
      target: 'es2022', outfile: `dist/${name}-ui.js`, logLevel: 'info', loader: { '.svg': 'dataurl' },
      plugins: [{
        name: 'studio-model-icons',
        setup(build) {
          build.onResolve({ filter: /^\$\{model:/ }, async args => {
            const brand = args.path.slice('${model:'.length, -1);
            if (!/^[a-z]+$/.test(brand)) return { errors: [{ text: `Invalid model icon brand: ${brand}` }] };
            return { path: path.join(modelIconDirectory, `${brand}.svg`), namespace: 'studio-model-icon' };
          });
          build.onLoad({ filter: /.*/, namespace: 'studio-model-icon' }, async args => ({
            contents: await fs.readFile(args.path), loader: 'dataurl',
          }));
        },
      }],
    };
    if (watch) { await (await esbuild.context(ui)).watch(); }
    else { await esbuild.build(ui); }
  }
  await buildDocumentPreviews({ watch });
  const require = createRequire(import.meta.url);
  await fs.copyFile(path.join(directory, 'webview/scrollbars.css'), path.join(directory, 'dist/scrollbars.css'));
  await fs.copyFile(path.join(directory, 'webview/schedules.css'), path.join(directory, 'dist/schedules.css'));
  await fs.copyFile(path.join(directory, 'resources/model-icons/LICENSE'), path.join(directory, 'dist/model-icons-LICENSE.txt'));
  const codicons = path.dirname(require.resolve('@vscode/codicons/package.json'));
  await fs.cp(path.join(codicons, 'dist'), path.join(directory, 'dist/codicons'), { recursive: true });
  const assistantSource = await builtinProjectDirectory('developer-assistant');
  await stageIm(ROOT, path.join(directory, 'dist/builtin-im'), assistantSource, packaged);
  const assistantOutput = path.join(directory, 'dist/developer-assistant');
  await buildBuiltinProjectRelease(path.join(assistantOutput, 'project'), assistantSource, async stage => {
    await copyAssistantTemplate(assistantSource, stage, { includeSkills: false });
    const manifest = await readJSON(path.join(stage, 'package.json'));
    delete manifest.scripts;
    await fs.writeFile(path.join(stage, 'package.json'), JSON.stringify(manifest));
  });
  await fs.rm(path.join(assistantOutput, 'skills'), { recursive: true, force: true });
  await fs.cp(path.join(assistantSource, 'skills'), path.join(assistantOutput, 'skills'), { recursive: true });
  // Remove the old source template after successfully producing its replacement.
  for (const name of await fs.readdir(assistantOutput)) {
    if (name !== 'project' && name !== 'skills') await fs.rm(path.join(assistantOutput, name), { recursive: true, force: true });
  }
  await fs.rm(path.join(directory, 'dist/studio-control'), { recursive: true, force: true });
  const analysisSource = await builtinProjectDirectory('analysis');
  await promisify(execFile)(process.execPath, [path.join(analysisSource, 'scripts/build.mjs')], { cwd: analysisSource });
  const analysisOutput = path.join(directory, 'dist/analysis');
  await buildBuiltinProjectRelease(analysisOutput, assistantSource, stage =>
    stageBuiltinKanban(stage, analysisSource, path.join(analysisSource, 'dist/steamharness/build/main'), 'main'));
  for (const name of ['runtime', 'workflow-ui.js', 'workflow-ui.css']) {
    await fs.rm(path.join(directory, 'dist', name), { recursive: true, force: true });
  }
  if (!watch) esbuild.stop();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildExtension({ watch: process.argv.includes('--watch') });
}
