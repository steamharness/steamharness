import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildProjectTemplateBundle } from '../scripts/project-template-bundle.mjs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { finalizeDesktopWorkbench, verifyLaunchpadPayload } from '../scripts/release/desktop.mjs';
import { stageWindowsSqliteRuntime, stageWindowsWorkbench, verifyWindowsProduct, verifyWindowsWorkbench, windowsReleasePackageManagers } from '../scripts/release/windows.mjs';
import capabilities from '../config/capabilities.json' with { type: 'json' };

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'studio-release-payload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function write(root, file, text = '') {
  const destination = path.join(root, file);
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, text);
}

test('Windows packaging requires the complete command inventory in addition to entry points and localization', async t => {
  const root = await fixture(t);
  const source = path.join(root, 'source');
  const extension = path.join(root, 'resources/app/extensions/studio-workstation');
  await write(source, 'package.json', JSON.stringify({ main: './dist/extension.js', browser: './dist/extension-web.js', l10n: './l10n' }));
  for (const file of ['dist/extension.js', 'dist/extension-web.js', 'package.nls.json', 'package.nls.zh-cn.json',
    'dist/account-ui.js', 'dist/account-ui.css', 'dist/login-ui.js', 'dist/login-ui.css',
    'l10n/bundle.l10n.json', 'l10n/bundle.l10n.zh-cn.json', 'dist/workflow-process-service.cjs', 'dist/project-usage-worker.cjs',
    'dist/bot-management-worker.mjs', 'dist/bot-chat-ui.js', 'dist/bot-chat-ui.css', 'dist/git-review-ui.js', 'dist/git-review-ui.css', 'dist/workflow-workbench-ui.js', 'dist/workflow-workbench-ui.css', 'dist/kanban-launch-ui.js', 'dist/kanban-launch-ui.css', 'dist/document-preview/main.js', 'dist/document-preview/main.css',
    'dist/developer-assistant/project/steamharness.release.json', 'dist/analysis/steamharness.release.json',
    ...capabilities.kanbanProjectCreation.assistantSkills.map(skill => `dist/developer-assistant/skills/${skill}/SKILL.md`)]) {
    await write(source, file, '{}');
  }
  await buildProjectTemplateBundle(fileURLToPath(new URL('../vendor/project-templates', import.meta.url)), path.join(source, 'dist/project-templates.mjs'));
  await write(source, 'dist/project-template-versions.json', JSON.stringify({ harness: '1.2.3', cli: '1.2.3' }));
  await mkdir(path.dirname(extension), { recursive: true });
  await symlink(source, extension, process.platform === 'win32' ? 'junction' : 'dir');
  await stageWindowsWorkbench(source, extension);
  const app = path.join(root, 'resources/app');
  const plugin = path.join(extension, 'node_modules/@steamharness/studio-types/index.js');
  await assert.rejects(verifyWindowsWorkbench(app), /Missing Studio extension payload: .*studio-types/);
  await assert.rejects(finalizeDesktopWorkbench(app), /Missing or duplicate Studio command/);
  const installed = await readFile(plugin);
  assert.deepEqual(installed, await readFile(new URL('../extensions/studio-workstation/runtime/studio-types.cjs', import.meta.url)));
  await writeFile(plugin, 'stale');
  await assert.rejects(verifyWindowsWorkbench(app), /TypeScript plugin does not match/);
  await writeFile(plugin, installed);
  assert.equal(await readFile(path.join(source, 'l10n/bundle.l10n.zh-cn.json'), 'utf8'), '{}');
  await assert.rejects(stageWindowsWorkbench(source, extension), /managed Studio link/);
  const bundle = 'dist/project-templates.mjs';
  await rm(path.join(extension, bundle));
  await assert.rejects(verifyWindowsWorkbench(path.join(root, 'resources/app')), /Missing Studio extension payload: dist\/project-templates\.mjs/);
  await write(extension, bundle, await readFile(path.join(source, bundle)));
  for (const file of ['dist/account-ui.js', 'dist/account-ui.css', 'dist/login-ui.js', 'dist/login-ui.css', 'dist/bot-chat-ui.js', 'dist/bot-chat-ui.css', 'dist/git-review-ui.js', 'dist/git-review-ui.css', 'dist/workflow-workbench-ui.js', 'dist/workflow-workbench-ui.css', 'dist/kanban-launch-ui.js', 'dist/kanban-launch-ui.css']) {
    await rm(path.join(extension, file));
    await assert.rejects(verifyWindowsWorkbench(path.join(root, 'resources/app')), error => error.message.includes(`Missing Studio extension payload: ${file}`));
    await write(extension, file, await readFile(path.join(source, file)));
  }
  await write(extension, 'package.json', await readFile(new URL('../extensions/studio-workstation/package.json', import.meta.url)));
  const names = [...capabilities.commands, ...capabilities.settings, ...capabilities.services, capabilities.accountAndModels.desktopProfileEnv, 'studioKanban', 'workflow-kanban'];
  for (const missing of ['/api/ai/preferences', '/api/ai/welcome-pack', 'studio.internalClaimWelcomePack', 'studio.internalGetAccountBilling',
    'studio.internalGetSignInFolder', 'studio.internalResumeSignInFolder', 'studio.internalControlPreviewTransfer', 'studio.internalInstalledPreviewVersions', 'studioKanban', 'workflow-kanban',
    '/api/store/publisher/developer', 'studio.internalReadListingAppearance', 'STEAMHARNESS_STUDIO_PROFILE']) {
    assert.ok(names.includes(missing));
    await write(extension, 'dist/extension.js', names.filter(name => name !== missing).join('\n'));
    await assert.rejects(verifyWindowsWorkbench(app), error => error.message === `Missing Studio capability: ${missing}`);
  }
  await write(extension, 'dist/extension.js', names.join('\n'));
  const existingSettings = 'billing-sections settings-priced-models settings-plan-limits settings-model-billing settings-balance-switch';
  await write(extension, 'dist/account-ui.js', existingSettings);
  await assert.rejects(verifyWindowsWorkbench(app), /Missing Studio account or model UI: settings-welcome-pack/);
  await write(extension, 'dist/account-ui.js', existingSettings + ' settings-welcome-pack');
  await assert.rejects(verifyWindowsWorkbench(app), /Missing Studio account or model UI: welcome-pack-claim/);
  await write(extension, 'dist/account-ui.js', existingSettings + ' settings-welcome-pack welcome-pack-claim');
  await assert.rejects(verifyWindowsWorkbench(app), /Missing Studio account or model UI: settings-previews-progress/);
  const currentSettings = existingSettings + ' settings-welcome-pack welcome-pack-claim settings-previews-progress thinking-persistent Codex compatible persistent codex';
  await write(extension, 'dist/account-ui.js', currentSettings);
  assert.deepEqual(capabilities.accountAndModels.browserSignIn, ['account', 'login']);
  for (const entry of capabilities.accountAndModels.browserSignIn) {
    await assert.rejects(verifyWindowsWorkbench(app), error => error.message === `Missing Studio browser sign-in UI: ${entry}`);
    await write(extension, `dist/${entry}-ui.js`, (entry === 'account' ? currentSettings : '') + ' login-link cancel-login');
    await write(extension, `dist/${entry}-ui.css`, '.sign-in-card');
  }
  await assert.rejects(verifyWindowsWorkbench(app), /Missing Studio Git capability: workflow-bot-git/);
  await write(extension, 'dist/extension.js', names.join(' ') + ' workflow-bot-git workflow-git-action studio-bot-git studio.launchpadGitReview workflow-git-reply');
  await assert.rejects(verifyWindowsWorkbench(app), /Missing Studio Git capability: bot-git-repository/);
  await write(extension, 'dist/bot-chat-ui.js', 'bot-git-repository bot-git-review bot-git-workspace workflow-bot-git workflow-git-action git-tool-ready');
  await assert.rejects(verifyWindowsWorkbench(app), /Missing Studio Git capability: bot-git-folders/);
  await write(extension, 'dist/bot-chat-ui.js', 'bot-git-repository bot-git-folders bot-git-review bot-git-workspace workflow-bot-git workflow-git-action git-tool-ready');
  await assert.rejects(verifyWindowsWorkbench(app), /Missing Studio Git capability: bot-git-switch/);
  await write(extension, 'dist/bot-chat-ui.js', 'bot-git-repository bot-git-folders bot-git-switch bot-git-review bot-git-workspace workflow-bot-git workflow-git-action git-tool-ready');
  await assert.rejects(verifyWindowsWorkbench(app), /Missing Studio Git capability: conversation-worktree/);
  await write(extension, 'dist/bot-chat-ui.js', 'bot-git-repository bot-git-folders bot-git-switch bot-git-review bot-git-workspace workflow-bot-git workflow-git-action git-tool-ready conversation-worktree sh-history-worktree');
  await assert.rejects(verifyWindowsWorkbench(app), /Missing Studio Git capability: Detached HEAD/);
  await write(extension, 'dist/bot-chat-ui.js', 'bot-git-repository bot-git-folders bot-git-switch bot-git-review bot-git-workspace workflow-bot-git workflow-git-action git-tool-ready conversation-worktree sh-history-worktree Detached HEAD (no branch created)');
  await assert.rejects(verifyWindowsWorkbench(app), /Missing Studio Git capability: .git-picker/);
  await write(extension, 'dist/bot-chat-ui.css', '.git-picker .git-review .git-patch');
  await assert.rejects(verifyWindowsWorkbench(app), /Missing Studio Git capability: .folder-git/);
  await write(extension, 'dist/bot-chat-ui.css', '.git-picker .git-review .git-patch .folder-git');
  await assert.rejects(verifyWindowsWorkbench(app), /Missing Studio Git capability: git-ready/);
  await write(extension, 'dist/git-review-ui.js', 'git-ready git-display git-action');
  await assert.rejects(verifyWindowsWorkbench(app), /Missing Studio Git capability: .git-docked/);
  await write(extension, 'dist/git-review-ui.css', '.git-docked');
  await assert.rejects(verifyWindowsWorkbench(app), /Missing Studio Git capability: studio-bot-git/);
  await rm(path.join(extension, 'l10n/bundle.l10n.zh-cn.json'));
  await assert.rejects(verifyWindowsWorkbench(path.join(root, 'resources/app')), /Missing Studio extension payload: l10n\/bundle\.l10n\.zh-cn\.json/);
});

