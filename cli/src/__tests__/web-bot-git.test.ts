import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { createGitWorktree, gitFolderStatuses, gitRepository, switchGitBranch } from '../web/bot-git-repository';
import { compareGitSnapshots, gitSnapshot, BotGitReviews } from '../web/bot-git-review';
import { BotGitWorkspace } from '../web/bot-git-workspace';
import { ConversationController } from '../web/conversation-controller';
import { ConversationState, withoutModelRequest } from '../web/conversation-state';
import { encodeSession, decodeSession } from '../web/conversation-history';
import type { Project, ConversationSession, Report, Run, Runtime } from '../web/workflow-types';
import type { AgentSessionSnapshot } from 'steamharness/agent';
import { startEntryWebServer } from './web-test-storage';
import { testDataDirectory } from './test-data-directory';
import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';

const exec = promisify(execFile);
const folders: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});
async function git(cwd: string, ...args: string[]) {
  const { stdout } = await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.autocrlf=false', ...args], { cwd, windowsHide: true });
  return stdout.trim();
}
async function fixture() {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bot-git-')));
  folders.push(base);
  const root = path.join(base, 'work space');
  const repo = (...args: string[]) => git(root, ...args);
  const put = async (name: string, value: string | Buffer) => {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, value);
  };
  await mkdir(root);
  await repo('init', '-q', '-b', 'main');
  await put('hello.ts', 'first\noriginal\nlast\n');
  await put('.gitignore', 'ignored/\n');
  await put('src/测试 1.txt', 'old\n');
  await repo('add', '.'); await repo('commit', '-qm', 'initial');
  return { base, root, repo, put };
}

it('shows light folder status for clean, modified and detached checkouts without expanding files', async () => {
  const { root, base, repo, put } = await fixture();
  const options = [{ id: 'plain', path: base }, { id: 'missing', path: path.join(base, 'missing') }, { id: 'repo', path: root }];
  expect(await gitFolderStatuses(options)).toEqual([{ id: 'repo', branch: 'main', dirty: false }]);
  await put('new/subdir/data', 'local');
  expect(await gitFolderStatuses(options)).toEqual([{ id: 'repo', branch: 'main', dirty: true }]);
  await repo('switch', '--detach');
  expect(await gitFolderStatuses(options)).toEqual([{ id: 'repo', branch: (await repo('rev-parse', 'HEAD')).slice(0, 9), dirty: true }]);
  expect(await gitFolderStatuses(options, AbortSignal.abort())).toEqual([]);
});

it('switches local and remote branches in place and never resets an existing tracking branch', async () => {
  const { root, base, put, repo } = await fixture();
  await repo('branch', 'feature/图形');
  await repo('remote', 'add', 'origin', path.join(base, 'offline.git'));
  await repo('update-ref', 'refs/remotes/origin/release/ui', 'HEAD');
  await put('untracked.txt', 'keep');
  const select = async (ref: string) => {
    const snapshot = (await gitRepository(root))!;
    const branch = snapshot.branches.find(item => item.ref === ref)!;
    return { repository: snapshot.id, branch: snapshot.branch, head: snapshot.head, ref, commit: branch.commit };
  };
  const check = vi.fn();
  const first = await select('refs/heads/feature/图形');
  const remote = await select('refs/remotes/origin/release/ui');
  expect(await switchGitBranch(root, first, check)).toMatchObject({ branch: 'feature/图形', dirty: true });
  await expect(switchGitBranch(root, remote, check)).rejects.toThrow();
  const tracked = await switchGitBranch(root, await select(remote.ref), check);
  expect(tracked).toMatchObject({ branch: 'release/ui', upstream: 'origin/release/ui' });
  await put('extra.ts', 'local'); await repo('add', 'extra.ts'); await repo('commit', '-qm', 'ahead');
  const local = await repo('rev-parse', 'HEAD');
  await repo('switch', 'main');
  expect(await switchGitBranch(root, await select(remote.ref), check)).toMatchObject({ head: local, branch: 'release/ui', ahead: 1 });
  expect(await readFile(path.join(root, 'untracked.txt'), 'utf8')).toBe('keep');
  expect((await repo('worktree', 'list', '--porcelain')).match(/^worktree /gm)).toHaveLength(1);
  expect(check).toHaveBeenCalledTimes(3);
}, 20_000);

