import { recordRun,ActiveRuns } from './notification-store';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { sqliteFilename } from '@steamharness/project-manifest/filesystem';
import { PROJECT_CALL_PROTOCOL, PROJECT_UUID_PATTERN } from '@steamharness/project-manifest';
import { isNonce, matches, maxFrame, overlaps, processProtocol, proof, readFrames, send, type ProcessLaunch, type ProjectProcessSources, type ProjectReplacementScope } from './workflow-process-ipc';
import { startStudioControlBridge, type StudioControlBridge } from './studio-control-bridge';
import { renameWithRetry, removeWithRetry } from './filesystem-node';

const idleMs = 2 * 60_000, startupMs = 44_000;

// A detached Electron host keeps icudtl.dat mapped. Inno writes this marker
// after staging the installation and removes it when replacement completes.
function windowsUpdatePending(): boolean {
  if (process.platform !== 'win32' || !process.versions.electron) return false;
  try { return lstatSync(path.join(path.dirname(process.execPath), 'updating_version'), { throwIfNoEntry: false })?.isFile() === true; }
  catch { return false; }
}

type Frame = Record<string, any>;
const line = (value: Frame) => JSON.stringify(value) + '\n';
const nonce = () => randomBytes(32).toString('hex');
const controlUrl = 'STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL', controlToken = 'STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN';

interface LoopbackRelay { origin: string; token: string }
interface LoopbackCustomModel { route: string; origin: string; token: string }
interface ClientRelayAuth { project?: LoopbackRelay; ai?: LoopbackRelay }
type ClientPicker = (predicate?: (socket: Socket) => boolean) => Socket | undefined;

function loopbackRelayOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return;
    return url.origin;
  } catch { return; }
}

function loopbackRelayConnection(value: unknown): LoopbackRelay | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  const origin = loopbackRelayOrigin(record.serverUrl);
  if (!origin || !isNonce(record.accessToken)) return;
  return { origin, token: record.accessToken };
}

function loopbackCustomModel(value: unknown): LoopbackCustomModel | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  if (record.source !== 'third-party' || typeof record.id !== 'string' || !record.id || typeof record.baseUrl !== 'string' || !isNonce(record.apiKey)) return;
  try {
    const url = new URL(record.baseUrl);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.search || url.hash) return;
    if (!/^\/custom\/[^/]+\/[a-f0-9]{64}\/v1$/i.test(url.pathname)) return;
    return { route: url.pathname, origin: url.origin, token: record.apiKey };
  } catch { return; }
}

function reorderedDefaultModel(previous: Frame | undefined, next: Frame | undefined): string | undefined {
  const { agent: previousAgent, ...previousSettings } = previous ?? {};
  const { agent: nextAgent, ...nextSettings } = next ?? {};
  const { models: previousModels, ...previousAgentSettings } = previousAgent ?? {};
  const { models: nextModels, ...nextAgentSettings } = nextAgent ?? {};
  if (!Array.isArray(previousModels) || !Array.isArray(nextModels) || previousModels.length !== nextModels.length) return;
  const modelId = nextModels[0]?.id;
  if (typeof modelId !== 'string' || JSON.stringify([previousSettings, previousAgentSettings]) !== JSON.stringify([nextSettings, nextAgentSettings])) return;
  const previousById = new Map(previousModels.map(model => [model?.id, JSON.stringify(model)]));
  if (nextModels.every(model => typeof model?.id === 'string' && previousById.get(model.id) === JSON.stringify(model))) return modelId;
}

async function readHttpBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > 50 * 1024 * 1024) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function forwardResponseHeaders(upstream: Response): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': upstream.headers.get('content-type') ?? 'application/json',
    'cache-control': upstream.headers.get('cache-control') ?? 'no-store',
  };
  const retryAfter = upstream.headers.get('retry-after');
  if (retryAfter) headers['retry-after'] = retryAfter;
  return headers;
}

/** Keeps one stable loopback relay address for a shared managed CLI while routing
 * every capability request to the active window's scoped projectAccess relay. */
class ProjectAccessProxy {
  private readonly lifetime = new AbortController();
  private readonly authByClient = new Map<Socket, ClientRelayAuth>();
  private readonly customByClient = new Map<Socket, Map<string, LoopbackCustomModel>>();
  private readonly inFlightByClient = new Map<Socket, Set<AbortController>>();
  private readonly systemRoutes = new Map<string, { socket: Socket; aiToken: string }>();
  private readonly customKeys = new Map<string, string>();
  private projectKey = nonce();
  private aiKey = nonce();
  private pickClient: ClientPicker = () => undefined;
  private server?: HttpServer;
  private address = '';
  private origin = '';

