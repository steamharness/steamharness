import { structuredPatch } from 'diff';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { gitBytes, gitNames, gitRoot, gitText, inside, privateGitFile, safeGitName } from './bot-git-repository';
import type { ConversationMessage, ConversationSession } from './workflow-types';
import type { GitFileChange, GitReview } from './bot-git-types';

const fileLimit = 512 * 1024;
interface Version {
  mode: string;
  // Only the index object ID is retained for clean files. A later commit or stage cannot change it.
  object?: string;
  repository?: string;
  stamp?: string;
  bytes?: Buffer;
  note?: GitFileChange['note'];
}
interface Snapshot { files: Map<string, Version>; truncated?: true }

async function diskVersion(directory: string, name: string, budget: { bytes: number }): Promise<Version | undefined> {
  const file = path.join(directory, name);
  const stat = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  });
  if (!stat) return;
  const mode = stat.mode & 0o111 ? '100755' : '100644';
  const stamp = [stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino].join(':');
  if (privateGitFile(name) || !stat.isFile() || !inside(directory, await realpath(file))) return { mode, stamp, note: 'protected' };
  if (stat.size > fileLimit || stat.size > budget.bytes) return { mode, stamp, note: 'limit' };
  budget.bytes -= stat.size;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead !== stat.size) return { mode, stamp, note: 'limit' };
    return { mode, stamp, bytes: bytes.subarray(0, bytesRead) };
  } finally { await handle.close(); }
}

/** A read-only snapshot of the visible files, including staged, unstaged and untracked
 * edits. No temporary commit, stash, index writes or copies of the whole checkout. */
export async function gitSnapshot(cwd: string, fromHead = false): Promise<Snapshot | undefined> {
  if (!await gitRoot(cwd)) return;
  const snapshot: Snapshot = { files: new Map() };
  const budget = { bytes: 8 * 1024 * 1024, repositories: 12, dirty: 2000 };
  const visit = async (directory: string, prefix: string, tree?: string) => {
    const [index, modified] = tree
      ? [await gitNames(directory, ['ls-tree', '-r', '-z', tree, '--', '.']), []]
      : await Promise.all([
        gitNames(directory, ['ls-files', '--stage', '-z', '--', '.']),
        gitNames(directory, ['ls-files', '--modified', '--others', '--exclude-standard', '-z', '--', '.']),
      ]);
    const modules = new Map<string, string>();
    const dirty = new Set(modified);
    for (const row of index) {
      const tab = row.indexOf('\t');
      const name = row.slice(tab + 1);
      if (tab < 0 || !safeGitName(name)) { snapshot.truncated = true; continue; }
      const [mode, second, third] = row.slice(0, tab).split(' ');
      const object = tree ? third : second;
      if (mode === '160000') { modules.set(name, object); continue; }
      if (!tree && third !== '0') { dirty.add(name); continue; }
      if (snapshot.files.size >= 180_000) throw new Error('Git index exceeds review limit');
      snapshot.files.set(prefix + name, { mode, object, repository: directory,
        ...((mode === '120000' || privateGitFile(prefix + name)) && { note: 'protected' as const }) });
    }
    for (const name of dirty) {
      if (modules.has(name)) continue;
      if (!safeGitName(name) || budget.dirty-- <= 0) { snapshot.truncated = true; continue; }
      const value = await diskVersion(directory, name, budget);
      if (value) snapshot.files.set(prefix + name, value);
      else snapshot.files.delete(prefix + name);
    }
    // A submodule's pointer alone misses edits before commit. Only visit initialized checkouts.
    for (const [name, object] of modules) {
      const child = path.join(directory, name);
      if (!(await lstat(path.join(child, '.git')).catch(() => undefined))) continue;
      if (budget.repositories-- <= 0 || await realpath(child) !== child || await gitRoot(child) !== child) {
        snapshot.truncated = true; continue;
      }
      await visit(child, prefix + name + '/', tree ? object : undefined);
    }
  };
  const tree = fromHead ? await gitText(cwd, ['rev-parse', '--verify', 'HEAD']).catch(() => undefined) : undefined;
  if (tree || !fromHead) await visit(await realpath(cwd), '', tree);
  return snapshot;
}

async function content(version?: Version) {
  if (!version) return Buffer.alloc(0);
  if (version.bytes) return version.bytes;
  if (!version.object || !version.repository) return;
  return gitBytes(version.repository, ['cat-file', 'blob', version.object], fileLimit).catch(() => undefined);
}

