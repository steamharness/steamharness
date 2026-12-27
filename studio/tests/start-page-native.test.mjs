import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { ROOT, applyPatches } from '../scripts/distribution.mjs';
import { pinnedKernel } from './helpers/pinned-kernel.mjs';
import { kernelLock } from './helpers/kernel-lock.mjs';
import { assertReplayFile, initPatchRepository } from './helpers/patch-replay.mjs';

const file = 'src/vs/workbench/browser/parts/editor/studioStart.ts';
const compiled = await build({ stdin: { contents: `export * from './parts/editor/studioStart'; export { LaunchpadLibrary } from './studioLaunchpadLibrary';`,
  resolveDir: path.join(ROOT, 'upstream/vscode/src/vs/workbench/browser') }, bundle: true, platform: 'browser', format: 'iife',
  globalName: 'studioStart', loader: { '.css': 'empty' }, write: false });

for (const language of ['en', 'zh-cn']) test(`native overview renders current projects and folders in ${language}`, async t => {
  const bundle = JSON.parse(await readFile(path.join(ROOT, `extensions/studio-workstation/l10n/bundle.l10n${language === 'en' ? '' : '.zh-cn'}.json`), 'utf8'));
  const zh = language === 'zh-cn';
  const labels = Object.fromEntries(Object.entries({ overview: 'Project Overview',
    noWorkspace: 'No project is open.', retry: 'Retry Project Setup',
    installationLog: 'Installation Log', noInstallationOutput: 'No installation output yet.',
    unavailable: 'Unavailable', details: 'Details', installFailed: 'Dependency installation failed', validationFailed: 'Project validation failed', cancelled: 'Project setup cancelled',
    registrationFailed: 'Server registration needs attention', registering: 'Registering Project', 'type.aggregate': 'Aggregate Project',
    'type.bot': 'Bot', 'type.workflow': 'Workflow', 'type.kanban': 'Kanban' }).map(([key, message]) => [key, bundle[message]]));
  const dom = new JSDOM('<div id="host"></div>', { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const { window } = dom, { document } = window;
  window._VSCODE_NLS_LANGUAGE = language;
  window.IntersectionObserver = class { observe() {} disconnect() {} };
  const { StudioStartView, LaunchpadLibrary } = window.eval(`${compiled.outputFiles[0].text}\nstudioStart;`);
  const folder = { uri: 'file:///documents/files', name: 'files', path: '/documents/files' };
  const lastOpened = 1_785_000_000_000;
  const directoryUsage = { part: 'directory', measuredAt: lastOpened,
    usage: { state: 'ok', path: folder.path, bytes: 4096, files: 7, directories: 0, folders: [] } };
  const calls = [], service = { state: undefined, setupLogs: new Map(),
    onDidChange: callback => { service.change = callback; return { dispose() {} }; },
    onDidChangeSetupLog: callback => { service.changeLog = callback; return { dispose() {} }; }, setVisible() {} };
  let storeDetails;
  let onContextChanged;
  const contextKeys = {
    getContextKeyValue: key => key === 'studio.storeProjectDetails' ? storeDetails : undefined,
    onDidChangeContext: listener => { onContextChanged = listener; return { dispose() {} }; },
  };
  const updateStoreDetails = projects => {
    storeDetails = projects;
    onContextChanged({ affectsSome: keys => keys.has('studio.storeProjectDetails') });
  };
  const view = new StudioStartView(document.getElementById('host'), service, { executeCommand: async (...args) => {
    calls.push(JSON.parse(JSON.stringify(args)));
    if (args[0] === 'studio.internalProjectRuntimeDependencies') return [
      { name: 'steamharness', source: 'npm', installed: '0.2.7', linked: true },
      { name: '@steamharness/cli', source: 'vendor', archive: { version: '0.2.8', sha256: '1'.repeat(64) } },
    ];
  } },
    { writeText: async () => {} }, { getObject: key => key.includes(folder.uri) && key.endsWith(':directory') ? directoryUsage : undefined }, contextKeys);
  const { element } = view;
  assert.equal(element.getAttribute('aria-busy'), 'true');
  assert.equal(element.querySelectorAll('button').length, 0);
  const uri = 'file:///aggregate', avatarUrl = 'data:image/svg+xml,%3Csvg%2F%3E';
  const state = { labels, hasWorkspace: true, pending: [], recent: [{ label: 'Recent record' }], recommendations: { title: 'Store recommendation' },
    workspaceFolders: [{ uri, name: 'Aggregate folder', path: '/aggregate' }],
    projects: [{ uri, name: 'Aggregate', description: '<script>Plain text</script>', folderPath: '/aggregate', projectType: 'aggregate', version: '1.2.3', avatarUrl,
      defaultEntry: 'database', entries: [
        { entryId: 'agent', name: 'Agent', projectType: 'bot', avatarUrl, available: true },
        { entryId: 'database', name: 'Database', projectType: 'workflow', available: true },
        { entryId: 'board', name: 'Board', projectType: 'kanban', avatarUrl: 'https://example.invalid/external.svg', available: false },
      ] }] };
  service.state = state; service.change();
  assert.equal(element.getAttribute('aria-busy'), 'false');
  assert.equal(element.querySelector('.lp-section-kicker').textContent, zh ? '项目详情' : 'Project details');
  assert.equal(element.querySelector('h1').textContent, 'Aggregate');
  assert.equal(element.querySelectorAll('.lp-project-details').length, 1, 'A recognized workspace root appears only as a project');
  assert.deepEqual([...element.querySelectorAll('h2')].map(heading => heading.textContent), zh ? ['运行依赖', '本机用量', '项目入口'] : ['Runtime dependencies', 'Local usage', 'Project entries']);
  await new Promise(resolve => setImmediate(resolve));
  const section = element.querySelector('.lp-detail-runtime');
  assert.deepEqual([...section.querySelectorAll('dt')].map(node => node.textContent), ['steamharness', '@steamharness/cli']);
  assert.equal(section.querySelector('dd').textContent, zh ? '0.2.7 · 链接安装' : '0.2.7 · Linked installation');
  assert.equal(section.querySelector('.lp-detail-runtime-hash code').textContent, '1'.repeat(64));
  assert.match(section.textContent, zh ? /项目内未安装/u : /Not installed in project/u);
  assert.equal(element.querySelector('.lp-detail-location').textContent, '/aggregate');
  assert.equal(element.querySelector('.lp-detail-description').textContent, state.projects[0].description);
  assert.equal(element.querySelector('script'), null);
  assert.ok(!element.textContent.includes('Recent record') && !element.textContent.includes('Store recommendation'));
  const rows = [...element.querySelectorAll('.lp-detail-entries li')];
  assert.deepEqual(rows.map(row => [row.dataset.entryId, row.querySelector('.lp-entry-default')?.textContent, !!row.querySelector('button')]),
    [['agent', undefined, true], ['database', zh ? '默认入口' : 'Default', true], ['board', undefined, false]]);
  assert.deepEqual(rows.map(row => row.querySelector('img')?.getAttribute('src')), [avatarUrl, undefined, undefined]);
  assert.equal(rows[1].querySelector('button').getAttribute('aria-label'), `${zh ? '打开入口' : 'Open entry'}: Database`);
  assert.equal(element.querySelector('.lp-detail-actions .lp-primary').textContent, zh ? '运行项目' : 'Run project');
  assert.equal(element.querySelector('[data-action="studio.openProjectSource"]'), null);
  for (const button of element.querySelectorAll('.lp-detail-actions button, .lp-detail-entries button')) { button.click(); }
  assert.deepEqual(calls, [['studio.internalProjectRuntimeDependencies', uri, null, false],
    ['studio.internalRunProjectEntry', { uri, entryId: 'database' }],
    ['studio.internalRunProjectEntry', { uri, entryId: 'agent' }], ['studio.internalRunProjectEntry', { uri, entryId: 'database' }]]);
  const focused = rows[1].querySelector('button'); focused.focus();
  state.recent = []; state.recommendations = undefined; state.busy = true; service.change();
  assert.equal(document.activeElement, focused, 'Launchpad state must not replace or refocus current entries');
  state.platform = true; service.change();
  const submitVersion = () => element.querySelector('[data-action="studio.submitStoreProjectVersion"]');
  const store = () => element.querySelector('.studio-start-store');
  const storeFacts = () => [...store().querySelectorAll('dd')].map(item => item.textContent);
  updateStoreDetails([{ uri, status: 'notApplied' }]);
  assert.ok(element.querySelector('[data-action="studio.publishProjectToStore"]'));
  assert.deepEqual(storeFacts(), [zh ? '未申请' : 'Not applied', '—']);
  assert.equal(submitVersion(), null);
  const entryId = '10000000-2000-4000-8000-0123456789ab';
  const consoleUrl = `https://store.example/publish?projectId=${entryId}`;
  const listingUrl = `https://store.example/projects/${entryId}`;
  const verified = { uri, entryId, developerName: 'river_dev', review: { profile: 'unsubmitted', code: 'unsubmitted' }, consoleUrl, canSubmitVersion: true, canPrefillProfile: true };
  const profileEdit = () => store().querySelector('[data-action="studio.editStoreProjectProfile"]');
  const profilePrefill = () => store().querySelector('[data-action="studio.prefillStoreProjectProfile"]');
  const viewCodeReview = () => store().querySelector('button[data-action="vscode.open"]');
  updateStoreDetails([{ ...verified, uri: folder.uri }]);
  assert.equal(submitVersion(), null);
  assert.equal(store().querySelector('a'), null);
  assert.equal(profileEdit(), null);
  assert.equal(profilePrefill(), null);
  updateStoreDetails([verified]);
  assert.equal(submitVersion()?.textContent, zh ? '提交版本审核' : 'Submit Version for Review');
  assert.equal(element.querySelector('[data-action="studio.publishProjectToStore"]'), null);
  const storeLabels = () => [...store().querySelectorAll('dt')].map(item => item.textContent);
  const unsubmitted = zh ? '未提交' : 'Not submitted';
  assert.deepEqual(storeLabels(), zh ? ['资料审核状态', '代码审核状态', '开发者', 'Store ID', '跳转链接']
    : ['Profile review status', 'Code review status', 'Developer', 'Store ID', 'Links']);
  const editLabel = zh ? '编辑商店资料' : 'Edit Store Profile';
  const prefillLabel = zh ? '发送本地信息并编辑' : 'Send Local Info and Edit';
  assert.deepEqual(storeFacts(), [`${unsubmitted}${editLabel}${prefillLabel}`, unsubmitted, 'river_dev', entryId, zh ? '打开发布控制台' : 'Open Publishing Console']);
  for (const button of [profileEdit(), profilePrefill()]) {
    assert.equal(button.closest('dd'), store().querySelector('dd'));
    assert.equal(button.tagName, 'BUTTON');
    assert.ok(button.classList.contains('lp-outline') && !button.classList.contains('studio-start-action'));
  }
  assert.equal(profileEdit().disabled, true);
  assert.equal(profilePrefill().disabled, false);
  assert.equal(document.activeElement.dataset.key, focused.dataset.key, 'Changing header actions must preserve entry focus');
  profilePrefill().click();
  assert.deepEqual(calls.at(-1), ['studio.prefillStoreProjectProfile', { uri }]);
  submitVersion().click();
  assert.deepEqual(calls.at(-1), ['studio.submitStoreProjectVersion', { uri }]);
  const consoleLink = store().querySelector('a');
  assert.equal(consoleLink.href, consoleUrl);
  consoleLink.click();
  assert.deepEqual(calls.at(-1), ['studio.openStorePublishingConsole', { uri }]);
  const codeReviewUrl = 'https://server.example/store/submissions/10000000-2000-4000-8000-0123456789ac';
  updateStoreDetails([{ ...verified, review: { profile: 'approved', code: 'pending' }, canEditProfile: true, canSubmitVersion: false, codeReviewUrl, listingUrl }]);
  assert.deepEqual(storeFacts().slice(0, 4), [
    `${zh ? '审核通过' : 'Approved'}${editLabel}${prefillLabel}`, zh ? '审核中查看审核' : 'In reviewView Review', 'river_dev', entryId,
  ]);
  assert.equal(submitVersion(), null);
  assert.equal(viewCodeReview().closest('dd'), store().querySelectorAll('dd')[1]);
  assert.ok(viewCodeReview().classList.contains('lp-outline'));
  viewCodeReview().click();
  assert.deepEqual(calls.at(-1), ['vscode.open', codeReviewUrl]);
  assert.equal(profileEdit().disabled, false);
  profileEdit().click();
  assert.deepEqual(calls.at(-1), ['studio.editStoreProjectProfile', { uri }]);
  const listingLink = store().querySelectorAll('a')[1];
  assert.equal(listingLink.href, listingUrl);
  listingLink.click();
  assert.equal(calls.at(-1)[0], 'vscode.open');
  assert.equal(calls.at(-1)[1].path, `/projects/${entryId}`);
  updateStoreDetails([{ ...verified, review: { profile: 'approved', code: 'withdrawn' }, canEditProfile: true, listingUrl }]);
  assert.ok(submitVersion());
  assert.equal(viewCodeReview(), null);
  updateStoreDetails([{ uri, entryId, status: 'unverified' }]);
  assert.deepEqual(storeFacts(), [zh ? '无法核验' : 'Could not verify', entryId]);
  assert.equal(submitVersion(), null);
  assert.equal(store().querySelector('a'), null);
  assert.equal(profileEdit(), null);
  assert.equal(profilePrefill(), null);
  updateStoreDetails([{ uri, entryId, status: 'listed', listingUrl }]);
  state.projects[0].distribution = 'release'; service.change();
  assert.ok(element.textContent.includes(zh ? '发行包' : 'Release package'));
  assert.equal(element.querySelector('[data-action="studio.openProjectSource"], [data-action="studio.publishProjectToStore"]'), null);
  assert.equal(submitVersion(), null);
  assert.equal(storeFacts()[0], zh ? '已上架' : 'Listed');
  assert.equal(storeFacts()[1], zh ? '未提供' : 'Not provided');
  updateStoreDetails([{ uri, entryId, status: 'listed', developerName: 'Other developer', listingUrl }]);
  assert.equal(storeFacts()[1], 'Other developer');
  assert.deepEqual([...store().querySelectorAll('a')].map(link => link.href), [listingUrl]);
  state.workspaceFolders.push(folder);
  state.recent = [{ uri: folder.uri, label: 'Recent folder label', lastOpened }, { uri: 'file:///old', label: 'Unrelated history' }];
  service.change();
  assert.deepEqual([...element.querySelectorAll('.lp-detail-title')].map(title => title.textContent), ['Aggregate', 'files']);
  const usage = element.querySelectorAll('.lp-project-usage')[1];
  state.projects = []; state.workspaceFolders = [folder]; service.change();
  const folderDetail = element.querySelector('.lp-project-details');
  assert.equal(folderDetail.querySelector('.lp-section-kicker').textContent, zh ? '项目详情' : 'Project details');
  assert.ok(folderDetail.querySelector('.lp-detail-mark .codicon-folder'));
  assert.deepEqual([...folderDetail.querySelectorAll('.lp-detail-facts dd')].map(value => value.textContent),
    [zh ? '文件夹' : 'Folder', zh ? '已打开' : 'Open', new Date(lastOpened).toLocaleString(zh ? 'zh-CN' : 'en'), folder.path]);
  assert.equal(folderDetail.querySelector('.lp-project-usage'), usage, 'Folder usage is preserved across project updates');
  assert.equal(usage.querySelector('.lp-usage-value').textContent, '4 KiB');
  assert.equal(element.querySelector('.studio-start-empty, .lp-detail-actions, .lp-detail-runtime, .lp-detail-entries'), null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.some(([command, uri]) => command === 'studio.internalProjectRuntimeDependencies' && uri === folder.uri), false);
  const bot = { ...folder, kind: 'workspace', uri: 'file:///folder-bots/instance.code-workspace', name: 'Files - reviewer', managed: true,
    projectType: 'bot', projectId: entryId, avatarUrl, description: zh ? '文件夹 Bot 分身' : 'Folder Bot' };
  state.recent.push({ uri: bot.uri, lastOpened: lastOpened + 60000 });
  state.workspaceFolders = [bot]; service.change();
  await new Promise(resolve => setImmediate(resolve));
  const library = new LaunchpadLibrary((en, cn) => zh ? cn : en, { hoverService: { setupDelayedHover: () => ({ dispose() {} }) }, readRuntimeDependencies: async () => [] });
  t.after(() => library.dispose());
  library.update([{ ...bot, lastOpened: state.recent.at(-1).lastOpened, windowId: 1 }], [], true, '');
  library.show(bot.uri);
  const facts = root => ['.lp-detail-title', '.lp-detail-description', '.lp-detail-facts', '.lp-detail-runtime h2']
    .map(selector => root.querySelector(selector)?.textContent);
  assert.deepEqual(facts(element), facts(library.element));
  assert.equal(element.querySelector('.lp-detail-mark img').getAttribute('src'), avatarUrl);
  assert.deepEqual(calls.filter(([name, uri]) => name === 'studio.internalProjectRuntimeDependencies' && uri === bot.uri),
    [['studio.internalProjectRuntimeDependencies', bot.uri, bot.projectId, true]]);
  assert.equal(element.querySelector('.lp-detail-title').textContent, bot.name);
  assert.equal(element.querySelector('.lp-detail-type').textContent, zh ? 'Bot 分身' : 'Bot instance');
  assert.equal(element.querySelector('.lp-detail-location').textContent, folder.path);
  assert.ok(element.querySelector('.lp-detail-facts').textContent.includes(entryId));
  assert.notEqual(element.querySelector('.lp-project-usage'), usage);
  state.workspaceFolders = [];
  state.hasWorkspace = false; service.change();
  assert.equal(element.querySelector('.studio-start-empty p').textContent, labels.noWorkspace);
  assert.equal(element.querySelectorAll('button').length, 0);

  state.hasWorkspace = true; state.busy = false;
  state.pending = [
    { id: 'dependencies', name: 'Aggregate', stage: 'dependencies', status: 'failed', error: '<specific error>' },
    { id: 'validation', name: 'Aggregate', stage: 'validation', status: 'failed', dependenciesInstalled: true, error: '<specific error>' },
    { id: 'registration', name: 'Aggregate', stage: 'registration', status: 'failed', dependenciesInstalled: true, error: '<specific error>' },
  ];
  service.change();
  const statusLines = () => [...element.querySelectorAll('.studio-start-setup-status')].map(node => node.lastElementChild.textContent);
  assert.deepEqual(statusLines(), [labels.installFailed, labels.validationFailed, labels.registrationFailed].map(label => `Aggregate · ${label}`));
  const details = element.querySelector('details'); details.open = true;
  assert.equal(details.querySelector('pre').textContent, '<specific error>');
  service.change(); assert.equal(element.querySelector('details'), details); assert.equal(details.open, true);
  assert.equal(element.querySelector('[data-action="studio.showProjectSetupLog"]'), null);
  const log = element.querySelector('[data-key="setup-log:registration"]');
  const heading = document.getElementById(log.getAttribute('aria-labelledby'));
  assert.equal(heading.textContent, labels.installationLog);
  assert.equal(log.dataset.empty, labels.noInstallationOutput);
  assert.equal(log.tabIndex, 0);
  Object.defineProperties(log, { scrollHeight: { get: () => 500 }, clientHeight: { get: () => 100 } });
  log.scrollTop = 400;
  const firstOutput = 'npm: <img src=invalid>\n';
  service.setupLogs.set('registration', firstOutput); service.changeLog('registration');
  assert.equal(log.scrollTop, 500, 'New content follows the tail while the log is at the bottom');
  assert.equal(log.firstChild.textContent, firstOutput);
  const outputNode = log.firstChild;
  log.scrollTop = 50; log.focus();
  service.setupLogs.set('registration', `${firstOutput}Registry offline\n`); service.changeLog('registration');
  assert.equal(log.firstChild, outputNode, 'Streaming preserves text selection in earlier output');
  assert.equal(log.innerHTML, 'npm: &lt;img src=invalid&gt;\nRegistry offline\n');
  assert.equal(log.scrollTop, 50, 'Live output does not force readers back to the bottom');
  assert.equal(details.open, true);
  const retry = [...element.querySelectorAll('[data-action="studio.retryProjectSetup"]')].at(-1); retry.click();
  assert.deepEqual(calls.at(-1), ['studio.retryProjectSetup', 'registration']);
  state.installing = 'registration'; service.change();
  assert.equal(statusLines().at(-1), `Aggregate · ${labels.registering}`);
  assert.equal(element.querySelectorAll('details').length, 2);
  assert.equal(document.activeElement, log);
  assert.equal(log.scrollTop, 50);
  state.installing = undefined;
  state.pending = [{ id: 'stale-validation', name: 'Aggregate', stage: 'validation', status: 'cancelled', dependenciesInstalled: false }];
  service.change();
  assert.deepEqual(statusLines(), [`Aggregate · ${labels.cancelled}`]);
  assert.equal(element.contains(log), false);

  const project = { uri, name: 'New project', folderPath: '/aggregate', projectType: 'bot', defaultEntry: 'main',
    entries: [{ entryId: 'main', name: 'Main', projectType: 'bot', available: true }] };
  const setup = { id: 'new-setup', uri, name: project.name, directory: '/differently-cased-path', stage: 'dependencies', status: 'failed' };
  state.workspaceFolders = [{ uri, name: 'New project folder', path: project.folderPath }];
  state.pending = [setup]; state.installing = setup.id;
  service.change();
  assert.equal(element.querySelector('.lp-project-details'), null, 'Do not show folder details during setup');
  const liveLog = element.querySelector('.studio-start-setup-log');
  assert.ok(liveLog);
  state.projects = [project, { ...project, uri: 'file:///aggregate-other', folderPath: '/aggregate-other', name: 'Other project' }];
  setup.stage = 'validation'; setup.dependenciesInstalled = true;
  service.change();
  assert.deepEqual([...element.querySelectorAll('.lp-project-details h1')].map(heading => heading.textContent), ['Other project']);
  assert.equal(element.querySelector('.studio-start-setup-log'), liveLog, 'Discovery and validation keep the live log in place');
  state.installing = undefined; service.change();
  assert.equal(element.querySelectorAll('.lp-project-details').length, 1, 'A failed validation must not expose run actions for this project');
  assert.equal(element.querySelectorAll('[data-action="studio.retryProjectSetup"]').length, 1);
  state.pending = []; service.change();
  assert.equal(element.querySelector('.studio-start-setup'), null);
  assert.deepEqual([...element.querySelectorAll('.lp-project-details h1')].map(heading => heading.textContent), ['New project', 'Other project']);
  view.dispose();
});

for (const patchName of ['0315-studio-library-filters.patch', '0314-studio-store-developer.patch', '0236-studio-view-pending-code-review.patch', '0235-studio-separate-store-profile-actions.patch', '0234-studio-remove-project-details-source-action.patch', '0233-studio-edit-store-profile.patch', '0232-studio-split-store-review-status.patch', '0230-studio-project-store-details.patch', '0203-studio-folder-overview.patch', '0201-studio-inline-project-setup-log.patch', '0088-studio-project-overview.patch', '0070-studio-start-partial-status.patch', '0069-studio-editor-group-close.patch',
  '0061-studio-project-setup-stages.patch', '0065-studio-start-entry-targets.patch', '0067-studio-start-recent-projects.patch']) {
test(`${patchName} replays against its original files and preserves the index`, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-setup-patch-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const fork = await kernelLock();
  const kernel = path.join(directory, 'vscode');
  const patch = path.join(ROOT, 'patches', patchName), ancestor = path.join(directory, 'ancestor.index');
  const original = (args, encoding = 'utf8') => execFileSync('git', args, { cwd: fork.directory, env: { ...process.env, GIT_INDEX_FILE: ancestor }, encoding, stdio: ['ignore', 'pipe', 'pipe'] });
  const files = original(['apply', '--numstat', patch]).trimEnd().split('\n').map(line => line.split('\t')[2]);
  try {
    if (patchName === '0070-studio-start-partial-status.patch') {
      // This older patch omits blob IDs. Use the parent of its actual integration commit.
      original(['read-tree', 'fbd49daf3a780ede690297b6394f689747a8ffbb^']);
    } else original(['apply', `--build-fake-ancestor=${ancestor}`, patch]);
  } catch (error) {
    if (original(['rev-parse', '--is-shallow-repository']).trim() === 'true') return t.skip('The historical patch base is unavailable in this shallow checkout.');
    throw error;
  }
  await mkdir(kernel); await mkdir(path.join(directory, 'patches'));
  const tracked = original(['ls-files', '-z', '--', ...files]).split('\0').filter(Boolean);
  // The fork uses text=auto, so checkout-index can still choose native CRLF.
  if (tracked.length) original(['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'checkout-index', `--prefix=${kernel}/`, '--', ...tracked]);
  original(['apply', '--cached', patch]);
  const after = new Set(original(['ls-files', '-z', '--', ...files]).split('\0').filter(Boolean));
  const expected = files.map(name => after.has(name) ? original(['show', `:${name}`], 'buffer') : null);
  await copyFile(patch, path.join(directory, 'patches', patchName));
  const git = initPatchRepository(kernel);
  git(['add', '.']);
  git(['-c', 'user.name=Studio Test', '-c', 'user.email=studio@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'fixture']);
  const index = git(['write-tree']);
  for (let attempt = 0; attempt < 2; attempt++) {
    await applyPatches(directory, kernel);
    for (const [i, name] of files.entries()) {
      const result = await readFile(path.join(kernel, name)).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      assertReplayFile(name, result, expected[i]);
    }
    assert.equal(git(['write-tree']), index);
  }
});
}

test('the complete patch series applies to the pinned kernel and preserves local edits', async t => {
  const files = new Set();
  for (const name of await readdir(path.join(ROOT, 'patches'))) {
    const patch = await readFile(path.join(ROOT, 'patches', name), 'utf8');
    for (const match of patch.matchAll(/^\+\+\+ b\/(.+)$/gm)) { files.add(match[1]); }
  }
  const lock = await kernelLock();
  const tracked = execFileSync('git', ['ls-tree', '-r', '--name-only', lock.commit, '--', ...files], { cwd: path.join(ROOT, lock.path), encoding: 'utf8' }).trim().split('\n').filter(Boolean);
  const { upstream } = await pinnedKernel(t, tracked);
  const git = args => execFileSync('git', args, { cwd: upstream, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const index = git(['write-tree']);
  await applyPatches(ROOT, upstream);
  await writeFile(path.join(upstream, 'local-notes.txt'), 'preserve me');
  await applyPatches(ROOT, upstream);
  assert.equal(await readFile(path.join(upstream, 'local-notes.txt'), 'utf8'), 'preserve me');
  const expected = execFileSync('git', ['show', `${lock.commit}:${file}`], { cwd: lock.directory, encoding: 'utf8' });
  assert.equal(await readFile(path.join(upstream, file), 'utf8'), expected);
  assert.equal(git(['write-tree']), index);
});