  async start(): Promise<this> {
    const server = this.server = createHttpServer({ requestTimeout: 30_000 }, (req, res) => {
      void this.handle(req, res).catch(error => {
        if (res.headersSent || res.destroyed) { res.destroy(); return; }
        const status = error instanceof ProxyDeniedError ? 403 : 502;
        const message = status === 403 ? 'Project access was denied.' : 'Project access is unavailable.';
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ errCode: status, errMessage: message, error: { message } }));
      });
    });
    server.on('connection', socket => socket.setNoDelay(true));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Unavailable loopback');
    this.address = `127.0.0.1:${addr.port}`;
    this.origin = `http://${this.address}`;
    return this;
  }

  bind(pickClient: ClientPicker) { this.pickClient = pickClient; }

  private abortClient(socket: Socket) {
    const active = this.inFlightByClient.get(socket);
    if (!active) return;
    this.inFlightByClient.delete(socket);
    for (const controller of active) controller.abort();
  }

  private purgeSystemRoutes(socket: Socket) {
    for (const [token, route] of this.systemRoutes) if (route.socket === socket) this.systemRoutes.delete(token);
  }

  updateAuth(socket: Socket, project?: LoopbackRelay, ai?: LoopbackRelay): Frame {
    const previous = this.authByClient.get(socket);
    this.authByClient.set(socket, { project, ai });
    if (previous?.project && previous.project.token !== project?.token) {
      this.abortClient(socket);
      if (project) this.projectKey = nonce();
    }
    if (previous?.ai && previous.ai.token !== ai?.token) {
      this.abortClient(socket);
      this.purgeSystemRoutes(socket);
      if (ai) this.aiKey = nonce();
    }
    const hasProject = !!this.pickClient(client => !!this.authByClient.get(client)?.project);
    const hasAi = !!this.pickClient(client => !!this.authByClient.get(client)?.ai);
    if (!hasProject && previous?.project) this.projectKey = nonce();
    if (!hasAi && previous?.ai) this.aiKey = nonce();
    return this.currentAuth(hasProject, hasAi);
  }

  rewriteUserSettings(socket: Socket, message: Frame): Frame {
    const previous = this.customByClient.get(socket);
    const nextCustom = new Map<string, LoopbackCustomModel>();
    const rawSettings = message.userSettings;
    const rawModels = rawSettings?.agent?.models;
    let rewrittenModels: unknown[] | undefined;
    if (Array.isArray(rawModels)) {
      rewrittenModels = rawModels.map((model: unknown) => {
        const parsed = loopbackCustomModel(model);
        if (!parsed) return model;
        nextCustom.set(parsed.route, parsed);
        const prior = previous?.get(parsed.route);
        if (prior && prior.token !== parsed.token) {
          this.abortClient(socket);
          this.customKeys.set(parsed.route, nonce());
        }
        let proxyKey = this.customKeys.get(parsed.route);
        if (!proxyKey) { proxyKey = nonce(); this.customKeys.set(parsed.route, proxyKey); }
        return { ...(model as Record<string, unknown>), baseUrl: `${this.origin}${parsed.route}`, apiKey: proxyKey };
      });
    }
    if (previous) {
      for (const route of previous.keys()) if (!nextCustom.has(route)) this.abortClient(socket);
    }
    this.customByClient.set(socket, nextCustom);
    for (const route of [...this.customKeys.keys()]) {
      if (!this.pickClient(client => this.customByClient.get(client)?.has(route) === true)) this.customKeys.delete(route);
    }
    if (!rewrittenModels) return message;
    return { ...message, userSettings: { ...rawSettings, agent: { ...rawSettings.agent, models: rewrittenModels } } };
  }

  detach(socket: Socket, hasRemainingClients: boolean): { auth?: Frame; hadAuth: boolean } {
    const previous = this.authByClient.get(socket);
    const hadAuth = this.authByClient.delete(socket);
    const hadCustom = this.customByClient.delete(socket);
    this.purgeSystemRoutes(socket);
    this.abortClient(socket);
    if (hadCustom) {
      for (const route of [...this.customKeys.keys()]) {
        if (!this.pickClient(client => this.customByClient.get(client)?.has(route) === true)) this.customKeys.delete(route);
      }
    }
    if (!hadAuth) return { hadAuth: false };
    const hasProject = !!this.pickClient(client => !!this.authByClient.get(client)?.project);
    const hasAi = !!this.pickClient(client => !!this.authByClient.get(client)?.ai);
    if (hasRemainingClients) {
      if (!hasProject && previous?.project) this.projectKey = nonce();
      if (!hasAi && previous?.ai) this.aiKey = nonce();
    }
    return { hadAuth: true, auth: this.currentAuth(hasProject, hasAi) };
  }

  private currentAuth(hasProject: boolean, hasAi: boolean): Frame {
    return {
      type: 'auth',
      connection: hasProject ? { serverUrl: this.origin, accessToken: this.projectKey } : null,
      ...(hasAi ? { systemAiConnection: { serverUrl: this.origin, accessToken: this.aiKey } } : {}),
    };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.lifetime.signal.aborted || req.headers.host !== this.address || req.headers.origin !== undefined
      || req.headers.cookie !== undefined || !req.url?.startsWith('/') || req.url.includes('\\')) throw new ProxyDeniedError();
    const url = new URL(req.url, this.origin);
    if (url.origin !== this.origin || url.hash || url.pathname + url.search !== req.url) throw new ProxyDeniedError();
    const bearer = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
    const apiKeyHeader = typeof req.headers['x-api-key'] === 'string' && isNonce(req.headers['x-api-key']) ? req.headers['x-api-key'] : undefined;
    const googApiKeyHeader = typeof req.headers['x-goog-api-key'] === 'string' && isNonce(req.headers['x-goog-api-key']) ? req.headers['x-goog-api-key'] : undefined;
    const token = bearer ?? apiKeyHeader ?? googApiKeyHeader;
    if (!token) throw new ProxyDeniedError();
    if (!bearer && !apiKeyHeader && googApiKeyHeader && !this.systemRoutes.has(token)) throw new ProxyDeniedError();

    let socket: Socket | undefined;
    let targetOrigin: string | undefined;
    let upstreamToken: string | undefined;
    let captureCatalog = false;
    let aiTokenForCatalog: string | undefined;

    if (token === this.projectKey) {
      socket = this.pickClient(client => !!this.authByClient.get(client)?.project);
      const relay = socket && this.authByClient.get(socket)?.project;
      if (relay) { targetOrigin = relay.origin; upstreamToken = relay.token; }
    } else if (token === this.aiKey) {
      socket = this.pickClient(client => !!this.authByClient.get(client)?.ai);
      const relay = socket && this.authByClient.get(socket)?.ai;
      if (relay) {
        targetOrigin = relay.origin; upstreamToken = relay.token;
        captureCatalog = req.method === 'GET' && url.pathname === '/api/ai/catalog' && !url.search;
        aiTokenForCatalog = relay.token;
      }
    } else if (this.systemRoutes.has(token)) {
      const route = this.systemRoutes.get(token)!;
      const relay = this.authByClient.get(route.socket)?.ai;
      if (!relay || relay.token !== route.aiToken) {
        this.systemRoutes.delete(token);
        throw new ProxyDeniedError();
      }
      socket = route.socket;
      targetOrigin = relay.origin;
      upstreamToken = token;
    } else {
      const match = /^(\/custom\/[^/]+\/[a-f0-9]{64}\/v1)\/(?:responses|chat\/completions|messages)$/i.exec(url.pathname);
      if (!match || this.customKeys.get(match[1]) !== token) throw new ProxyDeniedError();
      socket = this.pickClient(client => this.customByClient.get(client)?.has(match[1]) === true);
      const custom = socket && this.customByClient.get(socket)?.get(match[1]);
      if (custom) { targetOrigin = custom.origin; upstreamToken = custom.token; }
    }

    if (!socket || !targetOrigin || !upstreamToken) throw new ProxyDeniedError();

    const closed = new AbortController();
    res.on('close', () => closed.abort());
    const tracked = new AbortController();
    let bucket = this.inFlightByClient.get(socket);
    if (!bucket) { bucket = new Set(); this.inFlightByClient.set(socket, bucket); }
    bucket.add(tracked);
    const requestSignal = AbortSignal.any([this.lifetime.signal, closed.signal, tracked.signal]);

    try {
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readHttpBody(req);
      requestSignal.throwIfAborted();
      const headers: Record<string, string> = {};
      if (bearer) headers.Authorization = `Bearer ${upstreamToken}`;
      else if (apiKeyHeader) headers['x-api-key'] = upstreamToken;
      else headers['x-goog-api-key'] = upstreamToken;
      if (typeof req.headers['content-type'] === 'string') headers['Content-Type'] = req.headers['content-type'];
      if (typeof req.headers['anthropic-version'] === 'string') headers['anthropic-version'] = req.headers['anthropic-version'];
      if (captureCatalog && req.headers['x-steamharness-ai-protocol'] === 'google-generative-ai') {
        headers['X-SteamHarness-AI-Protocol'] = 'google-generative-ai';
      }
      if (captureCatalog && typeof req.headers['cache-control'] === 'string'
        && /(?:^|,)\s*no-cache(?:\s*=|\s*,|\s*$)/i.test(req.headers['cache-control'])) {
        headers['Cache-Control'] = 'no-cache';
      }
      if (typeof req.headers.accept === 'string') headers.Accept = req.headers.accept;

      const upstream = await fetch(`${targetOrigin}${url.pathname}${url.search}`, {
        method: req.method,
        body,
        headers,
        redirect: 'error',
        credentials: 'omit',
        signal: requestSignal,
      });

      // Detaching a window cancels the upstream request while the shared
      // CLI can still be connected. Always settle that downstream response.
      if (requestSignal.aborted) {
        void upstream.body?.cancel().catch(() => undefined);
        requestSignal.throwIfAborted();
      }

      const responseHeaders = forwardResponseHeaders(upstream);
      if (captureCatalog) {
        const buffer = Buffer.from(await upstream.arrayBuffer());
        requestSignal.throwIfAborted();
        if (upstream.ok && aiTokenForCatalog && this.authByClient.get(socket)?.ai?.token === aiTokenForCatalog) {
          try {
            const parsed = JSON.parse(buffer.toString('utf8')) as { errCode?: number; data?: { credentials?: Array<{ credentialToken?: unknown }> } };
            if (parsed?.errCode === 0 && Array.isArray(parsed.data?.credentials)) {
              for (const item of parsed.data.credentials) {
                if (!isNonce(item?.credentialToken)) continue;
                this.systemRoutes.set(item.credentialToken, { socket, aiToken: aiTokenForCatalog });
                while (this.systemRoutes.size > 512) {
                  const oldest = this.systemRoutes.keys().next().value;
                  if (oldest !== undefined) this.systemRoutes.delete(oldest);
                }
              }
            }
          } catch { /* Non-JSON or malformed catalog payload passes through verbatim. */ }
        }
        res.writeHead(upstream.status, responseHeaders);
        res.end(buffer);
        return;
      }

      res.writeHead(upstream.status, responseHeaders);
      if (upstream.body) {
        await pipeline(Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream), res, { signal: requestSignal });
      } else {
        res.end();
      }
    } finally {
      bucket.delete(tracked);
      if (!bucket.size && this.inFlightByClient.get(socket) === bucket) this.inFlightByClient.delete(socket);
    }
  }

  close() {
    this.lifetime.abort();
    for (const controllers of this.inFlightByClient.values()) for (const controller of controllers) controller.abort();
    this.inFlightByClient.clear();
    this.authByClient.clear();
    this.customByClient.clear();
    this.systemRoutes.clear();
    this.customKeys.clear();
    this.server?.close();
    this.server?.closeAllConnections();
  }
}

