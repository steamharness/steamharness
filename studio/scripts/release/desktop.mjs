import { cp, lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ROOT, readJSON } from '../distribution.mjs';
import { installStudioTypes, verifyWorkbenchPayload } from '../workbench-payload.mjs';
import { digest, readComponent, releaseCompiler, verifyInstalledIm } from '../im-component.mjs';
import { hashFile, toolchainLock, verifyToolchain } from './toolchain.mjs';

const repo = path.dirname(ROOT);
const save = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);

const workbenchFiles = ['dist', 'l10n', 'package.json', 'package.nls.json', 'package.nls.zh-cn.json'];

export function containsCredential(content) {
  // A parser's regex or a generator's empty PEM header is not key material.
  const pem = /-----BEGIN (?:[A-Z0-9-]+ )*PRIVATE KEY-----(?:\s|\\[rn])*(?:[A-Za-z0-9+/]{8,}|Proc-Type:|DEK-Info:)/;
  return pem.test(content) || /\b(?:ghp_|wai_|sk-proj-)[\w.-]{16,}|\bgithub_pat_[a-zA-Z0-9_]{24,}/.test(content);
}

export async function stageDesktopWorkbench(source, destination) {
  if (!(await lstat(destination)).isSymbolicLink() || await realpath(destination) !== await realpath(source)) {
    throw new Error('The staged extension is not the managed Studio link.');
  }
  await rm(destination, { recursive: true });
  await mkdir(destination, { recursive: true });
  for (const name of workbenchFiles) {
    await cp(path.join(source, name), path.join(destination, name), { recursive: true, filter: file => !file.endsWith('.map') });
  }
}

export function verifyAssistantReasoning(inventory, main) {
  const effort = main?.params?.find(field => field.name === 'effort' && field.flag === '--effort');
  if (effort?.defaultValue !== inventory.botReasoning.default ||
    inventory.botReasoning.modes.some(mode => !effort.options?.some(option => option.value === mode))) {
    throw new Error('Missing or misconfigured assistant reasoning modes.');
  }
}

export function verifyAssistantStoreTools(inventory, main, control) {
  for (const [name, autoApprove] of Object.entries(inventory.assistantStoreTools)) {
    const tools = main?.tools?.filter(tool => tool.name === `workflow-studio_${name}`);
    if (tools?.length !== 1 || !tools[0].enabled || tools[0].autoApprove !== autoApprove
      || control?.entrypoints?.filter(entry => entry.id === name).length !== 1) {
      throw new Error(`Missing or misconfigured steamharness assistant Store tool: ${name}`);
    }
  }
}

export function verifyMarkdownContextMenu(inventory, manifest) {
  for (const action of inventory.markdownContextMenu) {
    const id = `studio.context.${action}`;
    const menu = manifest.contributes?.menus?.['webview/context']?.find(item => item.command === id);
    if (!menu?.when?.includes(`studioContextAction_${action}`) || !manifest.contributes.commands?.some(item => item.command === id)) {
      throw new Error(`Missing Studio Markdown menu command: ${id}`);
    }
  }
}

export async function finalizeDesktopWorkbench(app) {
  // VS Code packages local extensions without node_modules. tsserver resolves
  // this plugin from the installed extension, before we copy it to Studio Web.
  await installStudioTypes(path.join(app, 'extensions/studio-workstation'));
  return verifyDesktopWorkbench(app);
}

