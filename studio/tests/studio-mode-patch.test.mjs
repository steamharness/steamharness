import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ROOT, applyPatches } from '../scripts/distribution.mjs';
import { kernelLock } from './helpers/kernel-lock.mjs';
import { assertReplayFile, initPatchRepository } from './helpers/patch-replay.mjs';

test('the historical workspace-mode series replays twice without changing the index', async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), 'studio-mode-patch-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const names = ['0035-studio-workspace-modes.patch', '0036-studio-webview-focus.patch', '0037-studio-steam-workspace-tabs.patch', '0038-studio-steam-group-lifecycle.patch', '0039-studio-steam-tools.patch', '0040-studio-steam-window-chrome.patch', '0041-studio-steam-tool-instances.patch', '0042-studio-steam-header-drag.patch', '0043-studio-steam-tab-navigation.patch', '0044-studio-steam-tab-actions.patch', '0045-studio-steam-editor.patch', '0046-studio-steam-tools-width.patch', '0047-studio-steam-tab-hierarchy.patch', '0048-studio-mode-motion.patch', '0049-studio-mode-transition-cancellation.patch', '0050-studio-conversation-file-drop.patch', '0051-studio-steam-native-tool-tabs.patch', '0053-studio-mode-panel-state.patch', '0054-studio-settings.patch', '0055-studio-account-onboarding.patch', '0056-studio-settings-display-language.patch', '0057-studio-language-command-service-lifetime.patch', '0058-studio-source-native-localization.patch', '0059-studio-login-tab.patch', '0066-studio-database-workspace.patch'];
  const upstream = await kernelLock();
  names.push('0072-studio-project-release.patch', '0074-studio-release-window.patch', '0075-studio-steam-header-alignment.patch', '0076-studio-release-startup.patch', '0077-studio-mode-render-lifecycle.patch', '0079-studio-narrow-titlebar.patch');
  const original = '11b3b07389b574d902939189a115cd91f6f69b2b'; // 0079, before independent fork edits to the host files.
  const fromFork = args => execFileSync('git', args, { cwd: upstream.directory, stdio: ['ignore', 'pipe', 'pipe'] });
  let historical = true;
  try { fromFork(['cat-file', '-e', `${original}^{tree}`]); } catch { historical = false; }
  for (const [group, commit] of [['mode-files', undefined], ...(historical ? [['modes', original]] : [])]) {
    const root = path.join(fixture, group), kernel = path.join(root, 'vscode'), patches = [], paths = new Set();
    await mkdir(kernel, { recursive: true }); await mkdir(path.join(root, 'patches'));
    const git = initPatchRepository(kernel);
    for (const name of [...names].sort()) {
      let patch = await readFile(path.join(ROOT, 'patches', name), 'utf8');
      if (!commit) {
        // Depth-one installs can still replay the full lifetime of files created in this series from an empty tree.
        patch = patch.split(/(?=^diff --git )/m).filter(part => {
          const file = /^diff --git a\/(\S+) b\//.exec(part)?.[1];
          if (file && part.includes('\nnew file mode ')) paths.add(file);
          return paths.has(file);
        }).join('');
      }
      if (!patch) continue;
      const dest = path.join(root, 'patches', name);
      await writeFile(dest, patch); patches.push(dest);
      for (const line of git(['apply', '--numstat', dest]).trim().split('\n')) paths.add(line.split('\t')[2]);
    }
    assert.ok(paths.size > 0);
    const files = [...paths];
    const bytes = () => Promise.all(files.map(file => readFile(path.join(kernel, file)).catch(error => {
      if (error.code === 'ENOENT') { return null; }
      throw error;
    })));
    let expected;
    if (commit) {
      const tracked = fromFork(['ls-tree', '-r', '--name-only', '-z', commit, '--', ...paths]).toString().split('\0').filter(Boolean);
      for (const file of tracked) {
        await mkdir(path.dirname(path.join(kernel, file)), { recursive: true });
        await writeFile(path.join(kernel, file), fromFork(['show', `${commit}:${file}`]));
      }
      expected = await bytes();
      for (const patch of [...patches].reverse()) git(['apply', '--reverse', patch]);
    }
    git(['add', '--all']);
    git(['-c', 'user.name=Studio Test', '-c', 'user.email=studio@example.invalid', '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${path.join(root, 'hooks')}`, 'commit', '--allow-empty', '-qm', 'fixture']);
    const index = git(['write-tree']);
    for (let n = 0; n < 2; ++n) {
      await applyPatches(root, kernel);
      const actual = await bytes();
      expected ??= actual;
      for (const [i, file] of files.entries()) assertReplayFile(file, actual[i], expected[i]);
      assert.equal(git(['write-tree']), index);
    }
  }
});

test('the Bot management and Workflow schedule patches reproduce their integrated kernel', async t => {
  const upstream = await kernelLock();
  const base = '5befd93a2ffe32e116b58489687ac4e4edeb18de';
  const integrated = '625a0316eda5166c3152bb224891e01dcae7d385';
  const names = ['0166-studio-bot-memory-management.patch', '0167-studio-folder-bot-profiles.patch',
    '0168-studio-workflow-schedules.patch', '0169-studio-pin-stable-webview-assets.patch'];
  const receipt = JSON.parse(await readFile(path.join(ROOT, 'config/patches.json'), 'utf8'));
  const patches = names.map(name => path.join(ROOT, 'patches', name));
  for (const [i, name] of names.entries()) {
    assert.equal(receipt.patches[name], createHash('sha256').update(await readFile(patches[i])).digest('hex'), name);
  }
  const scratch = await mkdtemp(path.join(tmpdir(), 'studio-launchpad-replay-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(scratch, 'index') };
  const git = args => execFileSync('git', args, { cwd: upstream.directory, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try { git(['cat-file', '-e', `${base}^{tree}`]); git(['cat-file', '-e', `${integrated}^{tree}`]); }
  catch { return t.skip('Historical fork objects are unavailable in this shallow kernel checkout.'); }
  // These patches were authored against this base. Current kernel files may have moved since then.
  for (let i = 0; i < 2; i++) {
    git(['read-tree', base]);
    for (const patch of patches) git(['apply', '--cached', patch]);
    assert.equal(git(['write-tree']), git(['rev-parse', `${integrated}^{tree}`]));
  }
});