it('keeps the checkout and edits intact on conflict, invalid selection, revoked access or a busy worktree', async () => {
  const { root, base, repo, put } = await fixture();
  await repo('switch', '-c', 'other');
  await put('hello.ts', 'incoming'); await repo('commit', '-qam', 'change');
  await repo('switch', 'main');
  const snapshot = (await gitRepository(root))!;
  const target = { repository: snapshot.id, branch: snapshot.branch, head: snapshot.head, ref: 'refs/heads/other', commit: await repo('rev-parse', 'other') };
  const check = vi.fn();
  for (const invalid of [{ ref: 'HEAD~0' }, { ref: '--force' }, { repository: 'another' }, { commit: snapshot.head! }, { head: target.commit }]) {
    await expect(switchGitBranch(root, { ...target, ...invalid }, check)).rejects.toThrow();
  }
  await expect(switchGitBranch(path.join(root, 'src'), target, check)).rejects.toThrow();
  expect(check).not.toHaveBeenCalled();
  await expect(switchGitBranch(root, target, () => { throw new Error('stale'); })).rejects.toThrow('stale');
  await put('hello.ts', 'local');
  await expect(switchGitBranch(root, target, check)).rejects.toThrow();
  expect(await readFile(path.join(root, 'hello.ts'), 'utf8')).toBe('local');
  expect(await repo('branch', '--show-current')).toBe('main');
  await repo('restore', 'hello.ts');
  await repo('worktree', 'add', path.join(base, 'existing'), 'other');
  await expect(switchGitBranch(root, target, check)).rejects.toThrow();
  expect(await repo('branch', '--show-current')).toBe('main');
  expect((await repo('worktree', 'list', '--porcelain')).match(/^worktree /gm)).toHaveLength(2);
}, 20_000);

