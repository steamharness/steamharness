import * as vscode from 'vscode';
import { defaultProjectCardBackgroundColor } from '@steamharness/project-card-metadata';
import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
import { readProjectInfo, resolveProjectName } from '@steamharness/project-info';
import { readProjectDeclarationWithReader, selectProjectEntry } from '@steamharness/project-manifest';
import { downloadedStudioProject, hasStudioDownloadRecord, parseStudioReleaseProject } from '../../../upstream/vscode/src/vs/platform/window/common/studioReleaseProject';
import type { LibraryArtwork, ProjectType, RecentMetadata, RecentProject } from './projects';
import type { Launcher } from './workflow-cli-types';

interface Detection { type?: ProjectType; metadata?: RecentMetadata; checked: number; pending?: Promise<ProjectType | undefined> }
const ignored = new Set(['node_modules', 'dist', 'out', 'build', 'vendor', 'upstream']);
const botColors = ['#0f766e', '#be123c', '#166534', '#92400e', '#1d4ed8', '#6d28d9', '#155e75', '#9d174d'];

function defaultBotCard(identity: string) {
  let hash = 2166136261;
  for (const char of identity) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return { icon: 'bot' as const, iconBackgroundColor: botColors[(hash >>> 0) % botColors.length] };
}

/** Reads declarations only. Recent folders must never supply executable inspection code. */
export class ProjectIcons implements vscode.Disposable {
  private readonly cache = new Map<string, Detection>();
  private readonly updates = new Map<string, RecentMetadata>();
  private readonly changes = new vscode.EventEmitter<ReadonlyMap<string, RecentMetadata>>();
  readonly onDidChange = this.changes.event;
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly libraryWatchers = new Map<string, vscode.FileSystemWatcher>();
  private timer?: ReturnType<typeof setTimeout>;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private disposed = false;

  constructor(_launcher: Launcher, private readonly log: (message: string) => void = () => undefined, history: RecentProject[] = [], private readonly importedProjects: () => unknown = () => undefined) {
    for (const { uri, kind, projectType, avatarUrl, version, artwork, distribution, projectId, entries, projectName, description } of history) {
      if (kind === 'folder') this.cache.set(uri, { type: projectType, metadata: { projectType, avatarUrl, version, artwork, distribution, projectId, entries, projectName, description }, checked: 0 });
    }
    const watcher = vscode.workspace.createFileSystemWatcher('**/{steamharness.json,steamharness.release.json,studio-cover.webp,studio-cover.jpg,studio-cover.png,download.json,*.ts}');
    this.subscriptions.push(watcher, watcher.onDidChange(uri => this.invalidate(uri)), watcher.onDidCreate(uri => this.invalidate(uri)),
      watcher.onDidDelete(uri => this.invalidate(uri)), vscode.window.onDidChangeWindowState(state => { if (state.focused) { this.refresh(); } }));
  }

  get(uri: string): ProjectType | undefined {
    void this.resolve(uri);
    return this.cache.get(uri)?.type;
  }

  metadata(uri: string): RecentMetadata | undefined { void this.resolve(uri); return this.cache.get(uri)?.metadata; }
  getVersion(uri: string): string | undefined { return this.metadata(uri)?.version; }
  getAvatarUrl(uri: string): string | undefined { return this.metadata(uri)?.avatarUrl; }

  /** Resolve the saved Bot, never the replacement occupying its path or another default entry. */
  async folderBotIdentity(uri: string, projectId: string, entryId: string) {
    const [project] = await this.resolveMany([uri]);
    if (!project?.projectName || project.projectId !== projectId) return;
    const entry = project.entries?.find(item => item.entryId === entryId && item.type === 'bot');
    if (!entry) return;
    return {
      avatarUrl: project.avatarUrl, accentColor: project.artwork?.accentColor,
      botSource: { name: project.projectName, entryName: entry.name, entryAvatarUrl: entry.avatarUrl },
    };
  }