test('Windows releases reject a missing or enabled Workspace Trust default', () => {
  const expected = { sourceSha: 'source-commit', studioVersion: '0.1.11' };
  const product = { commit: expected.sourceSha, studioVersion: expected.studioVersion, updateUrl: 'https://server.steamharness.yuhe.space' };
  const application = { version: expected.studioVersion };
  assert.throws(() => verifyWindowsProduct(product, application, expected), /Workspace Trust default/);
  assert.throws(() => verifyWindowsProduct({ ...product, workspaceTrustEnabledByDefault: true }, application, expected), /Workspace Trust default/);
  assert.doesNotThrow(() => verifyWindowsProduct({ ...product, workspaceTrustEnabledByDefault: false }, application, expected));
});

test('Windows SQLite editor ships the VC runtime beside its backend', async t => {
  const root = await fixture(t);
  const backend = 'resources/app/extensions/yy0931.vscode-sqlite3-editor/bin';
  await assert.rejects(stageWindowsSqliteRuntime(root), /Missing bundled SQLite editor backend/);
  await write(root, path.join(backend, 'sqlite3-editor-win32-x64.exe'), 'backend');
  await write(root, 'tools/vcruntime140.dll', 'VC runtime');
  await stageWindowsSqliteRuntime(root);
  assert.equal(await readFile(path.join(root, backend, 'vcruntime140.dll'), 'utf8'), 'VC runtime');
});


