import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { devNull } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { t } from './localization';

import type { GitBranch, GitBranchSwitch, GitFolderStatus, GitRepository, GitStart } from './bot-git-types';

const run = promisify(execFile);
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const gitEnvironment = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|HOME|USERPROFILE|SYSTEMROOT|TMPDIR|TEMP|TMP|WINDIR|LANG)$/i.test(key))),
  GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0',
  GIT_LITERAL_PATHSPECS: '1',
});

export async function gitBytes(cwd: string, args: string[], maxBuffer = 16 * 1024 * 1024, timeout = 6_000) {
  const { stdout } = await run('git', ['-c', 'core.hooksPath=' + devNull, '-c', 'core.fsmonitor=false', ...args],
    { cwd, env: gitEnvironment(), timeout, maxBuffer, windowsHide: true, encoding: 'buffer' });
  return stdout;
}
export const gitText = async (cwd: string, args: string[]) => (await gitBytes(cwd, args)).toString('utf8').replace(/\r?\n$/, '');
export const gitNames = async (cwd: string, args: string[]) => (await gitText(cwd, args)).split('\0').filter(Boolean);
export function safeGitName(name: string) {
  return !name.includes('\ufffd') && !path.isAbsolute(name) && !name.split(/[\\/]/).some(part => !part || part === '..' || part === '.' || /^\.git$/i.test(part));
}
export function privateGitFile(name: string): boolean {
  return /(?:^|\/)(?:\.env(?:\..+)?|\.npmrc|\.netrc|\.pypirc|\.ssh|\.aws|\.gnupg|\.steamharness|credentials(?:\..+)?|id_(?:rsa|ecdsa|ed25519)|[^/]+\.(?:p12|pfx|pem|key))(?:\/|$)/i.test(name);
}
export const inside = (root: string, candidate: string) => {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

export async function gitRoot(directory: string): Promise<string | undefined> {
  try {
    const actual = await realpath(directory);
    // Most conversations run outside Git. Avoid spawning a process on that path.
    for (let cursor = actual; !existsSync(path.join(cursor, '.git')); cursor = path.dirname(cursor)) {
      if (cursor === path.dirname(cursor)) return;
    }
    const root = await realpath(await gitText(actual, ['rev-parse', '--show-toplevel']));
    if (inside(root, actual)) return root;
  } catch { /* Missing Git, a bare repo, or a directory outside a working tree. */ }
}

// The title bar and the full comparison must count files inside changed gitlinks, including
// a submodule checked out at another commit with additional staged and untracked changes.
async function submoduleChanges(parent: string, name: string, base: string, budget: { repositories: number }): Promise<number> {
  if (!safeGitName(name) || !oid.test(base) || /^0+$/.test(base) || budget.repositories-- <= 0) return 1;
  const child = path.join(parent, name);
  if (await gitRoot(child) !== child) return 1;
  try {
    const [raw, others] = await Promise.all([
      gitNames(child, ['diff', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '-z', base, '--', '.']),
      gitNames(child, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.']),
    ]);
    let count = others.length;
    for (let i = 0; i < raw.length; i += 2) {
      const [mode, , object] = raw[i].split(' ');
      count += mode === ':160000' ? await submoduleChanges(child, raw[i + 1], object, budget) : 1;
    }
    return count;
  } catch { return 1; } // An uninitialized or shallow submodule still has a pointer change.
}

async function gitStatus(directory: string, untracked: 'normal' | 'all') {
  const status = await gitNames(directory, ['status', '--porcelain=v2', '--branch', '--no-renames', '-z', '--untracked-files=' + untracked, '--', '.']);
  const field = (key: string) => status.find(row => row.startsWith('# branch.' + key + ' '))?.slice(key.length + 10);
  const name = field('head'), revision = field('oid');
  const branch = name === '(detached)' ? undefined : name;
  const head = revision && oid.test(revision) ? revision : undefined;
  const records = status.filter(row => !row.startsWith('#'));
  return { branch, head, records, field };
}

// A picker row only needs the checked-out branch and a dirty bit. Avoid listing
// refs, enumerating untracked directories or expanding individual submodule diffs.
export async function gitFolderStatuses(folders: readonly { id: string; path: string }[], signal?: AbortSignal): Promise<GitFolderStatus[]> {
  const result: GitFolderStatus[] = [];
  let index = 0;
  const read = async () => {
    while (!signal?.aborted && index < folders.length) {
      const folder = folders[index++];
      try {
        if (!await gitRoot(folder.path)) continue;
        const { branch, head, records } = await gitStatus(folder.path, 'normal');
        result.push({ id: folder.id, branch: branch || head?.slice(0, 9) || t('No commits'), dirty: records.length > 0 });
      } catch { /* Unavailable folders stay selectable without a Git label. */ }
    }
  };
  await Promise.all([read(), read()]);
  return result;
}

export async function gitRepository(directory: string, listBranches = true): Promise<GitRepository | undefined> {
  const root = await gitRoot(directory);
  if (!root) return;
  const [refs, { branch, head, records, field }] = await Promise.all([
    listBranches ? gitText(root, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(symref)', 'refs/heads/', 'refs/remotes/']) : '',
    gitStatus(directory, 'all'),
  ]);
  const budget = { repositories: 12 };
  let changed = 0;
  for (const record of records) {
    if (!record.startsWith('1 ') || record[5] !== 'S') { changed++; continue; }
    const fields = record.split(' ');
    changed += await submoduleChanges(root, fields.slice(8).join(' '), fields[6], budget);
  }
  const counts = field('ab')?.match(/^\+(\d+) -(\d+)$/);
  const branches: GitBranch[] = [];
  for (const row of refs.split('\n')) {
    const [ref, commit, symbolic] = row.split('\t');
    if (symbolic || !oid.test(commit) || !/^refs\/(heads|remotes)\//.test(ref)) continue;
    branches.push({ ref, name: ref.replace(/^refs\/(heads|remotes)\//, ''), commit });
  }
  const id = createHash('sha256').update(await realpath(directory)).digest('hex');
  return { id, branch, head, dirty: changed > 0, branches, changed, upstream: field('upstream'),
    ahead: Number(counts?.[1] ?? 0), behind: Number(counts?.[2] ?? 0) };
}

/** Switch only a ref listed for this exact checkout. Never reset a local branch,
 * discard edits, or follow a branch to a different worktree. */
export async function switchGitBranch(directory: string, selection: GitBranchSwitch, check: () => void): Promise<GitRepository> {
  const root = await realpath(directory);
  if (await gitRoot(root) !== root) throw new Error(t('Open the repository root to switch branches.'));
  const repo = await gitRepository(root);
  const target = repo?.branches.find(branch => branch.ref === selection?.ref && branch.commit === selection.commit);
  if (!repo || !target || repo.id !== selection.repository || repo.branch !== selection.branch || repo.head !== selection.head) {
    throw new Error(t('The Git selection changed. Select a branch again.'));
  }
  const remote = target.ref.startsWith('refs/remotes/');
  const name = remote ? target.name.slice(target.name.indexOf('/') + 1) : target.name;
  if (!name || name.startsWith('-') || name === '@' || name === 'HEAD' || remote && !target.name.includes('/')) {
    throw new Error(t('The Git selection changed. Select a branch again.'));
  }
  const local = repo.branches.find(branch => branch.ref === 'refs/heads/' + name);
  if (remote && local) {
    const upstream = await gitText(root, ['for-each-ref', '--format=%(upstream)', local.ref]);
    if (upstream !== target.ref && (upstream || local.commit !== target.commit)) {
      throw new Error(t('A different local branch has that name. Select the local branch or create a new worktree.'));
    }
  }
  check();
  if (repo.branch === name) return repo;
  const args = remote && !local ? ['--track', '-c', name, '--', target.ref] : ['--', name];
  try {
    await gitBytes(root, ['switch', '--no-guess', '--no-recurse-submodules', '--no-overwrite-ignore', ...args], 1024 * 1024, 45_000);
  } catch {
    throw new Error(t('Could not switch branches. Check for conflicting edits or a branch in use by another worktree.'));
  }
  const updated = await gitRepository(root);
  if (!updated || updated.id !== repo.id || updated.branch !== name) throw new Error(t('The Git selection changed. Select a branch again.'));
  return updated;
}

// Mirror only worktree contents in the selected scope. Never write the source index, run checkout
// hooks, follow a changed symlink, or silently fall back to a clean branch on an incomplete copy.
async function copyChanges(source: string, target: string): Promise<void> {
  const [tracked, others] = await Promise.all([
    gitNames(source, ['diff', '--name-only', '--relative', '--no-ext-diff', '--no-textconv', '--no-renames', '-z', 'HEAD', '--', '.']),
    gitNames(source, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.']),
  ]);
  const files = new Set([...tracked, ...others]);
  let budget = 64 * 1024 * 1024;
  if (files.size > 1000) throw new Error('Too many files');
  for (const name of files) {
    if (!safeGitName(name) || privateGitFile(name)) throw new Error('Unsafe overlay');
    const from = path.join(source, name), to = path.join(target, name);
    const info = await lstat(from).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    const existing = await lstat(to).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (existing && (!existing.isFile() || !inside(target, await realpath(to)))) throw new Error('Invalid target');
    if (!info) {
      if (existing) await unlink(to);
      continue;
    }
    if (!info.isFile() || (budget -= info.size) < 0 || !inside(source, await realpath(from))) throw new Error('Invalid source');
    // Do not even mkdir through a symlink in the destination checkout.
    let parent = target;
    for (const component of name.split('/').slice(0, -1)) {
      parent = path.join(parent, component);
      await mkdir(parent).catch(error => { if (error.code !== 'EEXIST') throw error; });
      if (!(await lstat(parent)).isDirectory() || !inside(target, await realpath(parent))) throw new Error('Invalid parent');
    }
    const input = await open(from, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (existing) await unlink(to);
      const output = await open(to, 'wx', info.mode & 0o777);
      try {
        const bytes = Buffer.alloc(info.size + 1);
        if ((await input.read(bytes)).bytesRead !== info.size) throw new Error('Source changed during copy');
        await output.writeFile(bytes.subarray(0, info.size));
      } finally { await output.close(); }
    } finally { await input.close(); }
  }
}

export async function createGitWorktree(directory: string, storage: string, start: GitStart, check?: () => void) {
  const source = await realpath(directory);
  const repo = await gitRepository(source);
  if (!repo || !start || start.repository !== repo.id || !repo.head || typeof start.commit !== 'string'
    || !oid.test(start.commit) || typeof start.ref !== 'string'
    || !(start.ref === 'HEAD' ? start.commit === repo.head : repo.branches.some(row => row.ref === start.ref && row.commit === start.commit))
    || start.local !== undefined && (start.local !== true || start.ref !== 'HEAD')) {
    throw new Error(t('The Git selection changed. Select a branch again.'));
  }
  const root = await gitRoot(source);
  if (!root || inside(root, await realpath(storage))) throw new Error(t('Choose a working folder outside the Git worktree storage location.'));
  check?.();
  const id = randomUUID().slice(0, 12);
  const branch = 'steamharness/' + id;
  const target = path.join(await realpath(storage), id);
  const workdir = path.join(target, path.relative(root, source));
  let created = false;
  try {
    await gitBytes(root, ['worktree', 'add', '--quiet', '--no-track', '-b', branch, '--', target, start.commit], 1024 * 1024, 45_000);
    created = true;
    const resolved = await realpath(workdir);
    if (resolved !== workdir || !(await lstat(resolved)).isDirectory()) throw new Error('Missing folder');
    if (start.local) {
      if (await gitText(source, ['rev-parse', '--verify', 'HEAD']) !== start.commit) throw new Error('Branch moved');
      await copyChanges(source, resolved);
    }
    check?.();
    const baseRef = start.ref === 'HEAD' && repo.branch ? 'refs/heads/' + repo.branch : start.ref;
    return { workdir: resolved, branch, baseRef, baseCommit: start.commit };
  } catch {
    // Only roll back the newly allocated, never-admitted worktree.
    if (created) {
      await gitText(root, ['worktree', 'remove', '--force', '--', target])
        .then(() => gitText(root, ['update-ref', '-d', 'refs/heads/' + branch, start.commit])).catch(() => undefined);
    }
    throw new Error(start.local
      ? t('Could not copy local changes safely. Choose a committed branch or keep using the current folder.')
      : t('Could not create a Git worktree. Check the selected branch and available disk space.'));
  }
}