export async function verifyDesktopWorkbench(app) {
  const extension = path.join(app, 'extensions/studio-workstation');
  const manifest = await readJSON(path.join(extension, 'package.json'));
  if (manifest.main !== './dist/extension.js' || manifest.browser !== './dist/extension-web.js' || manifest.l10n !== './l10n') {
    throw new Error('Unexpected Studio extension entry point or localization directory.');
  }
  await verifyWorkbenchPayload(extension, { createProjects: true });
  const inventory = await readJSON(path.join(ROOT, 'config/capabilities.json'));
  const commands = manifest.contributes?.commands ?? [];
  for (const id of inventory.commands) {
    if (commands.filter(command => command.command === id).length !== 1) throw new Error(`Missing or duplicate Studio command: ${id}`);
  }
  verifyMarkdownContextMenu(inventory, manifest);
  const bundle = await readFile(path.join(extension,'dist/extension.js'), 'utf8');
  for (const id of [...inventory.commands, ...inventory.settings, ...inventory.services, inventory.accountAndModels.desktopProfileEnv, 'studioKanban', 'workflow-kanban']) {
    if (!bundle.includes(id)) throw new Error(`Missing Studio capability: ${id}`);
  }
  // These controls live in a separate bundle. Checking only the host would
  // let an old settings webview ship alongside a new account service.
  const account = await readFile(path.join(extension, 'dist/account-ui.js'), 'utf8');
  for (const id of ['billing-sections', 'settings-priced-models', 'settings-plan-limits', 'settings-model-billing', 'settings-balance-switch',
    'settings-welcome-pack', 'welcome-pack-claim', 'settings-previews-progress',
    'thinking-persistent', 'Codex compatible', ...inventory.botReasoning.persistentProtocols]) {
    if (!account.includes(id)) throw new Error(`Missing Studio account or model UI: ${id}`);
  }
  for (const entry of inventory.accountAndModels.browserSignIn) {
    const script = entry === 'account' ? account : await readFile(path.join(extension, `dist/${entry}-ui.js`), 'utf8');
    const style = await readFile(path.join(extension, `dist/${entry}-ui.css`), 'utf8');
    if (!script.includes('login-link') || !script.includes('cancel-login') || !style.includes('.sign-in-card')) {
      throw new Error(`Missing Studio browser sign-in UI: ${entry}`);
    }
  }
  if (inventory.conversationGit.workbenchTitlebar) {
    const [chat, styles, service, git, gitStyles] = await Promise.all(['bot-chat-ui.js', 'bot-chat-ui.css', 'workflow-process-service.cjs', 'git-review-ui.js', 'git-review-ui.css']
      .map(file => readFile(path.join(extension, 'dist', file), 'utf8')));
    for (const [asset, identifiers] of [
      [bundle, ['workflow-bot-git', 'workflow-git-action', 'studio-bot-git', 'studio.launchpadGitReview', 'workflow-git-reply']],
      [chat, ['bot-git-repository', 'bot-git-review', 'bot-git-workspace', 'workflow-bot-git', 'workflow-git-action', 'git-tool-ready', 'bot-git-folders', 'bot-git-switch', 'conversation-worktree', 'sh-history-worktree', 'Detached HEAD (no branch created)']],
      [styles, ['.git-picker', '.git-review', '.git-patch', '.folder-git']],
      [git, ['git-ready', 'git-display', 'git-action']],
      [gitStyles, ['.git-docked']],
      [service, ['studio-bot-git']],
    ]) {
      for (const id of identifiers) if (!asset.includes(id)) throw new Error(`Missing Studio Git capability: ${id}`);
    }
  }
  for (const builtin of inventory.builtins) {
    const release = await readJSON(path.join(extension, 'dist', builtin, 'steamharness.release.json'));
    if (release.kind !== 'steamharness.project.release' || !release.entries?.length) throw new Error(`Missing built-in: ${builtin}`);
  }
  const assistant = path.join(extension, 'dist/developer-assistant/project');
  const { readReleaseStructureSync } = await releaseCompiler();
  const main = readReleaseStructureSync(assistant, 'main')?.report;
  verifyAssistantReasoning(inventory, main);
  verifyAssistantStoreTools(inventory, main, readReleaseStructureSync(assistant, 'studio-control')?.report);
  for (const item of await readdir(extension, {recursive:true,withFileTypes:true})) {
    if (item.isSymbolicLink() || /^(?:server-internal|uni_modules|uniCloud|\.env(?:\..*)?|\.npmrc|extension-layer\.mjs|extension-internal\.cjs|.*\.(?:vue|uvue|uts|map|pem|key|pfx|sqlite))$/i.test(item.name)) {
      throw new Error(`Unexpected Studio payload: ${item.name}`);
    }
    if (item.isFile() && /\.(?:[cm]?js|json|html|css|txt)$/i.test(item.name)) {
      const content = await readFile(path.join(item.parentPath,item.name),'utf8');
      if (containsCredential(content)) {
        throw new Error(`Unexpected credential in Studio payload: ${item.name}`);
      }
    }
  }
  const im = await readJSON(path.join(ROOT,'config/im-component.json'));
  await verifyInstalledIm(path.join(extension,'dist/builtin-im'),await readComponent(ROOT,im),im.version);
  return { im: {version:im.version,protocol:im.protocol,sha256:im.sha256}, capabilities: digest(JSON.stringify(inventory)) };
}