it('switches only in a registered folder before first send and keeps using the selected branch', async () => {
  const { root, base, repo } = await fixture();
  await repo('branch', 'topic');
  const directory = path.join(base, 'assistant'); await mkdir(directory);
  const bot = project(directory);
  bot.conversation!.folderSelection = { enabled: true };
  await writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify({ id: bot.id, name: 'assistant', version: '0.1.0', entries: bot.entries, defaultEntry: 'main' }));
  await writeFile(path.join(directory, 'index.ts'), 'export {};');
  const runtime = {
    available: true, inspect: async () => ({ projects: [bot], errors: [] }), dispose() {}, cancel() {},
    run: async (request: Run) => {
      await writeFile(path.join(request.workdir!, 'edited.txt'), 'modified');
      return { status: 'success' };
    },
  } as unknown as Runtime;
  vi.stubEnv('STEAMHARNESS_WEB_HOST', 'studio');
  const app = await startEntryWebServer({ projectDir: directory, dataDir: testDataDirectory(directory),
    host: { surface: 'editor', resourceProjects: [root] }, runtime });
  try {
    const clientId = randomUUID(), sessionId = app.controller!.current.id;
    const token = new URLSearchParams(new URL(app.url).hash.slice(1)).get('session');
    const post = async (type: string, extra: object = {}, success = true) => {
      const response = await fetch(app.origin + '/api/message', { method: 'POST',
        headers: { Authorization: 'Bearer ' + token, Origin: app.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, clientId, sessionId, requestId: randomUUID(), ...extra }) });
      const body = await response.json();
      expect(response.ok, JSON.stringify(body).slice(0,200)).toBe(success);
      return body.messages?.[0];
    };
    expect(await post('ready')).toMatchObject({ botGit: true, botGitFolders: true });
    const ids = [directory, root, root, path.join(root, 'src')];
    expect((await post('bot-git-folders', { ids })).statuses).toEqual([{ id: root, branch: 'main', dirty: false }]);
    await post('bot-git-folders', { ids: Array(9).fill(root) }, false);
    const before = (await post('bot-git-repository', { workdir: root })).repository;
    expect(before).toMatchObject({ branch: 'main', dirty: false });
    const selection = { repository: before.id, branch: 'main', head: before.head, ref: 'refs/heads/topic', commit: before.head };
    await post('bot-git-switch', { workdir: path.join(root, 'src'), selection }, false);
    await post('bot-git-switch', { workdir: root, selection: { ...selection, repository: 'foreign' } }, false);
    expect(await repo('branch', '--show-current')).toBe('main');
    const switched = await post('bot-git-switch', { workdir: root, selection });
    expect(switched.repository).toMatchObject({ id: before.id, branch: 'topic', dirty: false });
    expect(await repo('branch', '--show-current')).toBe('topic');
    expect(app.controller!.current.gitWorktree).toBeUndefined();
    await post('send', { text: 'edit', workdir: root, params: {}, attachments: [] });
    await app.controller!.idle();
    await post('bot-git-folders', { ids }, false);
    const after = (await post('bot-git-repository', { workdir: directory, listBranches: false })).repository;
    expect(after).toMatchObject({ id: before.id, branch: 'topic', changed: 1, dirty: true, branches: [] });
    await post('bot-git-switch', { workdir: root, selection: { ...selection, branch: 'topic', ref: 'refs/heads/main' } }, false);
    expect(await repo('branch', '--show-current')).toBe('topic');
    expect((await repo('worktree', 'list', '--porcelain')).match(/^worktree /gm)).toHaveLength(1);
    expect((await post('bot-git-workspace')).workspace.review.files[0].path).toBe('edited.txt');
  } finally { await app.close(); }
}, 20_000);

