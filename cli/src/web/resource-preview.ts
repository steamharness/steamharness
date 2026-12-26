import {readCachedConfigurationFile} from 'steamharness';
import {readConfigurationFile} from './configuration-files';
import { createLocalProjectConfigurationStore } from 'steamharness';
import { applyConfigurationAction,configurationSnapshot, type ProjectConfigurationState } from '@steamharness/project-configuration';
import { readProjectDeclarationFromDirectory } from '@steamharness/project-manifest/node';
import { randomUUID } from 'node:crypto';
import { marked } from 'marked';
import { decodeHTMLStrict } from 'entities';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  parseKanbanBridgeCall, parseKanbanMethodInvocation, type KanbanInjectedConfiguration,
} from '@steamharness/kanban-project';
import type { ResourceCard } from './resource-cards';
import { isLocalBuiltinAssistant } from './assistant-project';
import type { Project, Runtime } from './workflow-types';
import type { WebConnection } from './runtime';
import { KanbanPreview } from './kanban-preview';
import { KanbanMethodHub } from './kanban-methods';
import { KanbanDiagnostics, type KanbanReadAttempt } from './kanban-diagnostics';
import { t, locale } from './localization';
import { readLocalEntryResource } from './local-resource-reader';

export interface ResourcePreviewData {
  card: ResourceCard;
  project?: Project;
  content?: unknown;
  markdownImages?: { href: string; url: string }[];
  format?: 'markdown' | 'text' | 'json' | 'image' | 'browser' | 'kanban' | 'project';
  kanban?: { url: string; nonce: string; configuration: KanbanInjectedConfiguration };
}
interface PreviewEntry {
  controller?: AbortController;
  data: ResourcePreviewData;
  images?: Map<string, { root: string; filename: string; mimeType: string }>;
  local?: KanbanPreview;
  remote?: { url: URL; prefix: string; connection: WebConnection };
  methods?: KanbanMethodHub;
  diagnostics?: KanbanDiagnostics;
  clients?: Map<string, { instanceId: string; seen: number; disconnect(): void; messages: Record<string, any>[] }>;
}