// Both renderers ship the library, notification center and workbench tools.
export async function verifyLaunchpadPayload(app) {
  const tray = 'out/vs/platform/windows/electron-browser';
  const channels = ['vscode:studioTray:preview', 'vscode:studioTray:open', 'vscode:studioTray:center', 'vscode:studioTray:readAll'];
  const renderer = ['lp-tab-notifications', 'studio.internalNotifications', 'lp-notice-mark', 'Open in Studio', 'Open in Web',
    'lp-filter-types', 'lp-filter-copies', 'lp-filter-statuses', 'studio.library.filter.reset',
    'lp-home-gift', 'studio.internalClaimWelcomePack', 'studio.createToolInstance', 'studio.tool.assistant',
    'studio.internalGetSignInFolder', 'studio.internalResumeSignInFolder', 'workflow-kanban', 'studio.kanban.stop',
    'studio.internalInstallFilePreview', 'studio.internalControlPreviewTransfer', 'studio.internalInstalledPreviewVersions', 'studio.previewTransfers.',
    'lp-transfer-tabs', 'lp-history-filters', 'studio.launchpad.downloadHistory.v1.',
    'lp-chat-git', 'workflow-bot-git', 'git-preview', 'studio.launchpadGitReview', 'lp-git-tool', 'lp-native-scm',
    'studio-git-graph', 'studio.openGitGraph', 'sg-branches', 'sg-remotes', 'sg-working', 'sg-directory', 'git._studioGraphDetails', 'git.viewCommit',
    'studio-git-repository', 'studio-git-command', 'lp-worktree-folder', 'sh-history-worktree', 'sf-git', 'sf-decoration', 'git.openChange'];
  for (const [name, required] of [
    [`${tray}/studioTrayPreview.html`, ['Content-Security-Policy', "default-src 'none'", 'img-src data:', '#open-center']],
    [`${tray}/preload-studioTrayPreview.js`, [...channels, 'data:image/png;base64,']],
    ['out/mainImpl.js', [...channels, 'studioTrayPreview.html']],
    ['out/vs/workbench/workbench.desktop.main.js', renderer],
    ['vendor/studio-web/out/vs/code/browser/workbench/workbench.js', renderer],
  ]) {
    const file = path.join(app, name);
    if (!(await lstat(file)).isFile()) throw new Error(`Invalid Studio launchpad resource: ${name}`);
    const text = await readFile(file, 'utf8');
    const missing = required.find(marker => !text.includes(marker));
    if (missing) throw new Error(`Incomplete Studio launchpad resource: ${name} (missing ${missing})`);
  }
}

export async function stageWebRuntime(app, platform) {
  const web = path.join(app,'vendor/studio-web');
  const source = path.join(ROOT,'upstream',`vscode-reh-web-${platform}`);
  await mkdir(web,{recursive:true});
  for (const name of ['out','node_modules','extensions','product.json','package.json','resources']) {
    await cp(path.join(source,name),path.join(web,name),{recursive:true,filter: file=>!file.endsWith('.map')});
  }
  // The Web host needs its own native modules but runs the exact desktop client.
  const workstation = 'extensions/studio-workstation';
  await rm(path.join(web,workstation),{recursive:true,force:true});
  await cp(path.join(app,workstation),path.join(web,workstation),{recursive:true});
  await verifyDesktopWorkbench(web);
  await bundleWebLauncher(app);
  await verifyWebRuntime(app);
  await verifyLaunchpadPayload(app);
}

export async function bundleWebLauncher(app) {
  const { build } = await import('esbuild');
  await build({ entryPoints:[path.join(ROOT,'scripts/web/installed.mjs')], outfile:path.join(app,'vendor/studio-web.mjs'),
    bundle:true,platform:'node',format:'esm',target:'node22',minify:true,external:['./client.mjs'],
    banner:{js:`import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`} });
}

export async function verifyWebRuntime(app) {
  for (const file of ['studio-web.mjs','studio-web/out/server-main.js','studio-web/out/vs/code/browser/workbench/workbench.html',
    'studio-web/out/vs/workbench/contrib/webview/browser/pre/index.html','studio-web/extensions/studio-workstation/dist/extension.js']) {
    if (!(await stat(path.join(app,'vendor',file))).isFile()) throw new Error(`Incomplete Studio Web: ${file}`);
  }
  if (!await readFile(path.join(app,'vendor/studio-web/out/server-main.js'),'utf8').then(text => text.includes('STEAMHARNESS_STUDIO_WEB_BACKEND_KEY'))) {
    throw new Error('Studio Web backend lacks the pairing gateway contract.');
  }
}

export async function verifyRuntimeArchives(packagedApp, expected) {
  const vendor = path.join(packagedApp, 'vendor');
  const root = path.join(vendor, 'project-packages');
  const { packages } = await readJSON(path.join(root, 'runtime-packages.json'));
  for (const [unit, archive] of [['core','steamharness.tgz'],['cli','steamharness-cli.tgz']]) {
    const pin = expected?.[unit];
    if (!pin || pin.version !== (await readJSON(path.join(repo, unit, 'package.json'))).version ||
        pin.version !== packages?.[unit]?.version || pin.sha256 !== packages[unit].sha256 ||
        !(await lstat(path.join(root, archive))).isFile() || await hashFile(path.join(root,archive)) !== pin.sha256) {
      throw new Error(`Bundled ${unit} archive mismatch.`);
    }
  }
  const toolFile = path.join(vendor, 'node/runtime.json');
  const tools = await readJSON(toolFile);
  if (tools.nodeVersion !== toolchainLock.nodeVersion || tools.pnpmVersion !== toolchainLock.pnpmVersion ||
      !expected.toolchainSha256 || await hashFile(toolFile) !== expected.toolchainSha256) {
    throw new Error('Bundled Studio toolchain mismatch.');
  }
  await verifyToolchain(path.dirname(toolFile), tools);
  return { ...packages, nodeVersion: tools.nodeVersion, pnpmVersion: tools.pnpmVersion, toolchainSha256: expected.toolchainSha256 };
}