test('Windows release scripts resolve the pinned Node first in child processes', async t => {
  const root = await fixture(t);
  const toolchain = path.join(root, 'tools');
  const node = process.platform === 'win32' ? 'node.exe' : 'node';
  await write(toolchain, 'runtime.json', JSON.stringify({ node, npm: 'npm.cjs', pnpm: 'pnpm.cjs' }));
  await copyFile(process.execPath, path.join(toolchain, node));
  const program = `const path = require('node:path');
    const first = process.env.PATH.split(path.delimiter)[0];
    require('node:assert/strict').equal(require('node:fs').realpathSync(first), __dirname);
    require('node:assert/strict').equal(process.env.PATH.split(path.delimiter)[1], 'remaining-path');`;
  await write(toolchain, 'npm.cjs', program);
  await write(toolchain, 'pnpm.cjs', program);
  const managers = await windowsReleasePackageManagers(toolchain);
  for (const run of [managers.npm, managers.pnpm]) await run([], root, { PATH: 'remaining-path' });
});

test('the Windows release package managers preserve archive paths with spaces and parentheses', { skip: process.platform !== 'win32' }, async t => {
  const root = await fixture(t);
  const toolchain = path.join(root, 'release tools (x64)');
  const node = 'node.exe', npm = 'node_modules/npm/bin/npm-cli.js', pnpm = 'pnpm/bin/pnpm.cjs';
  await write(toolchain, 'runtime.json', JSON.stringify({ node, npm, pnpm }));
  await copyFile(process.execPath, path.join(toolchain, node));
  const script = `require('node:fs').writeFileSync('argv.json', JSON.stringify(process.argv.slice(2)));`;
  await write(toolchain, npm, script);
  await write(toolchain, pnpm, script);
  const managers = await windowsReleasePackageManagers(toolchain);
  const destination = path.join(root, 'project runtime (staging)');
  const argumentsByManager = { npm: ['pack', '--pack-destination', destination], pnpm: ['-C', destination, 'build'] };
  for (const [manager, args] of Object.entries(argumentsByManager)) {
    await managers[manager](args, root);
    assert.deepEqual(JSON.parse(await readFile(path.join(root, 'argv.json'), 'utf8')), args);
  }
});