const imageMimeTypes: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.ico': 'image/vnd.microsoft.icon',
};
function insideProject(root: string, filename: string): boolean {
  const relative = path.relative(root, filename);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// Targets come from saved tool results; clients only select a card and an action.
export class ResourcePreviews {
  private readonly entries = new Map<string, PreviewEntry>();
  private generation = 0;
  private lifetime = new AbortController();
  private poll?: ReturnType<typeof setInterval>;
  private polling = false;
  private readonly configurationReaders = new Map<string, { read(): Promise<ProjectConfigurationState>; revision: number }>();
  constructor(private readonly owner: Project, private readonly runtime: Runtime, private readonly storageDir: string,
    private readonly connection: () => WebConnection | undefined,
    private readonly resourceProjects: () => readonly string[] = () => [], private readonly changed: () => void = () => {},
    private readonly basePath = '') {}

  private remove(id: string): void {
    const entry = this.entries.get(id);
    this.entries.delete(id);
    entry?.controller?.abort(); entry?.methods?.clear(); entry?.diagnostics?.clear();
    for (const client of entry?.clients?.values() ?? []) client.disconnect();
  }
  clear(): void { this.generation++; this.lifetime.abort(); this.lifetime = new AbortController(); for (const id of this.entries.keys()) this.remove(id); this.configurationReaders.clear(); }
  close(): void { this.clear(); clearInterval(this.poll); }
  private watchConfiguration(key: string, revision: number, read: () => Promise<ProjectConfigurationState>): void {
    this.configurationReaders.set(key, { read, revision });
    this.poll ??= setInterval(() => {
      if (this.polling || !this.configurationReaders.size) return;
      this.polling = true;
      const generation = this.generation;
      void Promise.all([...this.configurationReaders.values()].map(async reader => {
        try { return (await reader.read()).revision !== reader.revision; }
        catch { return false; } // A failed request must not publish an uncommitted configuration.
      })).then(changes => {
        if (generation === this.generation && changes.some(Boolean)) { this.clear(); this.changed(); }
      }).finally(() => { this.polling = false; });
    }, 1000);
    this.poll.unref();
  }
  get revision(): number { return this.generation; }

  private async server(id: string, suffix: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<any> {
    const connection = this.connection();
    if (!connection) { throw new Error(t('Please sign in to preview this server resource.')); }
    const response = await fetch(`${connection.serverUrl}/api/projects/${encodeURIComponent(id)}${suffix}`, {
      ...init, headers: { Authorization: `Bearer ${connection.accessToken}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
    });
    const result = await response.json();
    if (!response.ok || result.errCode !== 0) { throw new Error(result.errMessage || t('You do not have access to this resource.')); }
    return result.data;
  }

  private async assistantChild(directory: string, id: string, entryId: string): Promise<boolean> {
    const assistant = this.owner.assistant;
    if (!assistant || !isLocalBuiltinAssistant(this.owner) || !path.isAbsolute(directory)) return false;
    // get_entries returns a canonical path. Recheck it on every open, including restored conversations.
    for (const { folderPath } of assistant.roots) {
      const root = await realpath(folderPath).catch(() => undefined);
      if (!root || !insideProject(root, directory)) continue;
      const child = path.relative(root, directory).split(path.sep)[0];
      if (!child || (assistant.storageScope === 'managed-project' && /^(builds|entries|workspaces)$/i.test(child))) continue;
      if (await realpath(directory).catch(() => undefined) !== directory) return false;
      const declaration = await readProjectDeclarationFromDirectory(directory).catch(() => undefined);
      return declaration?.projectId.toLowerCase() === id.toLowerCase() && declaration.entries.some(entry => entry.entryId === entryId);
    }
    return false;
  }

  async resolve(card: ResourceCard, inspectedDirectory?: string): Promise<Project | undefined> {
    if (card.kind === 'browser') { return; }
    const id = card.target.projectId ?? this.owner.id;
    const entryId = card.target.entryId ?? this.owner.entryId;
    if (card.target.source === 'server') {
      const summary = await this.server(id, '');
      const registration = summary.entries.find((entry: any) => entry.entryId === entryId);
      if (!registration) throw new Error(t('The resource project is unavailable.'));
      return { ...this.owner, id, entryId, entries: summary.entries, defaultEntry: summary.defaultEntry,
        uri: `workflow-server:${id}/${entryId}`, folderPath: '', entryRoot: '', aggregateName: summary.name,
        name: registration.name, projectType: registration.type,
        projectCard: registration.projectCard, aggregateProjectCard: summary.projectCard,
        fields: [], entrypoints: [] };
    }
    const workspace = card.kind === 'kanban' || card.kind === 'project' ? this.owner.assistant?.workdir : undefined;
    if (id === this.owner.id) {
      if (!workspace && entryId === this.owner.entryId) { return this.owner; }
      // The dedicated assistant owns the conversation; its workspace owns project previews.
      const root = await realpath(workspace ?? this.owner.folderPath), inspected = await this.runtime.inspect([root], entryId);
      const project = inspected.projects.find(project => path.resolve(project.folderPath) === root && project.entryId === entryId);
      if (!project) { throw new Error(t('The resource project is unavailable.')); }
      return { ...project, uri: pathToFileURL(root).href };
    }
    const inspectTarget = async (root: string) => {
      // A resource can belong to another entry than this runtime's conversation.
      const inspected = await this.runtime.inspect([root], entryId);
      const project = inspected.projects.find(project => project.id.toLowerCase() === id.toLowerCase() && project.entryId === entryId
        && path.resolve(project.folderPath) === root);
      if (!project) { throw new Error(t('The resource project is unavailable.')); }
      return { ...project, uri: pathToFileURL(root).href };
    };
    if (workspace && inspectedDirectory && await this.assistantChild(inspectedDirectory, id, entryId)) {
      return inspectTarget(inspectedDirectory);
    }
    for (const directory of new Set([...this.resourceProjects(), ...(workspace ? [workspace] : [])])) {
      let root: string, pkg;
      try { root = await realpath(directory); pkg = JSON.parse(await readFile(path.join(root, 'steamharness.json'), 'utf8')); }
      catch { continue; }
      if (String(pkg.id).toLowerCase() === id.toLowerCase()) return inspectTarget(root);
    }
    throw new Error(t('The resource project is unavailable. Import or open the target project first.'));
  }

  async open(card: ResourceCard, inspectedDirectory?: string): Promise<{ id: string; data: ResourcePreviewData; url: string }> {
    const generation = this.generation;
    const project = await this.resolve(card, inspectedDirectory);
    const id = randomUUID(), data: ResourcePreviewData = { card, project }, entry: PreviewEntry = { data, controller: new AbortController() };
    const target = card.target;
    if (card.kind === 'file') {
      if (target.source === 'server') { throw new Error(t('Server source files cannot be previewed by this card.')); }
      const root = await realpath(project!.assistant?.workdir ?? project!.folderPath);
      const filename = await realpath(path.resolve(root, target.filePath));
      if (!insideProject(root, filename)) { throw new Error(t('File is outside this project.')); }
      if (!(await stat(filename)).isFile()) { throw new Error(t('The preview target is not a file.')); }
      const mimeType = imageMimeTypes[path.extname(filename).toLowerCase()];
      if (mimeType) {
        entry.images = new Map([['image', { root, filename, mimeType }]]);
        data.content = `${this.basePath}/resource-assets/${id}/image`; data.format = 'image';
      } else {
        const text = await readFile(filename, 'utf8');
        data.content = text; data.format = /\.mdx?$/i.test(filename) ? 'markdown' : 'text';
        if (data.format === 'markdown' && text.includes('![')) {
          const images = new Map<string, string>();
          // Keep large inline data out of the Markdown lexer. Only file references need asset URLs.
          const source = text.replace(/data:image\/[\w.+-]+;base64,[a-z\d+/=]+/gi, 'data:');
          marked.walkTokens(marked.lexer(source, { breaks: true }), token => {
            if (token.type !== 'image') return;
            const href = decodeHTMLStrict(token.href);
            if (images.has(href)) return;
            let relative: string;
            try { relative = decodeURIComponent(href.split(/[?#]/, 1)[0]); } catch { return; }
            if (!relative || /^[\\/]|[:\\\0]/.test(relative)) return;
            const file = path.resolve(path.dirname(filename), relative);
            const type = imageMimeTypes[path.extname(file).toLowerCase()];
            if (!type || !insideProject(root, file)) return;
            const key = `image-${images.size}`;
            (entry.images ??= new Map()).set(key, { root, filename: file, mimeType: type });
            images.set(href, `${this.basePath}/resource-assets/${id}/${key}`);
          });
          if (images.size) data.markdownImages = Array.from(images, ([href, url]) => ({ href, url }));
        }
      }
    } else if (card.kind === 'browser') {
      data.format = 'browser'; data.content = target.url;
    } else if (card.kind === 'kanban' || project?.projectType === 'kanban' && card.preview !== false) {
      if (project?.projectType !== 'kanban') { throw new Error(t('This project does not provide a Kanban preview.')); }
      let configurations: ProjectConfigurationState;
      if (target.source === 'server') {
        const workspace = await this.server(project.id, `/kanban?entryId=${encodeURIComponent(project.entryId)}`);
        configurations = await this.server(project.id, `/configurations?entryId=${encodeURIComponent(project.entryId)}`);
        this.watchConfiguration(`server:${project.id}:${project.entryId}`, configurations.revision, () => this.server(project.id, `/configurations?entryId=${encodeURIComponent(project.entryId)}`));
        const connection = this.connection()!, url = new URL(workspace.preview.url, `${connection.serverUrl}/`);
        const expected = `/api/projects/${encodeURIComponent(project.id)}/kanban/previews/`;
        if (url.origin !== new URL(connection.serverUrl).origin || !url.pathname.startsWith(expected) || url.search || url.hash) { throw new Error(t('Invalid resource preview URL.')); }
        // The capability URL contains nonce, target and the entry's relative path.
        const segments = url.pathname.slice(expected.length).split('/');
        const assetPrefix = `${expected}${segments.slice(0, 3).join('/')}/`;
        entry.remote = { url, prefix: assetPrefix, connection };
        data.kanban = { url: `${this.basePath}/resource-assets/${id}/${url.pathname.slice(assetPrefix.length)}`, nonce: workspace.preview.nonce, configuration: { id: '', name: '', params: {} } };
      } else {
        const store = await createLocalProjectConfigurationStore(project.folderPath, { entryId: project.entryId });
        configurations = await store.read();
        this.watchConfiguration(`local:${project.folderPath}:${project.entryId}`, configurations.revision, () => store.read());
      }
      const configurationId=target.configurationId??configurations.activeConfigurationId;
      const previewState=card.kanban?.mode==='preview'?applyConfigurationAction(configurations,{action:'save',revision:configurations.revision,id:configurationId,values:card.kanban.values},randomUUID):configurations;
      const snapshot = configurationSnapshot(previewState, configurationId, false);
      const configuration = { id: snapshot.id, name: snapshot.name, params: snapshot.values };
      if (!entry.remote) {
        if (!project.kanban) { throw new Error(t('This project does not provide a Kanban preview.')); }
        entry.local = new KanbanPreview(project.folderPath, project.kanban, () => configuration);
        data.kanban = { url: this.basePath + entry.local.url, nonce: entry.local.nonce, configuration };
      } else { data.kanban!.configuration = configuration; }
      data.format = 'kanban';
      entry.clients = new Map(); entry.diagnostics = new KanbanDiagnostics();
      entry.methods = new KanbanMethodHub(() => configuration, message => {
        for (const client of entry.clients!.values()) {
          if (client.instanceId === message.instanceId) client.messages.push(message);
        }
      });
    } else { data.format = 'project'; data.content = project; }
    if (generation !== this.generation) { throw new Error(t('Resource access changed. Open the card again.')); }
    if (this.entries.size >= 64) { this.remove(this.entries.keys().next().value!); }
    this.entries.set(id, entry);
    return { id, data, url: `${this.basePath}/resource/${id}?projectLocale=${locale()}` };
  }

  private methodEntry(id: string, message: Record<string, any>): PreviewEntry {
    this.get(id);
    const entry = this.entries.get(id)!;
    if (!entry.methods || message.nonce !== entry.data.kanban?.nonce) throw new Error('Kanban preview changed.');
    return entry;
  }

  // Card pages poll instead of reserving an SSE connection for every nested iframe.
  methodState(id: string, message: Record<string, any>): Record<string, any>[] {
    const entry = this.methodEntry(id, message), clients = entry.clients!;
    for (const [key, client] of clients) {
      if (Date.now() - client.seen > 15_000) { clients.delete(key); client.disconnect(); }
    }
    let client = clients.get(message.clientId);
    if (!client) {
      if (clients.size >= 8) throw new Error('Too many Kanban preview clients.');
      client = { instanceId: message.instanceId, seen: Date.now(), disconnect: entry.methods!.connect(message.clientId), messages: [] };
      clients.set(message.clientId, client);
    }
    entry.methods!.publish(message);
    client.instanceId = message.instanceId; client.seen = Date.now();
    return client.messages.splice(0);
  }
  methodReply(id: string, message: Record<string, any>): void { this.methodEntry(id, message).methods!.reply(message); }
  methodClose(id: string, message: Record<string, any>): void {
    const clients = this.methodEntry(id, message).clients!, client = clients.get(message.clientId);
    clients.delete(message.clientId); client?.disconnect();
  }

  async diagnostics(input: { projectDir: string; projectId: string; entryId: string; call?: unknown }) {
    const generation = this.generation;
    const matches = [...this.entries].filter(([, entry]) => {
      const project = entry.data.project;
      return entry.methods && project?.id === input.projectId && project.entryId === input.entryId
        && path.resolve(project.folderPath) === input.projectDir;
    });
    let result: unknown;
    if (input.call !== undefined) {
      const call = parseKanbanMethodInvocation(input.call);
      const owners = matches.filter(([, entry]) => entry.methods!.list().some(instance => instance.instanceId === call.instanceId));
      if (owners.length !== 1) throw new Error('Kanban method instance changed. List instances again.');
      result = await owners[0]![1].methods!.invoke(call, { readOnly: true });
      if (generation !== this.generation || this.entries.get(owners[0]![0]) !== owners[0]![1]) throw new Error('Kanban preview changed. Read diagnostics again.');
    }
    const previews = matches.map(([previewId, entry]) => ({ source: 'resource-card' as const, previewId, generation,
      configuration: { id: entry.data.kanban!.configuration.id, name: entry.data.kanban!.configuration.name },
      instances: entry.methods!.list(), requests: entry.diagnostics!.snapshot() }));
    return { available: previews.length > 0, ...(previews.length ? {} : { reason: 'preview-not-open' }),
      projectId: input.projectId, entryId: input.entryId, previews,
      instances: previews.flatMap(preview => preview.instances), requests: previews.flatMap(preview => preview.requests).sort((a, b) => a.startedAt - b.startedAt).slice(-50),
      ...(input.call === undefined ? {} : { result }) };
  }

  get(id: string): ResourcePreviewData {
    const entry = this.entries.get(id);
    if (!entry) { throw new Error(t('Resource access changed. Open the card again.')); }
    return entry.data;
  }

  async asset(url: URL): Promise<{ content: Buffer | string; headers: Record<string, string> } | undefined> {
    const generation = this.generation;
    if (url.pathname.startsWith('/kanban/')) {
      for (const entry of this.entries.values()) {
        if (entry.local && url.pathname.startsWith(`/kanban/${entry.local.nonce}/`)) {
          const asset = await entry.local.asset(url);
          return generation === this.generation ? asset : undefined;
        }
      }
      return;
    }
    const match = /^\/resource-assets\/([^/]+)\/(.+)$/.exec(url.pathname);
    const entry = match ? this.entries.get(match[1]) : undefined;
    if (entry?.images) {
      const file = entry.images.get(match![2]);
      if (!file) return;
      try {
        // Resolve again so replacing a file or parent directory with a symlink cannot escape its project.
        const filename = await realpath(file.filename);
        if (!insideProject(file.root, filename) || imageMimeTypes[path.extname(filename).toLowerCase()] !== file.mimeType
          || !(await stat(filename)).isFile()) { return; }
        const content = await readFile(filename);
        if (generation !== this.generation || this.entries.get(match![1]) !== entry) { return; }
        return { content, headers: { 'Content-Type': file.mimeType, 'Content-Length': String(content.length),
          'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' } };
      } catch { return; }
    }
    const remote = entry?.remote;
    const connection = this.connection();
    if (!remote || remote.connection.serverUrl !== connection?.serverUrl || remote.connection.accessToken !== connection?.accessToken) { return; }
    const asset = decodeURIComponent(match![2]);
    if (asset.includes('\\') || asset.split('/').some(part => part === '..' || !part) || !/\.[a-z\d]+$/i.test(asset)) { return; }
    const address = new URL(`${remote.prefix}${match![2]}`, remote.url.origin);
    const response = await fetch(address, { headers: { Authorization: `Bearer ${remote.connection.accessToken}` }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
    if (!response.ok) { return; }
    const content = Buffer.from(await response.arrayBuffer());
    if (generation !== this.generation) { return; }
    return { content, headers: { 'Content-Type': response.headers.get('content-type') ?? 'application/octet-stream',
      'Content-Security-Policy': `${response.headers.get('content-security-policy') ?? "default-src 'none'"}; frame-ancestors 'self' vscode-webview: vscode-file: http://127.0.0.1:* http://localhost:*`,
      'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' } };
  }

  async bridge(id: string, value: unknown): Promise<unknown> {
    const generation = this.generation;
    const data = this.get(id), project = data.project, call = parseKanbanBridgeCall(value);
    if (data.format !== 'kanban' || !project) { throw new Error(t('This project does not provide a Kanban preview.')); }
    if (call.operation === 'entries.list') {
      if (data.card.target.source === 'server' || project.id !== this.owner.id) throw new Error('A local project is required.');
      return (await this.runtime.inspect([project.folderPath])).projects.map(entry => ({ entryId: entry.entryId, name: entry.name, type: entry.projectType, status: 'ready' }));
    }
    if (call.operation === 'entries.workflow' && call.input.action === 'call') {
      if (data.card.target.source === 'server' || project.id !== this.owner.id) throw new Error('A local project is required.');
      return readLocalEntryResource(this.runtime, project, String(call.input.entryId), { entrypointId: call.input.entrypointId }, this.entries.get(id)?.controller?.signal ?? this.lifetime.signal, call.input.params as Record<string, unknown>);
    }
    if (call.operation === 'entries.workflow') {
      if (data.card.target.source === 'server' || project.id !== this.owner.id || !['list','snapshot','page','timeline','file'].includes(String(call.input.action))) throw new Error(t('This resource preview is read-only.'));
      if (!this.runtime.kanbanBridge) throw new Error('Local Workflow history is unavailable.');
      const generation = this.generation, entry = this.entries.get(id);
      const result = await this.runtime.kanbanBridge(project, call, entry?.controller?.signal ?? this.lifetime.signal);
      if (generation !== this.generation || this.entries.get(id) !== entry) throw new Error(t('Resource access changed. Open the card again.'));
      return result;
    }
    // Card previews are temporary and cannot mutate the target's stored data.
    if (!['runtime.getLocale', 'files.readFile'].includes(call.operation)) {
      throw new Error(t('This resource preview is read-only.'));
    }
    if (call.operation === 'runtime.getLocale') { return locale(); }
    const entry = this.entries.get(id)!, attempts: KanbanReadAttempt[] = [];
    const diagnostic = entry.diagnostics!.start(call, data.kanban!.configuration.id, Date.now(), attempts);
    try {
      let result: unknown;
      if (call.operation === 'files.readFile' && project.folderPath) {
        attempts.push({ source: 'configuration-cache' });
        const fileId = String(call.input.fileId);
        result = await readCachedConfigurationFile(project.folderPath, fileId, { entryId: project.entryId });
        if (result === undefined) {
          const state = await (await createLocalProjectConfigurationStore(project.folderPath, { entryId: project.entryId })).read();
          result = await readConfigurationFile(project.id, state, fileId, this.connection(), {
            entryId: project.entryId, target: state.template?.projectVersion,
            onRequest: () => attempts.push({ source: 'configuration-attachment' }), onResponse: status => { attempts.at(-1)!.status = status; },
          });
        }
      }
      if (result === undefined) {
        attempts.push({ source: 'configuration-attachment' });
        if (data.card.target.source === 'server') {
          result = await this.server(project.id, '/kanban/bridge', { method: 'POST', body: JSON.stringify({ call, entryId: project.entryId }) }, call.operation === 'files.readFile' ? 120_000 : 30_000);
        } else {
          if (!this.runtime.kanbanBridge) { throw new Error(t('The resource project is unavailable.')); }
          result = await this.runtime.kanbanBridge(project, call);
        }
      }
      if (generation !== this.generation || this.entries.get(id) !== entry) { throw new Error(t('Resource access changed. Open the card again.')); }
      entry.diagnostics!.finish(diagnostic);
      return result;
    } catch (error) { entry.diagnostics!.finish(diagnostic, error); throw error; }
  }
}