export async function stageDesktopRuntime(packagedApp, { bundle, toolchain, npm }) {
  const applicationFile = path.join(packagedApp, 'package.json');
  const application = await readJSON(applicationFile);
  const vendor = path.join(packagedApp, 'vendor');
  await cp(bundle, path.join(vendor, 'project-packages'), { recursive: true });
  await cp(toolchain, path.join(vendor, 'node'), { recursive: true, verbatimSymlinks: true });
  const runtime = await verifyRuntimeArchives(packagedApp, {
    ...(await readJSON(path.join(bundle, 'runtime-packages.json'))).packages,
    toolchainSha256: await hashFile(path.join(toolchain, 'runtime.json')),
  });
  const assistant = path.join(vendor, 'developer-assistant');
  await mkdir(assistant, { recursive: true });
  const assistantSource = path.join(repo, 'studio/build-in/build-in-developer-assistant');
  await cp(path.join(assistantSource, 'steamharness.json'), path.join(assistant, 'steamharness.json'));
  const manifest = await readJSON(path.join(assistantSource, 'package.json'));
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
  for (const name of Object.keys(dependencies)) {
    if (name.startsWith('@types/') || ['typescript', 'vitest', '@vitest/coverage-v8'].includes(name)) delete dependencies[name];
  }
  dependencies.steamharness = 'file:../project-packages/steamharness.tgz';
  dependencies['@steamharness/cli'] = 'file:../project-packages/steamharness-cli.tgz';
  await save(path.join(assistant, 'package.json'), { name: '@steamharness/studio-bundled-runtime', private: true, type: 'module', dependencies });
  await npm(['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], assistant);
  for (const [unit, name] of [['core', 'steamharness'], ['cli', '@steamharness/cli']]) {
    const installed = await readJSON(path.join(assistant, 'node_modules', name, 'package.json'));
    if (installed.version !== runtime[unit].version) throw new Error(`Bundled ${unit} version mismatch.`);
  }
  const main = application.main;
  await writeFile(path.join(packagedApp, 'studio-runtime.mjs'), `import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app } from 'electron';
import { installedWebControl } from './vendor/studio-web.mjs';
const root = path.dirname(fileURLToPath(import.meta.url));
const node = path.join(root, 'vendor/node');
const bin = process.platform === 'win32' ? node : path.join(node, 'bin');
process.env.STEAMHARNESS_SERVICE_CHANNEL = 'main';
for (const key of Object.keys(process.env)) {
  if (/^(?:STUDIO_STEAMHARNESS_SOURCE|NODE_PATH|NODE_OPTIONS|VSCODE_DEV|STEAMHARNESS_(?:STUDIO_(?:INTERNAL|DEV_|MANIFEST_|WEB_(?:DESKTOP_CONTROL|REGISTRY|BACKEND_KEY|TEMPLATE))|STORE_(?:DEV_|VERIFY_KEY)|IM_PROJECT_ID))/i.test(key)) delete process.env[key];
}
process.env.STEAMHARNESS_STUDIO_ORIGINAL_PATH = process.env.PATH || '';
process.env.STEAMHARNESS_STUDIO_NODE_RUNTIME = path.join(node, 'runtime.json');
process.env.STEAMHARNESS_PROJECT_PACKAGE_DIR = path.join(root, 'vendor/project-packages');
process.env.STEAMHARNESS_STUDIO_PROJECT_MODULES = path.join(root, 'vendor/developer-assistant/node_modules');
process.env.PATH = bin + path.delimiter + process.env.STEAMHARNESS_STUDIO_ORIGINAL_PATH;
const remote = await installedWebControl(path.join(bin, process.platform === 'win32' ? 'node.exe' : 'node'));
Object.assign(process.env, remote.env);
app.once('will-quit', () => { void remote.close(); });
await import(pathToFileURL(path.join(root, ${JSON.stringify(main)})).href);
`);
  await save(applicationFile, { ...application, main: './studio-runtime.mjs' });
  return runtime;
}