test('desktop packages include library filters, inboxes, welcome packs and assistant tools in both renderers', async t => {
  const root = await fixture(t);
  const tray = 'out/vs/platform/windows/electron-browser';
  const center = 'lp-tab-notifications studio.internalNotifications lp-notice-mark Open in Studio Open in Web';
  const library = 'lp-filter-types lp-filter-copies lp-filter-statuses studio.library.filter.reset';
  const welcome = 'lp-home-gift studio.internalClaimWelcomePack';
  const assistant = 'studio.createToolInstance studio.tool.assistant';
  assert.equal(capabilities.workbenchAssistant.besideAssistant, true);
  assert.equal(capabilities.workbenchAssistant.resumeLastConversation, true);
  const ipc = 'vscode:studioTray:preview vscode:studioTray:open vscode:studioTray:center vscode:studioTray:readAll';
  assert.equal(capabilities.notifications.trayLinks, true);
  assert.equal(capabilities.notifications.trayCenter, true);
  assert.equal(capabilities.notifications.groupedLocalResults, true);
  assert.equal(capabilities.notifications.localProjectRunHistory, true);
  assert.equal(capabilities.notifications.foregroundRunsReadSilently, true);
  assert.equal(capabilities.notifications.chatAlertCooldown, true);
  assert.equal(capabilities.notifications.readChatSummaries, true);
  assert.equal(capabilities.notifications.directNavigation, true);
  assert.equal(capabilities.notifications.assistantConversationLinks, true);
  assert.equal(capabilities.notifications.contextDetails, true);
  assert.deepEqual(capabilities.notifications.studioDestinations, ['account', 'overview', 'plans', 'orders', 'models']);
  assert.equal(capabilities.notifications.webAlternative, true);
  assert.equal(capabilities.notifications.runTitles, true);
  assert.equal(capabilities.notifications.projectAvatars, true);
  assert.equal(capabilities.notifications.categoryIcons, true);
  await write(root, `${tray}/studioTrayPreview.html`, "Content-Security-Policy default-src 'none' img-src data: #open-center");
  await write(root, `${tray}/preload-studioTrayPreview.js`, ipc + ' data:image/png;base64,');
  await write(root, 'out/mainImpl.js', ipc + ' studioTrayPreview.html');
  const renderers = ['out/vs/workbench/workbench.desktop.main.js', 'vendor/studio-web/out/vs/code/browser/workbench/workbench.js'];
  const folders = ['studio.internalGetSignInFolder', 'studio.internalResumeSignInFolder'];
  assert.equal(capabilities.accountAndModels.continueActiveGuestFolder, true);
  const kanban = ['workflow-kanban', 'studio.kanban.stop'];
  const preview = ['studio.internalInstallFilePreview', 'studio.internalControlPreviewTransfer', 'studio.internalInstalledPreviewVersions', 'studio.previewTransfers.'];
  const downloads = ['lp-transfer-tabs', 'lp-history-filters', 'studio.launchpad.downloadHistory.v1.'];
  assert.equal(capabilities.launchpadDownloads.history.storage, 'local');
  assert.ok(capabilities.launchpadDownloads.operations.includes('preview'));
  assert.deepEqual(capabilities.kanbanLaunch.surfaces, ['workbench', 'editor']);
  const graph = ['studio-git-graph', 'studio.openGitGraph', 'sg-branches', 'sg-remotes', 'sg-working', 'sg-directory', 'git._studioGraphDetails', 'git.viewCommit'];
  for (const key of ['showRemoteBranches', 'uncommittedChanges', 'inlineDetails', 'parentNavigation', 'fileTree', 'fileLineCounts', 'singleFileDiff']) {
    assert.equal(capabilities.gitGraph[key],true);
  }
  assert.deepEqual(capabilities.gitGraph.surfaces, ['conversation', 'folder', 'editor']);
  assert.equal(capabilities.gitGraph.command, 'studio.openGitGraph');
  const complete = [center, library, welcome, assistant, ...folders, ...kanban, ...preview, ...downloads, ...graph, 'lp-chat-git workflow-bot-git git-preview studio.launchpadGitReview lp-git-tool lp-native-scm studio-git-repository studio-git-command lp-worktree-folder sh-history-worktree sf-git sf-decoration git.openChange'].join(' ');
  assert.equal(capabilities.conversationGit.switchInPlace, true);
  assert.equal(capabilities.conversationGit.worktreeOptIn, true);
  assert.equal(capabilities.conversationGit.worktreeStart, 'detached');
  assert.deepEqual(capabilities.conversationGit.worktreeDetails, ['historyMarker','source','workdir','branch','id','baseRef','baseCommit']);
  assert.deepEqual(capabilities.conversationGit.folderPicker, ['branch', 'dirtyDot']);
  assert.equal(capabilities.conversationGit.savedFolderSourceControl, true);
  assert.deepEqual(capabilities.folderGit, {
    surfaces: ['steam', 'workbench'], nativeSourceControl: true, titlebar: true,
    decorations: ['list', 'icons', 'directories'], openChanges: true,
  });
  for (const renderer of renderers) await write(root, renderer, complete);
  await verifyLaunchpadPayload(root);
  for (const renderer of renderers) {
    await write(root, renderer, center);
    await assert.rejects(verifyLaunchpadPayload(root), /missing lp-filter-types/);
    await write(root, renderer, center.replace('Open in Studio', '') + ' ' + library);
    await assert.rejects(verifyLaunchpadPayload(root), /missing Open in Studio/);
    await write(root, renderer, center + ' ' + library);
    await assert.rejects(verifyLaunchpadPayload(root), /missing lp-home-gift/);
    for (const marker of [...graph, 'studio-git-repository', 'studio-git-command', 'lp-worktree-folder', 'sh-history-worktree', 'sf-git', 'sf-decoration', 'git.openChange']) {
      await write(root, renderer, complete.replace(marker, ''));
      await assert.rejects(verifyLaunchpadPayload(root), new RegExp('missing ' + marker));
    }
    await write(root, renderer, complete.replace('lp-native-scm', ''));
    await assert.rejects(verifyLaunchpadPayload(root), /missing lp-native-scm/);
    await write(root, renderer, complete.replace('studio.tool.assistant', ''));
    await assert.rejects(verifyLaunchpadPayload(root), /missing studio.tool.assistant/);
    for (const marker of [...folders, ...kanban, ...preview, ...downloads]) {
      await write(root, renderer, complete.replace(marker, ''));
      await assert.rejects(verifyLaunchpadPayload(root), error => error.message.includes(`missing ${marker}`));
    }
    await write(root, renderer, complete.replace('lp-chat-git', ''));
    await assert.rejects(verifyLaunchpadPayload(root), /missing lp-chat-git/);
    await write(root, renderer, complete);
  }
  await write(root, `${tray}/preload-studioTrayPreview.js`, 'vscode:studioTray:readAll');
  await assert.rejects(verifyLaunchpadPayload(root), /Incomplete Studio launchpad resource: .*preload/);
});