it('uses only indexed refs, ignores non-repositories, handles detached HEAD and tracks the selected folder', async () => {
  const { root, base, repo, put } = await fixture();
  expect(await gitRepository(base)).toBeUndefined();
  await repo('branch', 'feature/图形');
  await repo('update-ref', 'refs/remotes/origin/main', 'HEAD');
  await repo('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  await put('local.txt', 'before\n');
  const state = (await gitRepository(root))!;
  expect(state).toMatchObject({ dirty: true, branch: 'main', changed: 1, ahead: 0, behind: 0 });
  expect(state.branches.map(r => r.name)).toEqual(expect.arrayContaining(['main', 'feature/图形', 'origin/main']));
  expect(state.branches).toHaveLength(3);
  expect((await gitRepository(path.join(root, 'src')))?.dirty).toBe(false);
  await repo('switch', '--detach');
  const detached = await gitRepository(root);
  expect(detached?.branch).toBeUndefined();
  expect(detached?.head).toBe(state.head);
});

it('starts detached at the selected commit with or without local state and never adds a branch', async () => {
  const { root, base, repo, put } = await fixture();
  await repo('branch', 'dev');
  await put('hello.ts', 'staged\n'); await repo('add', 'hello.ts');
  await put('hello.ts', 'working tree\n'); await put('new file', 'untracked\n'); await put('ignored/temp', 'excluded');
  await rm(path.join(root, 'src/测试 1.txt'));
  const prior = await repo('status', '--porcelain');
  const branches = await repo('show-ref', '--heads');
  const state = (await gitRepository(root))!;
  const start = { repository: state.id, ref: 'refs/heads/dev', commit: state.head! };
  await expect(createGitWorktree(root, base, { ...start, ref: '--help' })).rejects.toThrow();
  await expect(createGitWorktree(root, base, { ...start, commit: '0'.repeat(40) })).rejects.toThrow();
  await expect(createGitWorktree(root, base, { ...start, repository: 'another' })).rejects.toThrow();
  const clean = await createGitWorktree(root, base, start);
  expect(clean).toMatchObject({ baseRef: start.ref, baseCommit: start.commit });
  expect(await readFile(path.join(clean.workdir, 'hello.ts'), 'utf8')).toContain('original');
  expect(clean.id).toBe(path.basename(clean.workdir));
  expect(await git(clean.workdir, 'branch', '--show-current')).toBe('');
  expect(await git(clean.workdir, 'rev-parse', 'HEAD')).toBe(start.commit);
  const copy = await createGitWorktree(root, base, { ...start, ref: 'HEAD', local: true });
  expect(await git(copy.workdir, 'branch', '--show-current')).toBe('');
  expect(await git(copy.workdir, 'rev-parse', 'HEAD')).toBe(start.commit);
  expect(await repo('show-ref', '--heads')).toBe(branches);
  expect(await readFile(path.join(copy.workdir, 'hello.ts'), 'utf8')).toBe('working tree\n');
  expect(await readFile(path.join(copy.workdir, 'new file'), 'utf8')).toBe('untracked\n');
  await expect(readFile(path.join(copy.workdir, 'src/测试 1.txt'))).rejects.toThrow();
  await expect(readFile(path.join(copy.workdir, 'ignored/temp'))).rejects.toThrow();
  expect(await repo('branch', '--show-current')).toBe('main');
  expect(await repo('status', '--porcelain')).toBe(prior);
  await put('.env', 'fake secret');
  const registered = await repo('worktree', 'list');
  await expect(createGitWorktree(root, base, { ...start, ref: 'HEAD', local: true })).rejects.toThrow();
  expect(await repo('worktree', 'list')).toBe(registered);
  expect(await repo('show-ref', '--heads')).toBe(branches);
}, 20_000);

it('starts a remote worktree at its exact commit and allows a team-named branch later', async () => {
  const { root, base, repo, put } = await fixture();
  const ref = 'refs/remotes/origin/feature/new-ui';
  const commit = await repo('rev-parse', 'HEAD');
  await repo('update-ref', ref, commit);
  await put('hello.ts', 'on main');
  await repo('commit', '-qam', 'main ahead');
  const source = (await gitRepository(root))!;
  const tree = await createGitWorktree(root, base, { repository: source.id, ref, commit });
  expect(tree).toMatchObject({ baseRef: ref, baseCommit: commit });
  const detached = (await gitRepository(tree.workdir))!;
  expect(detached.head).toBe(commit);
  expect(detached.branch).toBeUndefined();
  expect(await repo('branch', '--format=%(refname:short)')).toBe('main');
  await git(tree.workdir, 'switch', '-c', 'team/ABC-42');
  expect((await gitRepository(tree.workdir))?.branch).toBe('team/ABC-42');
  expect((await gitRepository(root))?.branch).toBe('main');
  expect((await gitRepository(root))?.head).toBe(source.head);
});

it('reviews actual bytes per turn, including a commit, with no pre-existing edits, private text or ignored files', async () => {
  const { root, repo, put } = await fixture();
  await put('hello.ts', 'first\nlocal before\nlast\n');
  await put('already.ts', 'staged before\n'); await repo('add', 'already.ts');
  await put('already.md', 'untracked before');
  const start = (await gitSnapshot(root))!;
  await put('hello.ts', 'first\nlocal after\nlast\nextra\n');
  await put('new file.txt', 'created\n');
  await rm(path.join(root, 'src/测试 1.txt'));
  await put('ignored/tmp', 'ignored');
  await put('.env', 'fake secret');
  await put('image.png', Buffer.from([0, 1, 2, 3]));
  await repo('add', 'hello.ts', 'src', 'new file.txt'); await repo('commit', '-qm', 'in the turn');
  const end = (await gitSnapshot(root))!;
  const review = (await compareGitSnapshots(start, end))!;
  expect(review.files.map(file => file.path).sort()).toEqual(['.env', 'hello.ts', 'image.png', 'new file.txt', 'src/测试 1.txt']);
  expect(review.files.find(file => file.path === 'hello.ts')).toMatchObject({ additions: 2, deletions: 1 });
  expect(review.files.find(file => file.path.startsWith('src/'))).toMatchObject({ status: 'deleted', deletions: 1 });
  expect(review.files.find(file => file.path === 'image.png')?.note).toBe('binary');
  const text = JSON.stringify(review);
  expect(text).toContain('-local before'); expect(text).toContain('+local after');
  expect(text).not.toMatch(/fake secret|original|ignored/);
  expect(await compareGitSnapshots(end, (await gitSnapshot(root))!)).toBeUndefined();
});

it.skipIf(process.platform === 'win32')('never follows a substituted symlink into another directory', async () => {
  const { base, root } = await fixture();
  const start = (await gitSnapshot(root))!;
  await writeFile(path.join(base, 'secret'), 'outside');
  await symlink(path.join(base, 'secret'), path.join(root, 'link'));
  const review = await compareGitSnapshots(start, (await gitSnapshot(root))!);
  expect(review?.files[0]).toMatchObject({ note: 'protected' });
  expect(JSON.stringify(review)).not.toContain('outside');
});

it('finds changes inside an initialized submodule under their original paths', async () => {
  const a = await fixture(), b = await fixture(), c = await fixture();
  await b.repo('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', c.root, 'inner module');
  await b.repo('commit', '-qm', 'inner link');
  await a.repo('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', b.root, 'nested');
  await a.repo('-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init', '--recursive');
  await a.repo('commit', '-qm', 'link');
  const start = (await gitSnapshot(a.root))!;
  await a.put('nested/hello.ts', 'change inside\n');
  await a.put('nested/second.ts', 'untracked\n');
  expect((await gitRepository(a.root))?.changed).toBe(2);
  const review = await compareGitSnapshots(start, (await gitSnapshot(a.root))!);
  expect(review?.files).toMatchObject([{ path: 'nested/hello.ts', additions: 1, deletions: 3 }, { path: 'nested/second.ts', additions: 1, deletions: 0 }]);
  expect((await new BotGitWorkspace().preview(a.root)).review).toEqual(review);
  await git(path.join(a.root, 'nested'), 'commit', '-qam', 'advance the gitlink');
  await a.put('nested/inner module/hello.ts', 'nested again\n');
  await a.put('nested/inner module/added.txt', 'inside\n');
  const preview = await new BotGitWorkspace().preview(a.root);
  expect(preview.repository.changed).toBe(4);
  expect(preview.review.files).toHaveLength(preview.repository.changed);
}, 15_000);

it('previews local changes and gates fast-forward synchronization on native confirmation, ownership and a stable tip', async () => {
  const { root, base, repo, put } = await fixture();
  const remote = path.join(base, 'upstream.git');
  await git(base, 'init', '-q', '--bare', '-b', 'main', remote);
  await repo('remote', 'add', 'origin', remote);
  let writable = true;
  const host = new BotGitWorkspace();
  const preview = () => host.preview(root, () => writable);
  const initial = await preview();
  expect(initial.actions).toEqual(['publish']);
  const publish = { ticket: initial.ticket!, action: 'publish' as const };
  await expect(host.command({ ...publish, confirmed: true })).rejects.toThrow();
  await expect(host.command({ ...publish, action: 'pull' })).rejects.toThrow();
  expect(await host.command(publish)).toMatchObject({ branch: 'main', target: 'origin/main' });
  await host.command({ ...publish, confirmed: true });
  await expect(host.command(publish)).rejects.toThrow();
  await put('hello.ts', 'preview\n');
  const dirty = await preview();
  expect(dirty.actions).toEqual(['fetch']);
  expect(dirty.review.files[0]).toMatchObject({ path: 'hello.ts', additions: 1, deletions: 3 });
  await repo('commit', '-qam', 'change locally');
  const ahead = await preview();
  expect(ahead.repository).toMatchObject({ ahead: 1, behind: 0, upstream: 'origin/main' });
  expect(ahead.outgoing[0]).toContain('change locally');
  const sync = { ticket: ahead.ticket!, action: 'sync' as const };
  await host.command(sync); writable = false;
  await expect(host.command({ ...sync, confirmed: true })).rejects.toThrow();
  expect((await preview()).actions).toEqual([]);
  writable = true;
  await host.command({ ...sync, confirmed: true });
  expect((await preview()).repository.ahead).toBe(0);
  const other = path.join(base, 'second');
  await git(base, 'clone', '-q', remote, other);
  await writeFile(path.join(other, 'there'), 'incoming');
  await git(other, 'add', 'there'); await git(other, 'commit', '-qm', 'remote change'); await git(other, 'push', '-q');
  const fetch = { ticket: (await preview()).ticket!, action: 'fetch' as const };
  await host.command(fetch); await host.command({ ...fetch, confirmed: true });
  const behind = await preview();
  expect(behind.repository.behind).toBe(1); expect(behind.incoming[0]).toContain('remote change');
  const pull = { ticket: behind.ticket!, action: 'pull' as const };
  await host.command(pull); await host.command({ ...pull, confirmed: true });
  expect(await readFile(path.join(root, 'there'), 'utf8')).toBe('incoming');
  const stale = { ticket: (await preview()).ticket!, action: 'sync' as const };
  await host.command(stale);
  await put('hello.ts', 'a new commit\n'); await repo('commit', '-qam', 'after confirmation');
  await expect(host.command({ ...stale, confirmed: true })).rejects.toThrow();
}, 45_000);

function project(directory: string): Project {
  return { id: randomUUID(), uri: '', entryId: 'main', aggregateName: 'Git', name: 'Git', defaultEntry: 'main',
    entries: [{ entryId: 'main', type: 'bot', root: '.', name: 'Git', entry: 'index.ts' }], entryRoot: directory,
    folderPath: directory, projectType: 'bot', fields: [], entrypoints: [], conversation: { inputQueue: { enabled: true } } };
}

function controller(directory: string, runtime: Partial<Runtime>, durable = false) {
  const bot = project(directory);
  if (durable) bot.conversation!.durable = { enabled: true };
  return new ConversationController(bot, runtime as Runtime, {}, { save: async () => {}, changed() {}, log() {},
    git: new BotGitReviews(() => directory, value => value) });
}

it('captures queued turns separately, persists exact patches and excludes their text from broadcasts and exports', async () => {
  const { root, put } = await fixture();
  await put('hello.ts', 'pre-existing change\n');
  const chat = controller(root, { run: async request => {
    await put('hello.ts', request.args!.at(-1) + '\n');
    return { status: 'success' };
  } });
  const submit = (text: string) => chat.send({ text, attachments: [], params: {} });
  await submit('first turn'); await submit('second turn'); await chat.idle();
  await put('hello.ts', 'later change\n');
  const history = decodeSession(encodeSession(chat.current, 0));
  const changes = history.messages.filter(row => row.role === 'assistant').map(row => row.gitReview?.files[0].hunks?.[0].lines);
  expect(changes).toEqual([['-pre-existing change', '+first turn'], ['-first turn', '+second turn']]);
  const view = new ConversationState(true).session(history);
  expect(view.messages[1].gitReview?.files[0]).toMatchObject({ path: 'hello.ts', additions: 1, deletions: 1 });
  expect(JSON.stringify(view)).not.toContain('pre-existing change');
  expect(new ConversationState().session(history).messages[1].gitReview).toBeUndefined();
  expect(withoutModelRequest(history.messages[1])).not.toHaveProperty('gitReview');
  chat.dispose();
}, 15_000);

it('finishes each durable reply before its worker exits and keeps later snapshots on the correct message', async () => {
  const { root, put } = await fixture();
  let emit!: (event: Record<string, unknown>) => void, end!: (report: Report) => void;
  const frame = { version: 1, ownerId: 'worker', revision: 0, conversationId: 1, foreground: false, backgroundCount: 0, epoch: 0,
    configuration: { version: 0, provider: 'fixture', model: 'model', effort: 'off' }, prompt: { hash: 'digest', version: 1 }, plan: { version: 0, items: [] },
    tasks: [], history: [], contexts: [], receipts: [], records: [], usage: [], conversations: [{ id: 1, title: 'Main', background: false }],
    turns: [] } as AgentSessionSnapshot;
  const reply = async (requestId: string, text: string) => {
    await put('hello.ts', text + '\n');
    frame.revision++;
    const entryId = frame.turns.length * 2 + 1;
    frame.turns.push({ requestId, conversationId: 1, prompt: text, mode: 'followUp', status: 'done', epoch: 0, entryId, answerId: entryId + 1, items: [] });
    emit({ type: 'node_chunk', chunk: { type: 'output_item_start', item: { id: 'agent-session', content: structuredClone(frame), metadata: { kind: 'agent-session' } } } });
  };
  const chat = controller(root, {
    run: async (input, sender) => {
      emit = sender;
      const done = new Promise<Report>(resolve => { end = resolve; });
      await reply(input.runId + ':agent:build', 'durable first'); return done;
    },
    agentControl: async (_, command) => {
      if (command.type !== 'submit') throw new Error('Unexpected operation');
      await reply(command.requestId, command.prompt);
      return { requestId: command.requestId, conversationId: 1, status: 'accepted' };
    },
  }, true);
  try {
    await chat.send({ text: 'first', attachments: [], params: {} });
    await expect.poll(() => chat.current.messages.at(-1)?.gitReview?.files[0].additions, { timeout: 8000 }).toBe(1);
    expect(chat.current.activeRunId).toBeTruthy();
    await chat.send({ text: 'next', attachments: [], params: {} });
    await expect.poll(() => chat.current.messages.at(-1)?.gitReview?.files[0].hunks?.[0].lines, { timeout: 8000 }).toEqual(['-durable first', '+next']);
  } finally { end?.({ status: 'success' }); await chat.idle(); chat.dispose(); }
}, 20_000);

it('uses the authenticated session workdir, binds checkout at first send and allows only scoped history lookups over HTTP', async () => {
  const { root, base, repo } = await fixture();
  const directory = path.join(base, 'project'); await mkdir(directory);
  const bot = project(directory);
  await writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify({ id: bot.id, name: 'git-test', version: '0.1.0', entries: bot.entries, defaultEntry: 'main' }));
  await writeFile(path.join(directory, 'index.ts'), 'export {};');
  const runs: Run[] = [];
  const runtime = {
    available: true, inspect: async () => ({ projects: [bot], errors: [] }), dispose() {}, cancel() {},
    run: async (request: Run) => {
      runs.push(request);
      await writeFile(path.join(request.workdir!, 'hello.ts'), 'edit ' + runs.length + '\n');
      return { status: 'success' };
    },
  } as unknown as Runtime;
  vi.stubEnv('STEAMHARNESS_WEB_HOST', 'studio');
  const app = await startEntryWebServer({ projectDir: directory, dataDir: testDataDirectory(directory), workdir: root,
    host: { surface: 'editor' }, runtime });
  try {
    const clientId = randomUUID(), sessionId = app.controller!.current.id;
    const token = new URLSearchParams(new URL(app.url).hash.slice(1)).get('session');
    const post = async (type: string, extra: object = {}, ok = true) => {
      const reply = await fetch(app.origin + '/api/message', { method: 'POST',
        headers: { Authorization: 'Bearer ' + token, Origin: app.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, clientId, sessionId, requestId: randomUUID(), ...extra }) });
      const body = await reply.json();
      expect(reply.ok, JSON.stringify(body).slice(0, 200)).toBe(ok);
      return body.messages;
    };
    expect((await post('ready'))[0].botGit).toBe(true);
    const state = (await post('bot-git-repository'))[0].repository;
    expect(state).toMatchObject({ branch: 'main', dirty: false });
    expect((await post('bot-git-repository', { workdir: directory }))[0].repository).toBeUndefined();
    await post('bot-git-workspace', { sessionId: randomUUID() }, false);
    const gitStart = { repository: state.id, ref: 'HEAD', commit: state.head };
    const send = { text: 'edit', params: {}, attachments: [] };
    const requestId = randomUUID();
    await post('send', { ...send, gitStart, requestId }); await app.controller!.idle();
    await post('send', { ...send, gitStart, requestId });
    expect(runs).toHaveLength(1);
    expect(runs[0].workdir).toBeTruthy(); expect(runs[0].workdir).not.toBe(root);
    expect(await repo('status', '--porcelain')).toBe('');
    expect(await repo('branch', '--show-current')).toBe('main');
    await post('send', { ...send, gitStart }, false);
    await post('send', send); await app.controller!.idle();
    expect(runs[1].workdir).toBe(runs[0].workdir);
    expect(await git(runs[0].workdir!, 'branch', '--show-current')).toBe('');
    const tree = { source: root, id: path.basename(runs[0].workdir!), baseRef: 'refs/heads/main', baseCommit: state.head };
    expect(app.controller!.current.gitWorktree).toEqual(tree);
    expect(decodeSession(encodeSession(app.controller!.current, 5)).gitWorktree).toEqual(tree);
    const reopened = (await post('ready'))[0].sessions.find((item: ConversationSession) => item.id === sessionId);
    expect(reopened).toMatchObject({ workdir: runs[0].workdir, gitWorktree: tree });
    const messageId = app.controller!.current.messages[1].id;
    const row = (await post('ready'))[0].sessions.find((item: ConversationSession) => item.id === sessionId).messages[1];
    expect(row.gitReview.files[0].hunks).toBeUndefined();
    const [result] = await post('bot-git-review', { messageId });
    expect(result.review.files[0].hunks[0].lines).toContain('+edit 1');
    await post('bot-git-review', { messageId: randomUUID(), path: '/arbitrary' }, false);
    const [live] = await post('bot-git-workspace');
    expect(live.workspace.review.files[0].hunks[0].lines).toContain('+edit 2');
    const selected = runs[1].workdir!;
    await Promise.all(Array.from({ length: 175 }, (_, i) => writeFile(path.join(selected, 'file-' + i + '.txt'), 'change ' + i)));
    await writeFile(path.join(selected, '.env'), 'private value');
    const [listing] = await post('bot-git-workspace', { lazy: true });
    const files = listing.workspace.review.files;
    expect(files.length).toBeGreaterThan(175);
    expect(files).toHaveLength(listing.workspace.repository.changed);
    expect(listing.workspace.review.truncated).toBeUndefined();
    expect(JSON.stringify(files)).not.toContain('private value');
    expect(files.find((row: { path: string }) => row.path === '.env')).not.toHaveProperty('fileId');
    const file = files[160];
    expect(file.hunks).toBeUndefined();
    expect(file.fileId).toBeTruthy();
    await writeFile(path.join(selected, file.path), 'later edit');
    const [detail] = await post('bot-git-workspace', { fileId: file.fileId, path: '.env' });
    expect(detail.file.path).toBe(file.path);
    expect(detail.file.hunks[0].lines.join('')).toContain('+change ');
    expect(JSON.stringify(detail)).not.toContain('later edit');
    await post('bot-git-workspace', { fileId: randomUUID() }, false);
    await post('bot-git-workspace', { fileId: '../.env' }, false);
    await post('bot-git-workspace', { lazy: true });
    await post('bot-git-workspace', { fileId: file.fileId }, false);
    await post('studio-bot-git', { action: 'sync', confirmed: true }, false);
  } finally { await app.close(); }
}, 30_000);
