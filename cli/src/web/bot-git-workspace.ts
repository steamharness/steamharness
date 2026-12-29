import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import { gitEnvironment, gitRepository, gitRoot, gitText } from './bot-git-repository';
import { compareGitSnapshots, gitSnapshot } from './bot-git-review';
import { t } from './localization';
import type { GitAction, GitCommand, GitWorkspace, GitRepository, GitFileChange } from './bot-git-types';

interface Target { directory: string; branch: string; head: string; remote: string; destination: string; upstream?: string; address: string; identity: string }
const run = promisify(execFile);
const unavailable = () => new Error(t('Git status changed. Refresh the comparison and try again.'));

function displayAddress(url: string) {
  if (/[\x00-\x1f\x7f]/.test(url)) return;
  if (/^(?:https|ssh|file):\/\//i.test(url)) {
    const remote = new URL(url);
    if (remote.search || remote.hash || remote.password || remote.protocol === 'https:' && remote.username) return;
    return remote.host + remote.pathname;
  }
  if (/^(?:[\w.-]+@)?[\w.-]+:[^:]/.test(url) || url.startsWith('/')) return url;
}

async function remoteTarget(directory: string, repo: GitRepository): Promise<Target | undefined> {
  // Branch operations always act on the complete repository. A subfolder only grants a scoped review.
  if (!repo.branch || !repo.head || await gitRoot(directory) !== directory) return;
  const [remoteName, remoteRef, tracking] = (await gitText(directory,
    ['for-each-ref', '--format=%(upstream:remotename)%09%(upstream:remoteref)%09%(upstream)', 'refs/heads/' + repo.branch])).split('\t');
  const remote = remoteName || 'origin';
  const destination = remoteRef || 'refs/heads/' + repo.branch;
  if (!/^[\w][\w.-]*$/.test(remote) || !destination.startsWith('refs/heads/')
    || tracking && tracking !== 'refs/remotes/' + remote + '/' + destination.slice(11)) return;
  const [url, push] = await Promise.all([
    gitText(directory, ['remote', 'get-url', '--all', remote]),
    gitText(directory, ['remote', 'get-url', '--push', '--all', remote]),
  ]);
  const address = displayAddress(url);
  if (!address || push !== url) return;
  const identity = createHash('sha256').update(url).digest('hex');
  return { directory, branch: repo.branch, head: repo.head, remote, destination, upstream: tracking || undefined, address, identity };
}

async function commits(directory: string, range: string) {
  return (await gitText(directory, ['log', '--no-show-signature', '-8', '--format=%h %s', range, '--']))
    .split('\n').filter(Boolean).map(line => line.slice(0, 180));
}

// No operation accepts a command line, remote URL, file path or ref from the webview.
async function apply(target: Target, action: GitAction, check: () => void) {
  const { directory, remote, destination, upstream, branch, head } = target;
  const exec = async (args: string[]) => {
    check();
    await run('git', ['-c', 'push.followTags=false', '-c', 'remote.' + remote + '.mirror=false', ...args], {
      cwd: directory, timeout: 30_000, windowsHide: true, maxBuffer: 1024 * 1024,
      env: { ...gitEnvironment(), GIT_ALLOW_PROTOCOL: 'https:ssh:file', GIT_OPTIONAL_LOCKS: '1',
        ...(process.env.SSH_AUTH_SOCK && { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK }) },
    });
  };
  const requireTip = async () => {
    const repo = await gitRepository(directory, false);
    if (!repo || repo.branch !== branch || repo.head !== head || repo.dirty && (action === 'pull' || action === 'sync')) throw unavailable();
    const actual = await remoteTarget(directory, repo);
    if (!actual || JSON.stringify(target) !== JSON.stringify(actual)) throw unavailable();
  };
  if (action === 'publish') {
    await requireTip();
    await exec(['push', '--no-recurse-submodules', '--set-upstream', '--', remote, 'refs/heads/' + branch + ':' + destination]);
    return;
  }
  if (!upstream) throw unavailable();
  if (action !== 'push') {
    await exec(['fetch', '--no-tags', '--no-recurse-submodules', '--no-prune', '--', remote, destination + ':' + upstream]);
    if (action === 'fetch') return;
    await requireTip();
    const tip = await gitText(directory, ['rev-parse', '--verify', upstream]);
    await exec(['merge', '--ff-only', '--no-edit', '--no-autostash', tip]);
    if (action === 'pull' || await gitText(directory, ['rev-parse', '--verify', 'HEAD']) === tip) return;
  }
  // A fast-forward pull needs no push. Only send the exact previously confirmed local commit.
  await requireTip();
  await exec(['push', '--no-recurse-submodules', '--', remote, head + ':' + destination]);
}