  /** The launchpad has no workspace roots, so a workspace glob cannot see edits in other windows. */
  watchLibraryManifests(projects: Iterable<RecentProject>): void {
    if (this.disposed || vscode.workspace.workspaceFolders?.length) return;
    const active = new Set<string>();
    for (const project of projects) {
      if (project.kind !== 'folder' || !project.uri.startsWith('file:')) continue;
      active.add(project.uri);
      if (this.libraryWatchers.has(project.uri)) continue;
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.parse(project.uri), 'steamharness.json'));
      const refresh = () => this.refresh();
      watcher.onDidCreate(refresh); watcher.onDidChange(refresh); watcher.onDidDelete(refresh);
      this.libraryWatchers.set(project.uri, watcher);
    }
    for (const [uri, watcher] of this.libraryWatchers) {
      if (!active.has(uri)) { watcher.dispose(); this.libraryWatchers.delete(uri); }
    }
  }

  refresh(): void {
    if (this.disposed) { return; }
    ++this.generation;
    for (const entry of this.cache.values()) { entry.checked = 0; entry.pending = undefined; }
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => { void this.resolveMany([...this.cache.keys()]); }, 350);
  }

  private invalidate(file: vscode.Uri): void {
    if (file.path.split('/').some(part => ignored.has(part))) { return; }
    if ([...this.cache.keys()].some(uri => file.toString().startsWith(`${uri}/`))) { this.refresh(); }
  }

  async resolveMany(uris: string[]): Promise<Array<RecentMetadata & { uri: string }>> {
    const queue = [...new Set(uris)], results: Array<RecentMetadata & { uri: string }> = [];
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (let uri = queue.shift(); uri; uri = queue.shift()) { await this.resolve(uri); results.push({ uri, ...this.cache.get(uri)?.metadata }); }
    }));
    return results;
  }

  async resolveBuiltinProjects(directories: string[]) {
    const uris = directories.map(directory => vscode.Uri.file(directory));
    const metadata = new Map((await this.resolveMany(uris.map(uri => uri.toString()))).map(project => [project.uri, project]));
    return uris.flatMap(uri => {
      const key = uri.toString(), project = metadata.get(key);
      if (project?.distribution === 'release' && project.projectName) {
        return [{ ...project, kind: 'folder' as const, path: uri.fsPath, name: project.projectName }];
      }
      // A release or child declaration can still be locked on first launch.
      // Retry just this card on the next scan, not after the normal 15s TTL.
      const entry = this.cache.get(key);
      if (entry) entry.checked = 0;
      return [];
    });
  }

  private resolve(uri: string): Promise<ProjectType | undefined> {
    if (this.disposed) { return Promise.resolve(undefined); }
    let root: vscode.Uri;
    try { root = vscode.Uri.parse(uri); } catch { return Promise.resolve(undefined); }
    const entry = this.cache.get(uri) ?? { checked: 0 };
    this.cache.set(uri, entry);
    if (entry.pending) { return entry.pending; }
    if (Date.now() - entry.checked < 15_000) { return Promise.resolve(entry.type); }
    const generation = this.generation;
    const pending = this.inspect(root).then(metadata => {
      if (this.disposed) { return undefined; }
      if (generation !== this.generation) { return this.resolve(uri); }
      const changed = JSON.stringify(entry.metadata) !== JSON.stringify(metadata);
      entry.type = metadata.projectType;
      entry.metadata = metadata;
      if (changed) { this.updates.set(uri, metadata); this.publish(); }
      return entry.type;
    }).catch(error => { this.log(`Project icon ${uri}: ${String(error)}`); return entry.type; }).finally(() => {
      if (entry.pending === pending) { entry.pending = undefined; entry.checked = Date.now(); }
    });
    entry.pending = pending;
    return pending;
  }

  private publish(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (!this.disposed) { const updates = new Map(this.updates); this.updates.clear(); this.changes.fire(updates); }
    }, 100);
  }

  async inspect(root: vscode.Uri): Promise<RecentMetadata> {
    const empty: RecentMetadata = { projectType: undefined, avatarUrl: undefined, version: undefined, projectId: undefined, distribution: undefined,
      artwork: undefined, entries: undefined, projectName: undefined, description: undefined };
    if (!['file', 'vscode-remote'].includes(root.scheme)) { return empty; }
    const read = async (uri: vscode.Uri, limit = 2_000_000): Promise<string> => {
      if ((await vscode.workspace.fs.stat(uri)).size > limit) { throw new Error('Project declaration is too large.'); }
      return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
    };
    let document = '', pkg: Record<string, unknown> | undefined;
    try { document = await read(vscode.Uri.joinPath(root, 'steamharness.json')); pkg = JSON.parse(document); }
    catch (error) {
      if (!(error instanceof SyntaxError) && (error as vscode.FileSystemError).code !== 'FileNotFound') { throw error; }
    }
    const children = await Promise.resolve(vscode.workspace.fs.readDirectory(root)).catch(() => []);
    const files = children.filter(([name, type]) => type === vscode.FileType.File && !name.startsWith('.')).map(([name]) => name).sort();
    const fallback = { ...empty, artwork: { files: files.slice(0, 3) } };
    if (!pkg) { return fallback; }
    const uri = root.toString();
    let distribution: RecentMetadata['distribution'];
    if (pkg.distribution !== undefined) {
      const release = await read(vscode.Uri.joinPath(root, 'steamharness.release.json')).catch(() => undefined);
      if (release && parseStudioReleaseProject(uri, document, release)) { distribution = 'release'; }
    } else {
      const receipt = children.some(([name]) => name === '.steamharness') ? await read(vscode.Uri.joinPath(root, '.steamharness', 'download.json'), 2048).catch(() => undefined) : undefined;
      const imports = this.importedProjects();
      if ((receipt || hasStudioDownloadRecord(imports, uri)) && downloadedStudioProject(uri, document, imports, receipt)) { distribution = 'download'; }
    }
    const manifest = await readProjectDeclarationWithReader(pkg, async relative => JSON.parse(await read(vscode.Uri.joinPath(root, relative, 'steamharness.json')))).catch(() => undefined);
    if (!manifest) {
      // An installed package can identify its format even if this host cannot inspect its child entries.
      return distribution ? { ...fallback, distribution, projectId: String(pkg.id), version: String(pkg.version) } : fallback;
    }
    if (pkg.distribution === undefined) { distribution ??= 'source'; }
    const primary = selectProjectEntry(manifest);
    const projectType = primary.type;
    const identity = manifest.projectId || uri;
    const primaryCard = manifest.projectCard ?? primary.projectCard ?? (projectType === 'bot' ? defaultBotCard(identity) : undefined);
    const avatarUrl = projectAvatarDataUrl(primaryCard, projectType);
    const cover = ['studio-cover.webp', 'studio-cover.png', 'studio-cover.jpg'].find(name => files.includes(name));
    const visible = manifest.entries.slice(0, 3);
    if (!visible.includes(primary)) { visible[visible.length - 1] = primary; }
    const artwork: LibraryArtwork = {
      accentColor: primaryCard?.iconBackgroundColor ?? defaultProjectCardBackgroundColor(projectType),
      entries: visible.map(e => e === primary ? avatarUrl
        : projectAvatarDataUrl(e.projectCard ?? (e.type === 'bot' ? defaultBotCard(`${identity}:${e.entryId}`) : undefined), e.type)),
    };
    if (cover) {
      const stat = await Promise.resolve(vscode.workspace.fs.stat(vscode.Uri.joinPath(root, cover))).catch(() => undefined);
      if (stat && stat.size > 0 && stat.size <= 2_000_000) artwork.cover = { name: cover, mtime: stat.mtime };
    }
    const entries = manifest.entries.map(entry => ({ entryId: entry.entryId, name: resolveProjectName(entry.name, readProjectInfo(entry), vscode.env.language),
      type: entry.type, primary: entry.entryId === manifest.defaultEntry,
      ...(entry.projectCard && { avatarUrl: projectAvatarDataUrl(entry.projectCard, entry.type) }) }));
    return { projectType, version: manifest.version, projectId: manifest.projectId, avatarUrl, artwork, distribution, entries,
      projectName: resolveProjectName(manifest.name, readProjectInfo(manifest), vscode.env.language), description: manifest.description };
  }

  dispose(): void {
    this.disposed = true; ++this.generation; clearTimeout(this.timer); clearTimeout(this.refreshTimer);
    for (const watcher of this.libraryWatchers.values()) watcher.dispose();
    this.libraryWatchers.clear();
    for (const subscription of this.subscriptions) { subscription.dispose(); }
    this.changes.dispose(); this.cache.clear();
  }
}