class ProxyDeniedError extends Error {}

class WindowControl {
  private readonly lifetime = new AbortController();
  private readonly targets = new Map<Socket, { url: URL; token: string }>();
  private pickClient: ClientPicker = () => undefined;
  bind(pickClient: ClientPicker) { this.pickClient = pickClient; }
  async start(unavailable = 'Studio Control is unavailable.'): Promise<StudioControlBridge> {
    return startStudioControlBridge(async (operation, input, permissionPolicy, requestSignal) => {
      const preferred = this.pickClient(socket => this.targets.has(socket));
      const target = (preferred && this.targets.get(preferred)) ?? this.targets.values().next().value;
      if (!target) throw Object.assign(new Error(unavailable), { code: 'STUDIO_CONTROL_UNAVAILABLE' });
      const timeout = operation.startsWith('studio.store.') ? 285_000 : 29_000;
      const response = await fetch(target.url, { method: 'POST', redirect: 'error', signal: AbortSignal.any([requestSignal, AbortSignal.timeout(timeout)]),
        headers: { Authorization: `Bearer ${target.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ operation, input, permissionPolicy }) });
      const result = await response.json() as { ok: boolean; value?: unknown; error?: { code: string; message: string } };
      if (!response.ok || !result.ok) throw Object.assign(new Error(result.error?.message ?? 'Studio Control is unavailable.'), { code: result.error?.code });
      return result.value;
    }, this.lifetime.signal);
  }
  attach(socket: Socket, env: NodeJS.ProcessEnv) {
    const token = env[controlToken];
    if (!isNonce(token) || !env[controlUrl]) return;
    const url = new URL(env[controlUrl]!);
    if (url.origin !== `http://127.0.0.1:${url.port}` || url.pathname !== '/studio-control' || url.search || url.hash || url.username || url.password) return;
    this.targets.set(socket, { url, token });
    socket.once('close', () => this.targets.delete(socket));
  }
  close() { this.lifetime.abort(); this.targets.clear(); }
}

/** Only the CLI's own current leases can prove it is idle. History-only or
 * unknown/older runtimes must not be interrupted by a time-to-live. */
async function idle(host: ProjectProcess, detachedSince = 0): Promise<boolean> {
  if (!host.ready || !host.child.pid || !host.launch.projectId || host.requests.size || host.projectCalls.size) return false;
  const since = Math.max(detachedSince, Date.now() - 20_000);
  const activity = await Promise.all(host.launch.activityRoots.map(async root => {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    return (await Promise.all(entries.filter(item => item.isFile() && item.name.endsWith('.json')).map(async item => {
      try {
        const filename = path.join(root, item.name);
        if (lstatSync(filename).size > maxFrame) return;
        const value = JSON.parse(await readFile(filename, 'utf8'));
        if (value.version !== 1 || value.pid !== host.child.pid || value.projectId !== host.launch.projectId
          || !(value.updatedAt >= since) || !Array.isArray(value.runs)) return;
        return value as { entryId: string; queued?: number; runs: Array<{ status: string }> };
      } catch { /* Atomic replacement or a retired entry. */ }
    }))).filter(item => item !== undefined);
  }));
  const entries = activity.flat();
  return host.ready.project.entries.every((entry: Frame) => entries.some(value => value.entryId === entry.entryId))
    && entries.every(entry => !entry.queued && entry.runs.every(run => run && !['running', 'waiting_for_input'].includes(run.status)));
}

class ProjectProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly closed: Promise<void>;
  readonly clients = new Set<Socket>();
  readonly requests = new Map<string, { socket: Socket; timer: ReturnType<typeof setTimeout>; project?: boolean }>();
  readonly credentials = new Map<string, Socket>();
  readonly projectCalls = new Map<string, Socket>();
  ready?: Frame;
  detachedAt = Date.now();
  stopping = false;
  sources: ProjectProcessSources;
  private stderr = '';
  private webAppOwner?: Socket;
  private authOwner?: Socket;
  private auth?: Frame;
  private proxyAuthActive = false;
  private lastProxyAuth?: string;
  private lastUserSettings?: { key: string; frame: Frame };
  private readonly clientUserSettings = new Map<Socket, Frame>();
  private readonly focusOrder: Socket[] = [];
  private pendingAuth?: { socket: Socket; message: Frame };
  private readonly scheduleKey?: string;

  constructor(readonly launch: ProcessLaunch, dataDirectory:string, configuration: Frame, private readonly exited: () => void, private readonly accessProxy: ProjectAccessProxy, private readonly control?: WindowControl) {
    this.sources = launch.sources;
    this.scheduleKey = configuration.workflowScheduleKey;
    const pick: ClientPicker = predicate => this.preferredClient(predicate);
    this.accessProxy.bind(pick);
    this.control?.bind(pick);
    const activeRuns = new ActiveRuns(dataDirectory, launch.projectId, launch.sources[0], launch.noticeSource);
    const child = this.child = spawn(launch.command, launch.args, { cwd: launch.directory, env: launch.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => this.stop(false), startupMs);
    let force: ReturnType<typeof setTimeout> | undefined;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const bridgeSecret = launch.env[controlToken];
    child.stderr.setEncoding('utf8').on('data', (text: string) => { if (!this.ready) this.stderr = (this.stderr + text).slice(-8000 - (bridgeSecret?.length ?? 0)); });
    child.on('error', error => { if (!this.ready) this.stderr = error.message; });
    child.stdin.on('error', () => undefined);
    this.closed = new Promise<void>(resolve => child.once('close', (code, signal) => {
      if (!this.stopping) activeRuns.interrupted();
      clearTimeout(timer); clearTimeout(force); lines.close(); this.control?.close(); this.accessProxy.close();
      this.exited();
      for (const key of this.requests.keys()) {
        const socket=this.removeRequest(key);
        if (socket && !this.clients.has(socket)) socket.end();
      }
      for (const client of this.clients) {
        if (!this.ready && this.stderr) send(client, { type: 'stderr', text: bridgeSecret ? this.stderr.replaceAll(bridgeSecret, '[redacted]') : this.stderr });
        send(client, { type: 'exit', code, signal }); client.end();
      }
      resolve();
    }));
    lines.on('line', text => {
      if (text.length > maxFrame || !text.startsWith('{')) return;
      try {
        const message = JSON.parse(text);
        if (message.type === 'ready' && !this.ready) {
          const url = new URL(message.url);
          if (!Array.isArray(message.project?.entries) || !message.project.entries.length || (launch.projectId && launch.projectId !== message.project.id)
            || url.origin !== `http://127.0.0.1:${url.port}` || url.username || url.password || url.pathname !== `/entries/${launch.entryId}/` || !/^#session=[a-f0-9]{64}$/.test(url.hash)) {
            this.stop(false); return;
          }
          clearTimeout(timer); this.ready = message;
          for (const socket of this.clients) this.publishReady(socket);
        } else if (message.type==='studio-run-state' && this.ready?.studioNotificationProtocolVersion===1) {
          activeRuns.observe(message);
          const owner=this.preferredClient();
          if (!owner || !send(owner,{type:'stdout',line:text})) {
            recordRun(dataDirectory, launch.projectId, launch.sources[0], message, launch.noticeSource);
          }
        } else if (message.type === 'web-app-configuration' && this.ready) {
          this.ready.webAppConfigurations = { ...this.ready.webAppConfigurations, [message.entryId]: message.configuration };
          for (const socket of this.clients) send(socket, { type: 'stdout', line: text });
        } else if (message.type === 'web-app-login' && this.webAppOwner) {
          send(this.webAppOwner, { type: 'stdout', line: text });
        } else if (message.type === 'bot-credential-request' && typeof message.id === 'string') {
          const socket = this.preferredClient();
          if (socket && send(socket, { type: 'stdout', line: text })) this.credentials.set(message.id, socket);
          else this.write({ type: 'bot-credential-result', id: message.id, status: 'unavailable' });
        } else if (message.type === 'bot-credential-cancel') {
          const socket = this.credentials.get(message.id);
          this.credentials.delete(message.id);
          if (socket) send(socket, { type: 'stdout', line: text });
        } else if (message.type === 'project-call' && this.ready?.projectCallProtocolVersion === PROJECT_CALL_PROTOCOL) {
          const socket = this.preferredClient();
          if (typeof message.requestId !== 'string' || this.projectCalls.has(message.requestId)) return;
          if (socket && this.projectCalls.size < 64 && send(socket,{type:'stdout',line:text})) this.projectCalls.set(message.requestId,socket);
          else this.write({type:'project-call-result',requestId:message.requestId,code:'PROJECT_HOST_UNAVAILABLE'});
        } else if (message.type === 'project-call-cancel') {
          const socket = this.projectCalls.get(message.requestId);
          this.projectCalls.delete(message.requestId);
          if (socket) send(socket,{type:'stdout',line:text});
        } else if (message.type === 'studio-bot-git' || message.type === 'trace-model-request' || message.type === 'host-turn' || message.type === 'project-dispatch-result') {
          const socket = this.removeRequest(message.requestId);
          if (socket) send(socket, { type: 'stdout', line: text });
        }
      } catch { /* Project logs are not part of the process protocol. */ }
    });
    this.write(configuration);
    // Keep the forced-stop timer owned by the real CLI, never by a UI lease.
    this.terminate = () => { child.stdin.end(line({ type: 'close' })); force = setTimeout(() => child.kill('SIGKILL'), 5_000); };
  }

  private terminate: () => void;
  private write(message: Frame) {
    if (!this.stopping && this.child.stdin.writable && this.child.stdin.writableLength < maxFrame) this.child.stdin.write(line(message));
  }
  private removeRequest(id: string) {
    const request = this.requests.get(id);
    if (request) { this.requests.delete(id); clearTimeout(request.timer); return request.socket; }
  }
  private publishReady(socket: Socket) {
    send(socket, { type: 'attached', scheduleKey: this.scheduleKey });
    send(socket, { type: 'stdout', line: JSON.stringify(this.ready) });
  }
  private promote(socket: Socket) {
    const index = this.focusOrder.indexOf(socket);
    if (index === 0) return;
    if (index > 0) this.focusOrder.splice(index, 1);
    this.focusOrder.unshift(socket);
  }
  private preferredClient(predicate?: (socket: Socket) => boolean): Socket | undefined {
    for (const socket of this.focusOrder) if (this.clients.has(socket) && (!predicate || predicate(socket))) return socket;
    for (const socket of this.clients) if (!predicate || predicate(socket)) return socket;
  }
  private publishProxyAuth(frame: Frame) {
    const key = JSON.stringify(frame);
    if (key === this.lastProxyAuth) return;
    this.lastProxyAuth = key;
    this.auth = frame;
    this.pendingAuth = undefined;
    this.write(frame);
  }
  private publishUserSettings(frame: Frame) {
    const key = JSON.stringify(frame);
    if (key === this.lastUserSettings?.key) return;
    this.lastUserSettings = { key, frame };
    this.write(frame);
  }
  attach(socket: Socket, env: NodeJS.ProcessEnv, focused = false) {
    this.clients.add(socket);
    if (focused) this.promote(socket);
    else if (!this.focusOrder.includes(socket)) this.focusOrder.push(socket);
    this.control?.attach(socket, env);
    socket.once('close', () => {
      this.clients.delete(socket);
      const index = this.focusOrder.indexOf(socket);
      if (index !== -1) this.focusOrder.splice(index, 1);
      const hadSettings = this.clientUserSettings.delete(socket);
      const detached = this.accessProxy.detach(socket, this.clients.size > 0);
      if (!this.clients.size) {
        this.detachedAt = Date.now();
        // Older CLIs close on unknown stdio messages. Keep the normal idle sweep for them.
        if (this.ready?.studioDetachProtocolVersion === 1) this.write({ type: 'studio-detached' });
      } else {
        if (detached.hadAuth && detached.auth) this.publishProxyAuth(detached.auth);
        if (hadSettings) {
          const fallback = this.preferredClient(client => this.clientUserSettings.has(client));
          if (fallback) this.publishUserSettings(this.accessProxy.rewriteUserSettings(fallback, this.clientUserSettings.get(fallback)!));
        }
      }
      if (this.webAppOwner === socket) { this.webAppOwner = undefined; this.write({ type: 'web-apps', webApps: {} }); }
      if (this.authOwner === socket) this.authOwner = undefined;
      for (const [id,owner] of this.projectCalls) if (owner === socket) {
        this.projectCalls.delete(id);
        this.write({type:'project-call-result',requestId:id,code:'PROJECT_HOST_UNAVAILABLE'});
      }
      for (const id of this.requests.keys()) this.cancelDispatch(socket,id);
      if (this.pendingAuth?.socket === socket) this.pendingAuth = undefined;
      for (const [id, owner] of this.credentials) if (owner === socket) {
        this.credentials.delete(id); this.write({ type: 'bot-credential-result', id, status: 'unavailable' });
      }
    });
    if (this.ready) this.publishReady(socket);
  }

  dispatch(socket: Socket, message: Frame) {
    const id = message.requestId;
    if (typeof id !== 'string' || this.requests.has(id) || this.requests.size >= 256) return false;
    const project = message.type === 'project-dispatch';
    this.requests.set(id, { socket, project, timer: setTimeout(() => this.removeRequest(id), project || message.type === 'studio-bot-git' ? 120_000 : 35_000) });
    this.write(message);
    return true;
  }

  cancelDispatch(socket: Socket, requestId: string) {
    const pending=this.requests.get(requestId);
    if (pending?.socket!==socket || !pending.project) return;
    this.removeRequest(requestId);
    this.write({type:'project-dispatch-cancel',requestId});
  }

  input(socket: Socket, message: Frame) {
    if (!this.clients.has(socket) || !this.ready || this.stopping) return;
    switch (message.type) {
      case 'focus':
        this.promote(socket);
        break;
      case 'auth': {
        const projectRelay = loopbackRelayConnection(message.connection);
        const aiRelay = loopbackRelayConnection(message.systemAiConnection);
        const legacy = (message.connection != null && !projectRelay) || (message.systemAiConnection != null && !aiRelay);
        if (!legacy && (projectRelay || aiRelay || this.proxyAuthActive)) {
          this.proxyAuthActive = true;
          this.publishProxyAuth(this.accessProxy.updateAuth(socket, projectRelay, aiRelay));
          break;
        }
        const same = JSON.stringify(message) === JSON.stringify(this.auth);
        if (!this.authOwner) this.authOwner = socket;
        if (this.authOwner !== socket) return;
        if (same) { this.pendingAuth = undefined; return; }
        if (!this.auth?.connection || !message.connection || JSON.stringify(this.auth.connection) === JSON.stringify(message.connection)) {
          this.auth = message; this.pendingAuth = undefined; this.write(message);
        } else {
          // A different token for the same account would stop live work in old
          // CLIs. Apply it once this CLI reports idle, not on reattachment.
          this.pendingAuth = { socket, message };
        }
        break;
      }
      case 'web-apps': this.webAppOwner = socket; this.write(message); break;
      case 'user-settings': {
        const previous = this.clientUserSettings.get(socket);
        if (JSON.stringify(previous) === JSON.stringify(message)) break;
        this.clientUserSettings.set(socket, message);
        const modelId = reorderedDefaultModel(previous?.userSettings, message.userSettings);
        const published = this.lastUserSettings?.frame;
        const settings = published?.userSettings;
        const models = settings?.agent?.models;
        if (modelId !== undefined && published && Array.isArray(models)) {
          // A window can change the default while still holding an older model catalogue.
          const preferred = models.find(model => model?.id === modelId);
          if (preferred && preferred !== models[0]) this.publishUserSettings({
            ...published,
            userSettings: { ...settings, agent: { ...settings.agent, models: [preferred, ...models.filter(model => model !== preferred)] } },
          });
          break;
        }
        this.publishUserSettings(this.accessProxy.rewriteUserSettings(socket, message));
        break;
      }
      case 'studio-runtime-refresh':
        if (this.ready?.studioRuntimeRefreshVersion === 1 && !this.requests.size && !this.credentials.size) {
          this.write({ type: 'studio-runtime-refresh' });
        }
        break;
      case 'resource-projects': {
        if (Array.isArray(message.resourceProjects)) this.sources = [...this.launch.sources, ...message.resourceProjects.filter(item => typeof item === 'string' && path.isAbsolute(item))];
        this.write(message); break;
      }
      case 'project-call-result':
        if (this.projectCalls.get(message.requestId) === socket) { this.projectCalls.delete(message.requestId); this.write(message); }
        break;
      case 'project-dispatch-cancel':
        this.cancelDispatch(socket,message.requestId);
        break;
      case 'project-dispatch':
      case 'host-turn':
      case 'studio-bot-git':
      case 'trace-model-request': this.dispatch(socket,message); break;
      case 'bot-credential-result':
        if (this.credentials.get(message.id) === socket) { this.credentials.delete(message.id); this.write(message); }
        break;
    }
  }
  async sweep(updating: boolean) {
    const detachedAt = this.detachedAt;
    const detached = !this.clients.size && (updating || Date.now() - detachedAt >= idleMs);
    const pending = this.pendingAuth;
    // During an update require a fresh activity report from every entry after
    // the last window detached. A stale idle report cannot retire a live run.
    if ((!detached && !pending) || this.stopping || !await idle(this, updating && detached ? detachedAt : 0) || this.stopping) return;
    if (detached && !this.clients.size && this.detachedAt === detachedAt && !this.requests.size && !this.projectCalls.size) {
      await this.stop(false);
      return;
    }
    if (pending && this.pendingAuth === pending && this.authOwner === pending.socket) {
      this.auth = pending.message; this.pendingAuth = undefined; this.write(pending.message);
    }
  }

  stop(retire = true): Promise<void> {
    if (!this.stopping) {
      this.stopping = true;
      if (retire) for (const socket of this.clients) send(socket, { type: 'retired' });
      this.terminate();
    }
    return this.closed;
  }
}

async function serve(directory: string) {
  const lockFile = path.join(directory, 'owner.sqlite');
  const existing = lstatSync(lockFile, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error('Invalid Studio process lock.');
  const lock = new DatabaseSync(sqliteFilename(lockFile), { timeout: 0 });
  try { lock.exec('BEGIN IMMEDIATE'); }
  catch (error) { lock.close(); if ((error as { errcode?: number }).errcode === 5) return; throw error; }
  const key = nonce(), file = path.join(directory, 'endpoint.json'), temporary = path.join(directory, `${key}.partial`);
  const hosts = new Map<string, ProjectProcess>();
  const starting = new Map<string, { launch: ProcessLaunch; host: Promise<ProjectProcess> }>();
  const holds = new Map<Socket, { directory: string; scope: ProjectReplacementScope }>();
  const sockets = new Set<Socket>();
  let shuttingDown = false, stopping = 0;
  let emptySince = Date.now();
  const held = (sources: ProjectProcessSources, { directory, scope }: { directory: string; scope: ProjectReplacementScope }) => {
    const runtimeOnly = scope === 'runtime' || (typeof scope === 'object' && sources[0] === scope.keepAssistant);
    return runtimeOnly ? overlaps(sources[0], directory) : sources.some(source => overlaps(source, directory));
  };
  const blocked = (launch: ProcessLaunch) => stopping > 0 || [...holds.values()].some(hold => held(launch.sources, hold));
  const stopMatching = async (matches: (sources: ProjectProcessSources) => boolean) => {
    await Promise.allSettled([...starting.values()].filter(item => matches(item.launch.sources)).map(item => item.host));
    await Promise.all([...hosts.values()].filter(item => matches(item.sources)).map(item => item.stop()));
  };
  const start = (launch: ProcessLaunch, configuration: Frame) => {
    const pending = starting.get(launch.key);
    if (pending) return pending.host;
    const host = (async () => {
      const control = launch.env[controlUrl] ? new WindowControl() : undefined;
      const accessProxy = new ProjectAccessProxy();
      try {
        await accessProxy.start();
        let env = launch.env;
        if (control) {
          const bridge = await control.start(launch.controlUnavailable);
          env = { ...env, [controlUrl]: bridge.url, [controlToken]: bridge.token };
        }
        const runtime = new ProjectProcess({ ...launch, env }, path.dirname(directory), configuration, () => { hosts.delete(launch.key); emptySince = Date.now(); }, accessProxy, control);
        hosts.set(launch.key, runtime);
        return runtime;
      } catch (error) { control?.close(); accessProxy.close(); throw error; }
    })().finally(() => starting.delete(launch.key));
    starting.set(launch.key, { launch, host });
    return host;
  };
  const server = createServer(socket => {
    if (shuttingDown || sockets.size >= 512) { socket.destroy(); return; }
    socket.setNoDelay(true); sockets.add(socket);
    const challenge = nonce(), timeout = setTimeout(() => socket.destroy(), 3000);
    let state: 'hello' | 'authenticate' | 'operation' | 'attached' | 'control' = 'hello';
    let activityQuery = false;
    let host: ProjectProcess | undefined;
    socket.once('close', () => {
      clearTimeout(timeout); sockets.delete(socket); holds.delete(socket);
      if (!activityQuery) emptySince = Date.now();
    });
    readFrames(socket, value => {
      if (state === 'hello' && value.type === 'hello' && isNonce(value.nonce)) {
        state = 'authenticate';
        send(socket, { type: 'hello', nonce: challenge, proof: proof(key, 'server', value.nonce), runtimeHold: true, storeHold: true });
      } else if (state === 'authenticate' && value.type === 'authenticate' && matches(value.proof, proof(key, 'client', challenge))) {
        state = 'operation';
      } else if (state === 'attached' && value.type === 'input' && value.message && typeof value.message === 'object') {
        host?.input(socket, value.message);
      } else if (state === 'operation') {
        clearTimeout(timeout); state = 'control';
        void (async () => {
          if (value.type === 'stop') {
            stopping++;
            try { await stopMatching(() => true); }
            finally { stopping--; }
            send(socket, { type: 'ok' });
          } else if ((value.type === 'hold' || value.type === 'hold-runtime' || value.type === 'hold-store') && typeof value.directory === 'string' && path.isAbsolute(value.directory)) {
            if (value.type === 'hold-store' && (typeof value.keepAssistant !== 'string' || !path.isAbsolute(value.keepAssistant))) throw new Error('Invalid steamharness assistant directory.');
            const scope: ProjectReplacementScope = value.type === 'hold-store' ? { keepAssistant: value.keepAssistant }
              : value.type === 'hold-runtime' ? 'runtime' : 'project';
            const hold = { directory: value.directory, scope } as const;
            holds.set(socket, hold);
            await stopMatching(sources => held(sources, hold));
            send(socket, { type: 'ok' });
          } else if (value.type === 'mounted-board') {
            const {message,directory}=value;
            const request=message?.request, action=request?.input?.action;
            if (message?.type!=='project-dispatch' || !PROJECT_UUID_PATTERN.test(message.requestId) || request?.kind!=='kanban'
              || (action!=='instances' && action!=='invoke') || !path.isAbsolute(directory)) throw new Error('Invalid board request.');
            const matches=[...hosts.values()].filter(candidate=>candidate.launch.interactiveBoards && candidate.clients.size
              && !candidate.stopping && !blocked(candidate.launch) && candidate.launch.sources[0]===directory
              && candidate.launch.projectId===request.projectId && candidate.ready?.projectCallProtocolVersion===PROJECT_CALL_PROTOCOL);
            const selected=matches[0], requestId=message.requestId;
            if (!selected || matches.length!==1 || !selected.dispatch(socket,message)) {
              const result=!selected ? action==='instances' ? {value:[]} : {code:'KANBAN_METHOD_INSTANCE_UNAVAILABLE'} : {code:'PROJECT_HOST_UNAVAILABLE'};
              send(socket,{type:'stdout',line:JSON.stringify({type:'project-dispatch-result',requestId,...result})});
              return;
            }
            socket.once('close',()=>selected.cancelDispatch(socket,requestId));
          } else if (value.type === 'activity-origins') {
            activityQuery = true;
            const origins = [...hosts.values()].flatMap(host => {
              const { projectId, directory } = host.launch, pid = host.child.pid;
              return host.ready && !host.stopping && projectId && pid ? [{ projectId, directory, pid }] : [];
            });
            send(socket, { type: 'ok', origins });
          } else if (value.type === 'attach') {
            const launch = value.launch as ProcessLaunch, configuration = value.configuration;
            if (!launch || !isNonce(launch.key) || !path.isAbsolute(launch.command) || !path.isAbsolute(launch.directory)
              || !Array.isArray(launch.sources) || typeof launch.sources[0] !== 'string' || !path.isAbsolute(launch.sources[0])
              || !Array.isArray(launch.activityRoots) || !Array.isArray(launch.args)
              || configuration?.type !== 'configure') throw new Error('Invalid Studio process launch.');
            host = hosts.get(launch.key);
            if (host?.stopping) { await host.closed; host = hosts.get(launch.key); }
            if (socket.destroyed || shuttingDown) return;
            if (blocked(launch)) {
              send(socket, { type: 'blocked' }); socket.end(); return;
            }
            host ??= await start(launch, configuration);
            if (socket.destroyed || shuttingDown) return;
            if (host.stopping || blocked(launch)) {
              send(socket, { type: 'blocked' }); socket.end(); return;
            }
            state = 'attached'; host.attach(socket, launch.env, value.focused === true);
          } else socket.destroy();
        })().catch(() => socket.destroy());
      } else socket.destroy();
    });
  });
  const close = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(sweep);
    try {
      await stopMatching(() => true);
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
      await removeWithRetry(file, { force: true }).catch(error => console.warn('Studio process endpoint cleanup:', error));
      lock.close();
    }
  };
  const sweep = setInterval(() => {
    const updating = !sockets.size && windowsUpdatePending();
    if (!hosts.size && !starting.size && !sockets.size && (updating || Date.now() - emptySince >= 5000)) void close();
    else for (const host of hosts.values()) void host.sweep(updating).catch(() => undefined);
  }, 5000);
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    await writeFile(temporary, JSON.stringify({ version: processProtocol, port: (server.address() as AddressInfo).port, secret: key }), { mode: 0o600, flag: 'wx' });
    await renameWithRetry(temporary, file);
    process.once('SIGTERM', () => void close());
    process.once('SIGINT', () => void close());
  } catch (error) { await close(); throw error; }
  finally {
    await removeWithRetry(temporary, { force: true }).catch(error => console.warn('Studio process endpoint staging cleanup:', error));
  }
}

void serve(process.argv[2]).catch(() => { process.exitCode = 1; });