interface Ticket {
  target: Target; actions: GitAction[]; expires: number; valid: () => boolean;
  prepared?: GitAction;
}

/** An authenticated page can preview Git data. Only the Studio process pipe can approve a mutation. */
export class BotGitWorkspace {
  private readonly tickets = new Map<string, Ticket>();
  private busy = false;
  private readonly previews = new WeakMap<AbortSignal, {
    files: Map<string, () => Promise<GitFileChange>>; workdir: string; expires: number; readable: () => boolean;
  }>();

  async file(page: AbortSignal, workdir: string, fileId: string): Promise<GitFileChange> {
    const preview = this.previews.get(page);
    const read = preview?.files.get(fileId);
    const current = () => !page.aborted && preview && preview.workdir === workdir && this.previews.get(page) === preview
      && Date.now() < preview.expires && preview.readable();
    if (!read || !current()) throw unavailable();
    const file = await read();
    if (!current()) throw unavailable();
    return file;
  }

  async preview(workdir: string, valid?: () => boolean, source?: { page: AbortSignal; readable: () => boolean }): Promise<GitWorkspace> {
    // Only the most recent preview for a live page can resolve a file handle.
    const files = new Map<string, () => Promise<GitFileChange>>();
    if (source) this.previews.set(source.page, { files, workdir, expires: Date.now() + 180_000, readable: source.readable });
    const directory = await realpath(workdir);
    const [repo, base, current] = await Promise.all([gitRepository(directory, false), gitSnapshot(directory, true), gitSnapshot(directory)]);
    if (!repo || !base || !current) throw unavailable();
    const defer = source && repo.changed > 16 ? (load: () => Promise<GitFileChange>) => {
      const id = randomUUID();
      files.set(id, load);
      return id;
    } : undefined;
    const review = await compareGitSnapshots(base, current, defer) ?? { files: [] };
    const result: GitWorkspace = { repository: repo, review, actions: [], incoming: [], outgoing: [] };
    const target = await remoteTarget(directory, repo).catch(() => undefined);
    if (!target) return result;
    result.target = target.remote + '/' + target.destination.slice(11);
    if (target.upstream) {
      if (repo.ahead) result.outgoing = await commits(directory, target.upstream + '..HEAD').catch(() => []);
      if (repo.behind) result.incoming = await commits(directory, 'HEAD..' + target.upstream).catch(() => []);
    }
    if (!valid?.()) return result;
    const actions: GitAction[] = target.upstream ? ['fetch'] : ['publish'];
    if (target.upstream && !(repo.ahead && repo.behind)) {
      if (!repo.dirty) actions.push('pull', 'sync');
      if (repo.ahead && !repo.behind) actions.push('push');
    }
    const ticket = randomUUID();
    for (const [id, item] of this.tickets) if (item.expires < Date.now()) this.tickets.delete(id);
    if (this.tickets.size >= 32) this.tickets.delete(this.tickets.keys().next().value!);
    this.tickets.set(ticket, { target, actions, valid, expires: Date.now() + 180_000 });
    return { ...result, ticket, actions };
  }

  async command(input: GitCommand) {
    const ticket = this.tickets.get(input.ticket);
    if (!ticket || !ticket.actions.includes(input.action) || this.busy) throw unavailable();
    const { target, expires, valid } = ticket;
    const check = () => { if (Date.now() >= expires || !valid()) throw unavailable(); };
    check();
    if (!input.confirmed) {
      ticket.prepared = input.action;
      return { directory: target.directory, branch: target.branch, head: target.head,
        remote: target.address, target: target.remote + '/' + target.destination.slice(11) };
    }
    if (ticket.prepared !== input.action) throw unavailable();
    this.tickets.delete(input.ticket);
    this.busy = true;
    try {
      const repo = await gitRepository(target.directory, false);
      if (!repo || JSON.stringify(await remoteTarget(target.directory, repo)) !== JSON.stringify(target)) throw unavailable();
      await apply(target, input.action, check);
      return { ok: true };
    } finally { this.busy = false; }
  }
}