async function compareFile(name: string, before: Version | undefined, after: Version | undefined,
  budget: { bytes: number; until: number }): Promise<GitFileChange | undefined> {
  const file: GitFileChange = { path: name, status: !before ? 'added' : !after ? 'deleted' : 'modified', additions: 0, deletions: 0 };
  const note = before?.note ?? after?.note;
  if (note || budget.bytes <= 0 || Date.now() > budget.until) return { ...file, note: note ?? 'limit' };
  const [a, b] = await Promise.all([content(before), content(after)]);
  if (!a || !b) return { ...file, note: 'limit' };
  if (a.equals(b)) {
    if (before && after && before.mode === after.mode) return;
    return { ...file, note: before && after ? 'mode' : 'empty' };
  }
  if (a.includes(0) || b.includes(0)) return { ...file, note: 'binary' };
  const text = new TextDecoder('utf-8', { fatal: true });
  let left: string, right: string;
  try { left = text.decode(a); right = text.decode(b); }
  catch { return { ...file, note: 'binary' }; }
  const changes = structuredPatch(name, name, left, right, undefined, undefined, { context: 3, timeout: 75, maxEditLength: 5000 });
  if (!changes) return { ...file, note: 'limit' };
  const hunks = changes.hunks.map(({ oldStart, newStart, lines }) => ({ oldStart, newStart, lines }));
  for (const hunk of hunks) for (const line of hunk.lines) {
    if (line.startsWith('+')) file.additions++;
    if (line.startsWith('-')) file.deletions++;
  }
  const size = Buffer.byteLength(JSON.stringify(hunks));
  if (size > budget.bytes || hunks.some(hunk => hunk.lines.length > 4000)) return { ...file, note: 'limit' };
  budget.bytes -= size;
  return { ...file, hunks };
}

function deferredFile(name: string, a: Version | undefined, b: Version | undefined,
  register: (load: () => Promise<GitFileChange>) => string): GitFileChange {
  const file: GitFileChange = { path: name, status: !a ? 'added' : !b ? 'deleted' : 'modified', additions: 0, deletions: 0 };
  const note = a?.note ?? b?.note;
  if (note) return { ...file, note };
  // Capture only the two versions, never a path supplied by the view or a
  // reference to the entire repository index. An edit after listing belongs
  // to the next refresh, not to this comparison.
  const fileId = register(async () => await compareFile(name, a, b, { bytes: 512 * 1024, until: Date.now() + 5_000 })
    ?? { ...file, note: 'unchanged' });
  return { ...file, fileId };
}

export async function compareGitSnapshots(before: Snapshot, after: Snapshot,
  defer?: (load: () => Promise<GitFileChange>) => string): Promise<GitReview | undefined> {
  const files: GitFileChange[] = [];
  const budget = { bytes: 512 * 1024, until: Date.now() + 5_000 };
  let truncated = before.truncated || after.truncated;
  const names = new Set([...before.files.keys(), ...after.files.keys()]);
  for (const name of names) {
    const a = before.files.get(name), b = after.files.get(name);
    if (a && b && a.mode === b.mode && (a.object && a.object === b.object
      || a.bytes && b.bytes && a.bytes.equals(b.bytes)
      || a.stamp && a.stamp === b.stamp && (!a.bytes || !b.bytes))) continue;
    if (files.length >= (defer ? 2000 : 150)) { truncated = true; break; }
    const file = defer ? deferredFile(name, a, b, defer) : await compareFile(name, a, b, budget);
    if (file) files.push(file);
  }
  if (files.length || truncated) return { files: files.sort((a, b) => a.path.localeCompare(b.path)), ...(truncated && { truncated }) };
}

// Completion is keyed to the conversation and logical request. A durable worker can stay alive
// across many turns. Its next submission must not race the preceding turn's closing snapshot.
export class BotGitReviews {
  private readonly active = new WeakMap<ConversationSession, Map<string, { directory: string; snapshot: Snapshot }>>();
  private readonly finishing = new WeakMap<ConversationSession, Promise<void>>();

  constructor(private readonly directory: (entry: ConversationSession) => string | undefined,
    private readonly sanitize: (review: GitReview) => GitReview) {}

  async begin(entry: ConversationSession, id: string) {
    if (entry.origin || entry.dependencyBinding) return;
    await this.finishing.get(entry);
    const directory = this.directory(entry);
    if (!directory) return;
    let requests = this.active.get(entry);
    if (!requests) this.active.set(entry, requests = new Map());
    if (requests.has(id)) return;
    const snapshot = await gitSnapshot(directory).catch(() => undefined);
    if (snapshot) requests.set(id, { directory, snapshot });
  }

  discard(entry: ConversationSession, id: string) { this.active.get(entry)?.delete(id); }

  finish(entry: ConversationSession, answer: ConversationMessage, changed: () => void): Promise<void> | undefined {
    const requests = this.active.get(entry);
    const id = [answer.sessionRequestId, answer.id].find(value => !!value && requests?.has(value));
    if (!requests || !id) return this.finishing.get(entry);
    const start = requests.get(id)!;
    requests.delete(id);
    const close = async () => {
      const after = await gitSnapshot(start.directory);
      if (!after) return;
      const result = await compareGitSnapshots(start.snapshot, after);
      if (!entry.messages.includes(answer)) return;
      if (result) answer.gitReview = this.sanitize(result);
      else delete answer.gitReview;
      changed();
    };
    // Git is optional. A missing checkout must never turn a completed Bot run into a failure.
    const task = close().catch(() => undefined);
    this.finishing.set(entry, task);
    return task;
  }
}
