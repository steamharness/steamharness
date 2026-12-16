import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { hostname, userInfo } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  botAvatarUrl,
  botPollWaitMs,
  botPrefix,
  leaseMs,
  publicFields,
  type BotWork,
  type InterruptedTurn,
} from './bot-protocol.mts';
import { advanceBot } from './im-bot-run.ts';
import { backgroundModels } from './background-models.ts';
import { inboxKey } from './im-inbox.ts';
import { imRecord, type StudioImSession } from './im-web-app.ts';
import type { BackgroundBotCredentialAccess, InternalLayerHost } from './vscode-types.ts';
import { folderBotId, type FolderBot } from './folder-bot-store.ts';
import { folderBotLevels, isFolderBotPolicy, type FolderBotPolicy, type FolderBots } from './folder-bots.ts';

type Projects = NonNullable<InternalLayerHost['projects']>;
type Runtime = Awaited<ReturnType<Projects['start']>>;
type Project = Parameters<Projects['start']>[0];
type Saved = { directory: string; key: string; bot: string; entry: string; projectId: string; remote?: true; credentials?: true; folder?: { id: string; approved: FolderBotPolicy; suspended?: true } };
type LifecycleAction = 'suspend' | 'resume' | 'remove';
const lifecycleState = { suspend: 'suspended', resume: 'active', remove: 'removed' } as const;
type Lease = { epoch: string; expires: number };
type CredentialLease = { controller: AbortController; turnSignal?: BackgroundBotCredentialAccess['turnSignal'] };
const uuid = (s: unknown) => typeof s === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(s);
const delay = (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal, ref: false }).catch(() => {});
export const botPollInterval = (busy: boolean, elapsed = 0) => busy ? 700 : Math.max(0, 15_000 - elapsed);
async function libraryDirectory(uri: unknown): Promise<string | undefined> {
  if (typeof uri !== 'string' || !uri.startsWith('file:')) return;
  try {
    return await realpath(fileURLToPath(uri));
  } catch {
    return undefined;
  }
}
class RemoteError extends Error {
  readonly status: number;
  constructor(status: number, message = 'IM service unavailable') {
    super(message);
    this.status = status;
  }
}
async function post(session: StudioImSession, key: string, method: string, input: object, signal: AbortSignal) {
  const response = await fetch(`${session.binding.apiBaseUrl}/im/bots/${method}`, {
    method: 'POST',
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.any([signal, AbortSignal.timeout(method === 'poll' ? botPollWaitMs + 5_000 : 10_000)]),
    headers: {
      Authorization: `Bearer ${session.token}`,
      'Content-Type': 'application/json',
      'X-Studio-Bot-Device': key,
    },
    body: JSON.stringify(input),
  }).catch(() => {
    throw new RemoteError(0);
  });
  if (!response.ok) throw new RemoteError(response.status);
  const body = imRecord(await response.json());
  if (body.errCode !== 0) throw new RemoteError(503);
  return body;
}

async function inspect(projects: Projects, directory: string, signal: AbortSignal): Promise<Project> {
  if ((await realpath(directory)) !== directory) throw new Error('Project directory changed');
  const { projects: rows } = await projects.inspect([directory], { signal });
  const row = rows.find(
    (p) =>
      p.projectType === 'bot' &&
      p.defaultEntry === p.entryId &&
      p.entries.some((e) => e.entryId === p.entryId && e.type === 'bot'),
  );
  if (!row || (await realpath(row.folderPath)) !== directory) throw new Error('Bot entry unavailable');
  return { ...row, uri: pathToFileURL(directory).href };
}

async function probe(web: Runtime, entry: string) {
  // An aggregate can be up even when its default entry failed to load. A read-only lookup creates no history.
  const state = imRecord(await web.hostTurn?.(entry, { action: 'turn', conversationId: randomUUID(), requestId: randomUUID() }));
  if (state.status !== 'missing') throw new Error('Bot entry unavailable');
  return state.credentialMode === 'capture-and-use' && state.backgroundCredentialProtocolVersion === 1;
}

// The service assigns the sender and room from its authenticated message, not from the message body.
const privateCredentialTurn = (work: BotWork, owner: string) => !work.fresh && work.group === '' && work.sender === owner;

async function requestLease(
  row: Saved,
  session: StudioImSession,
  project: Project,
  epoch: string,
  signal: AbortSignal,
  readAvatar: () => Promise<string | undefined>,
  renew = false,
): Promise<Lease> {
  const avatar = botAvatarUrl(await readAvatar().catch(() => undefined));
  const expires = Date.now() + leaseMs;
  await post(
    session,
    row.key,
    'lease',
    {
      epoch,
      renew,
      reconcile: true,
      fields: publicFields(project.fields),
      images: project.conversation?.attachments?.images === true,
      ...(avatar && { avatar }),
    },
    signal,
  );
  return { epoch, expires };
}

class BackgroundModelUnavailable extends Error {}

/** Recheck both grants immediately before each operation that can run a model. */
export async function connectBotTurnAi(
  action: unknown,
  project: Project,
  web: Pick<Runtime, 'connectPlatform' | 'ready'>,
  account: InternalLayerHost['account'],
  signal: AbortSignal,
) {
  if (!['submit', 'recover', 'resolve'].includes(String(action)) || backgroundModels(project, [])?.size === 0) return;
  if (web.ready?.projectAuthorizationProtocolVersion !== 1) throw new BackgroundModelUnavailable('upgrade');
  if (!account || !await account.authorizeBackgroundModels?.(project, signal, false).catch(() => false)) throw new BackgroundModelUnavailable('permission');
  signal.throwIfAborted();
  const required = backgroundModels(project, account.getUserAgentModels?.() ?? []);
  if (!required) throw new BackgroundModelUnavailable('model');
  if (required.has('system')) {
    if (!account.getAiConnection?.() || !web.connectPlatform) throw new BackgroundModelUnavailable('model');
    await web.connectPlatform('ai', project.entryId, false).catch(() => { throw new BackgroundModelUnavailable('permission'); });
  }
}

/** A lease fences other windows and older processes. No job payload can choose a directory, entry, or device key. */
async function serve(
  row: Saved,
  session: StudioImSession,
  project: Project,
  web: Runtime,
  signal: AbortSignal,
  account: InternalLayerHost['account'],
  readAvatar: () => Promise<string | undefined>,
  lease?: Lease,
  authorize?: (action?: unknown) => Promise<void>,
  language = 'en',
  credentials?: CredentialLease,
) {
  const epoch = lease?.epoch ?? randomUUID(),
    fields = publicFields(project.fields);
  const postTo = (method: string, body: object, abort = signal) =>
    post(session, row.key, method, { ...body, epoch }, abort);
  const jobs = new Map<
    string,
    { work: BotWork; busy?: Promise<void>; delivered: Set<string>; abort: AbortController; errors: number }
  >();
  const live = new AbortController(),
    life = AbortSignal.any([signal, live.signal]);
  if (credentials) {
    if (life.aborted) credentials.controller.abort();
    else life.addEventListener('abort', () => credentials.controller.abort(), { once: true });
  }
  const stopJob = (j: { work: BotWork; abort: AbortController }) => {
    j.abort.abort();
    return web
      .hostTurn?.(row.entry, { action: 'stop', requestId: j.work.id, conversationId: j.work.conversation })
      .catch(() => {});
  };
  const dropped = web.onExit(() => live.abort());
  const stopping = new Set<string>();
  const retire = async (target: InterruptedTurn, inflight?: Promise<void>) => {
    await inflight;
    life.throwIfAborted();
    if (!web.hostTurn) throw new Error('Host offline');
    const address = { conversationId: target.conversation, requestId: target.id };
    const read = async () => imRecord(await web.hostTurn!(row.entry, { ...address, action: 'turn' }));
    const settled = (t: Record<string, unknown>) =>
      !t.pending && !t.stopping &&
      ['missing', 'success', 'failed', 'aborted', 'cancelled', 'timed_out'].includes(String(t.status));
    if (!settled(await read())) {
      life.throwIfAborted();
      await web.hostTurn(row.entry, { ...address, action: 'stop' });
      if (!settled(await read())) {
        // Older project CLIs can acknowledge stop while retaining an orphaned approval. Never resume it.
        await postTo(
          'event',
          { kind: 'stop-blocked', job: target.id, conversation: target.conversation },
          life,
        );
        await delay(5000, life);
        return;
      }
    }
    await postTo('event', { kind: 'stopped', job: target.id, conversation: target.conversation }, life);
  };
  let heartbeat: Promise<void> | undefined;
  let leaseExpiry: ReturnType<typeof setTimeout> | undefined;
  const fenceCredentials = (lease: Lease) => {
    if (!credentials) return;
    clearTimeout(leaseExpiry);
    leaseExpiry = setTimeout(() => live.abort(), Math.max(0, lease.expires - Date.now()));
    leaseExpiry.unref();
  };
  try {
    await authorize?.();
    let active = (lease ??= await requestLease(row, session, project, epoch, life, readAvatar));
    fenceCredentials(active);
    if (credentials) credentials.turnSignal = (conversationId, requestId) => {
      const job = jobs.get(requestId);
      if (life.aborted || Date.now() >= active.expires || !job || job.abort.signal.aborted || job.work.conversation !== conversationId
        || !privateCredentialTurn(job.work, session.userId)) return;
      return job.abort.signal;
    };
    heartbeat = (async () => {
      while (!life.aborted) {
        await delay(15_000, life);
        if (life.aborted) break;
        try {
          try { await authorize?.('renew'); } catch { live.abort(); break; }
          active = await requestLease(row, session, project, epoch, life, readAvatar, true);
          fenceCredentials(active);
        } catch (e) {
          if (
            (e instanceof RemoteError && [401, 403, 404, 409].includes(e.status)) ||
            Date.now() >= active.expires - 10_000
          )
            live.abort();
        }
      }
    })();
    while (!life.aborted && Date.now() < active.expires) {
      await authorize?.();
      const pollStarted = performance.now();
      let work: BotWork[], interrupted: InterruptedTurn[];
      try {
        const result = await postTo('poll', {}, life);
        if (!Array.isArray(result.work)) throw new RemoteError(500);
        work = result.work.slice(0, 32).filter((item: unknown) => {
          const w = imRecord(item), input = imRecord(w.input);
          return uuid(w.id) && uuid(w.conversation) && typeof input.text === 'string' && Array.isArray(input.images);
        });
        interrupted = Array.isArray(result.interrupted) ? result.interrupted.slice(0, 32) : [];
      } catch (e) {
        if (e instanceof RemoteError && [401, 403, 404, 409].includes(e.status)) throw e;
        await delay(2000, life);
        continue;
      }
      if (life.aborted || Date.now() >= active.expires) break;
      for (const target of interrupted) {
        if (!uuid(target?.id) || !uuid(target.conversation) || stopping.has(target.id)) continue;
        const old = jobs.get(target.id);
        old?.abort.abort();
        jobs.delete(target.id);
        stopping.add(target.id);
        // Never resolve a stale prompt. A failed cancellation or lost ACK is retried on the next poll.
        void retire(target, old?.busy)
          .catch(() => delay(5000, life))
          .finally(() => stopping.delete(target.id));
      }
      const present = new Set(work.map((w) => w.id));
      for (const [id, j] of jobs)
        if (!present.has(id)) {
          void stopJob(j);
          jobs.delete(id);
        }
      for (const w of work) {
        // The service reads work and interruptions separately. A stale work row must not undo an interruption.
        if (stopping.has(w.id)) continue;
        const j = jobs.get(w.id) ?? {
          work: w,
          delivered: new Set<string>(),
          abort: new AbortController(),
          errors: 0,
          busy: undefined,
        };
        if (j.work.conversation !== w.conversation || j.work.sender !== w.sender || j.work.group !== w.group || j.work.fresh !== w.fresh) {
          void stopJob(j);
          continue;
        }
        jobs.set(w.id, j);
        if (j.busy) continue;
        const current = AbortSignal.any([life, j.abort.signal]);
        const check = async (action?: unknown) => {
          current.throwIfAborted();
          try { await authorize?.(action); } catch (error) { live.abort(); throw error; }
          current.throwIfAborted();
        };
        const emit = async (event: Record<string, unknown>) => {
          await check();
          const result = await postTo('event', { job: w.id, ...event }, current);
          if (result.stale === true) j.abort.abort();
          current.throwIfAborted();
        };
        j.busy = advanceBot(
          w,
          fields,
          session,
          async (input) => {
            await check(input.action);
            if (Date.now() >= active.expires || !web.hostTurn) throw new Error('Host offline');
            await connectBotTurnAi(input.action, project, web, account, current);
            current.throwIfAborted();
            if (Date.now() >= active.expires || !web.hostTurn) throw new Error('Host offline');
            return web.hostTurn(row.entry, input);
          },
          emit,
          j.delivered,
          current,
          { language, folderBot: !!row.folder, credentials: !!credentials && privateCredentialTurn(w, session.userId) },
        )
          .then(() => {
            j.errors = 0;
          })
          .catch(async (e) => {
            const zh = language.startsWith('zh');
            if (!current.aborted && e instanceof BackgroundModelUnavailable) {
              const text = e.message === 'upgrade'
                ? zh ? '已跳过本次运行。请先在 Studio 更新项目 CLI。' : 'Run skipped. Update the project CLI in Studio first.'
                : zh ? '已跳过本次运行。请在 Studio 检查所选模型及项目的后台模型授权。' : 'Run skipped. Check the selected model and background model permissions in Studio.';
              await emit({ kind: 'done', text, outcome: 'failed' }).catch(() => {});
              return;
            }
            // A lost reply is not a failed run: poll the same job and reconcile its local persisted receipt.
            if (
              !current.aborted &&
              (!(e instanceof RemoteError) || [400, 413, 422].includes(e.status)) &&
              ++j.errors >= 3
            ) {
              await web
                .hostTurn?.(row.entry, { action: 'stop', conversationId: w.conversation, requestId: w.id })
                .catch(() => {});
              await emit({ kind: 'done', text: zh ? 'Bot 无法完成本次运行，请检查本机项目和参数。' : 'The Bot could not finish this run. Check the local project and parameters.', outcome: 'failed' }).catch(
                () => {},
              );
            }
          })
          .finally(() => {
            j.busy = undefined;
          });
      }
      // Back off when an older server returns empty immediately, but leave no gap after a full long poll.
      const backoff = botPollInterval(Boolean(work.length || interrupted.length), performance.now() - pollStarted);
      if (backoff) await delay(backoff, life);
    }
  } finally {
    live.abort();
    clearTimeout(leaseExpiry);
    dropped.dispose();
    const stops = Promise.allSettled([...jobs.values()].map(stopJob));
    await Promise.race([stops, sleep(2000, undefined, { ref: false })]);
    await heartbeat;
    if (lease) await postTo('lease', { release: true }, AbortSignal.timeout(2000)).catch(() => {});
  }
}

export class ImBotHost {
  private rows: Saved[] = [];
  private readonly workers = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private readonly pausing = new Set<string>();
  private changes: Promise<unknown> = Promise.resolve();
  private readonly store: string;
  readonly ready: Promise<void>;
  private host: InternalLayerHost & { projects: Projects };
  private session: StudioImSession;
  private signal: AbortSignal;
  private readonly onBindingsChanged?: () => void;
  private readonly issuer: string;
  private readonly folderBots?: FolderBots;
  constructor(
    host: InternalLayerHost & { projects: Projects },
    issuer: string,
    session: StudioImSession,
    signal: AbortSignal,
    onBindingsChanged?: () => void,
    folderBots?: FolderBots,
  ) {
    this.host = host;
    this.session = session;
    this.signal = signal;
    this.onBindingsChanged = onBindingsChanged;
    this.issuer = issuer;
    this.folderBots = folderBots;
    this.store = 'studio.im.bot.v1.' + inboxKey(issuer, session.binding.apiBaseUrl, session.userId);
    this.ready = Promise.resolve(host.context.secrets.get(this.store)).then((raw) => {
      signal.throwIfAborted();
      this.rows = JSON.parse(raw || '[]') as Saved[];
      for (const row of this.rows) this.start(row);
    });
    void this.ready.catch(() => {});
  }
  private language(zh: string, en: string) {
    return this.host.vscode.env.language.startsWith('zh') ? zh : en;
  }
  private change<T>(fn: () => Promise<T>) {
    const work = this.changes.catch(() => {}).then(fn);
    this.changes = work;
    return work;
  }
  private async reconcileBinding(row: Saved, signal: AbortSignal, update: () => Promise<Saved | undefined>) {
    if (signal.aborted) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    const cancel = () => resolve();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      // An explicit binding change can hold the queue while waiting for this worker to exit.
      await Promise.race([promise, this.change(async () => {
        if (signal.aborted || !this.rows.includes(row)) return;
        const next = await update();
        if (signal.aborted) return;
        await this.save(this.rows.flatMap(item => item !== row ? [item] : next ? [next] : []));
      })]);
    } finally { signal.removeEventListener('abort', cancel); }
  }
  private async save(rows: Saved[]) {
    this.signal.throwIfAborted();
    await this.host.context.secrets.store(this.store, JSON.stringify(rows));
    this.rows = rows;
    this.onBindingsChanged?.();
  }
  private async inspectRow(row: Saved, signal: AbortSignal): Promise<Project> {
    if (!row.folder) return inspect(this.host.projects, row.directory, signal);
    const folder = this.folderBots;
    if (!folderBotId(row.folder.id) || !isFolderBotPolicy(row.folder.approved) || !folder) throw new Error('Local folder Bot is unavailable');
    const instance = await folder.store.read(row.folder.id);
    if (!instance) throw new Error('Local folder Bot was removed');
    const project = await folder.inspect(instance, signal);
    return this.backgroundProject(project, instance, this.checkPermission(project, row.folder.approved));
  }
  async resolveRunLink(link: string) {
    let address: unknown;
    try { address = JSON.parse(link); } catch { return; }
    if (!Array.isArray(address) || address.length !== 2) return;
    const [bot, message] = address;
    if (typeof bot !== 'string' || !botPrefix.test(bot) || typeof message !== 'string' || !/^[a-f0-9]{24}$/.test(message)) return;
    await this.ready;
    const row = this.rows.find(item => item.bot === bot);
    if (!row) return;
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(15_000)]);
    const resolve = () => post(this.session, row.key, 'openRun', { message }, signal);
    let [target, project] = await Promise.all([resolve(), this.inspectRow(row, signal)]);
    if (project.id !== row.projectId || project.entryId !== row.entry) return;
    // Older project CLIs fall back to a different conversation if the target is not yet recorded.
    // Wait only for local preparation; model startup and execution happen after this receipt.
    const deadline = Date.now() + 8_000;
    while (target.pending === true && Date.now() < deadline && this.rows.includes(row)) {
      await sleep(500, undefined, { signal });
      target = await resolve();
    }
    if (target.pending === true) return;
    if (typeof target.conversation !== 'string' || !uuid(target.conversation) || !this.rows.includes(row)) return;
    let uri = project.uri;
    if (row.folder) {
      const folder = await this.folderBots?.store.read(row.folder.id);
      if (!folder || folder.directory !== project.folderBot?.directory) return;
      await this.folderBots!.store.assertWorkspace(folder);
      uri = this.host.vscode.Uri.file(this.folderBots!.store.workspace(folder.id)).toString();
    }
    signal.throwIfAborted();
    return { uri, conversationId: target.conversation, managed: !!row.folder };
  }
  private backgroundProject(project: Project, instance: FolderBot, approved: FolderBotPolicy): Project {
    return { ...project, folderBot: { id: instance.id, directory: instance.directory, background: true, permissionCeiling: approved,
      ...(project.folderBot?.profileRecord && { profileRecord: project.folderBot.profileRecord }) } };
  }
  private checkPermission(project: Project, approved: FolderBotPolicy) {
    const permission = this.folderBots?.permission(project);
    if (!permission || folderBotLevels.indexOf(permission) > folderBotLevels.indexOf(approved)) {
      throw new Error(this.language('请先在本机确认 Bot 扩大的运行权限。', 'Confirm the Bot’s expanded permissions in Studio first.'));
    }
    return permission;
  }
  private async retireRemoved(row: Saved, signal: AbortSignal): Promise<boolean> {
    if (!row.folder || !this.folderBots || !folderBotId(row.folder.id) || await this.folderBots.store.read(row.folder.id)) return false;
    await this.reconcileBinding(row, signal, async () => {
      await this.setFolderLifecycle(row, 'remove', signal);
      return undefined;
    });
    return true;
  }
  private async setFolderLifecycle(row: Saved, action: LifecycleAction, signal: AbortSignal) {
    const result = await post(this.session, row.key, 'lifecycle', { action }, signal).catch(error => {
      if (error instanceof RemoteError && error.status === 404) throw new RemoteError(404, this.language(
        '当前 IM 服务不支持分身状态变更，或原绑定已不存在。', 'This IM service does not support folder Bot state changes, or the binding no longer exists.',
      ));
      throw error;
    });
    if (result.bot !== row.bot || result.state !== lifecycleState[action]) throw new RemoteError(503);
  }
  private folderAvailability(row: Saved, suspended: boolean): Saved {
    const { suspended: _suspended, ...folder } = row.folder!;
    return { ...row, folder: { ...folder, ...(suspended && { suspended: true }) } };
  }
  private async reconcileRemote(row: Saved, signal: AbortSignal) {
    // A missing route or a network error is not proof that the binding was deleted.
    const result = await post(this.session, row.key, 'detail', { bot: row.bot }, signal).catch(() => undefined);
    if (!Array.isArray(result?.items)) return false;
    const binding = result.items.map(imRecord).find(item => item.bot === row.bot && item.owner === true);
    if (!result.items.length || binding?.enabled === false) {
      await this.reconcileBinding(row, signal, async () => undefined);
      return true;
    }
    const suspended = binding?.status === 'suspended';
    if (row.folder && binding?.enabled === true && suspended !== !!row.folder.suspended) {
      await this.reconcileBinding(row, signal, async () => this.folderAvailability(row, suspended));
      return true;
    }
    return false;
  }
  private async authorizeFolder(row: Saved, project: Project, signal: AbortSignal, action?: unknown) {
    const instance = await this.folderBots?.store.read(row.folder!.id);
    if (!instance || !this.folderBots) throw new Error('Local folder Bot was removed');
    const source = await this.folderBots.check(instance);
    if (source.projectId !== row.projectId || source.entryId !== row.entry || source.directory !== project.folderPath || instance.directory !== project.folderBot?.directory) throw new Error('Local folder Bot changed');
    // The approved level is also enforced in Core on each prepared input, including durable replay.
    const current = ['submit', 'recover', 'resolve', 'credential', 'renew'].includes(String(action)) ? await this.folderBots.inspect(instance, signal) : project;
    if (this.checkPermission(current, row.folder!.approved) !== project.folderBot?.permissionCeiling) throw new Error('Local Bot permissions changed');
    if (current.folderBot?.profileRecord !== project.folderBot?.profileRecord) throw new Error('The local Bot profile runtime changed. Reconnect this Bot in Studio.');
    signal.throwIfAborted();
  }
  private async startRuntime(project: Project, signal: AbortSignal, credentials?: BackgroundBotCredentialAccess): Promise<Runtime> {
    signal.throwIfAborted();
    if (!project.folderBot?.background && !credentials) return this.host.projects.start(project, 'editor', signal, { background: true });
    // Abort a pending launch, but keep its established control channel until
    // the worker has sent Stop and drained any in-flight IM turns.
    const launch = new AbortController();
    const cancel = () => launch.abort(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    try { return await this.host.projects.start(project, 'editor', launch.signal, { background: true, backgroundBotCredentials: credentials }); }
    finally { signal.removeEventListener('abort', cancel); }
  }
  private async pauseBinding(row: Saved, update: () => Promise<void>) {
    this.pausing.add(row.bot);
    try {
      const worker = this.workers.get(row.bot);
      worker?.abort.abort();
      await worker?.done;
      this.signal.throwIfAborted();
      await update();
    } finally {
      this.pausing.delete(row.bot);
      const current = this.rows.find(item => item.bot === row.bot);
      if (current) this.start(current);
    }
  }
  async removeFolderBot(folder: FolderBot, remove: () => Promise<void>) {
    await this.ready;
    return this.change(async () => {
      this.signal.throwIfAborted();
      const row = this.rows.find(item => item.folder?.id === folder.id);
      if (!row) return remove();
      await this.pauseBinding(row, async () => {
        await this.setFolderLifecycle(row, 'remove', this.signal);
        await remove();
        await this.save(this.rows.filter(item => item !== row));
      });
    });
  }
  private start(row: Saved, initial?: { project: Project; web: Runtime; lease: Lease }) {
    if (row.remote || this.workers.has(row.bot) || this.pausing.has(row.bot) || this.signal.aborted) {
      void initial?.web.close();
      return;
    }
    const abort = new AbortController(),
      life = AbortSignal.any([this.signal, abort.signal]);
    const worker = { abort, done: Promise.resolve() };
    this.workers.set(row.bot, worker);
    worker.done = (async () => {
      let nextOfflineCheck = 0;
      while (!life.aborted) {
        let web: Runtime | undefined;
        const credentials: CredentialLease | undefined = row.credentials === true ? { controller: new AbortController() } : undefined;
        try {
          if (await this.retireRemoved(row, life)) break;
          if (row.folder?.suspended) {
            if (Date.now() >= nextOfflineCheck) {
              nextOfflineCheck = Date.now() + 60_000;
              if (await this.reconcileRemote(row, life)) break;
            }
            await delay(5000, life);
            continue;
          }
          const p = initial?.project ?? (await this.inspectRow(row, life));
          if (p.entryId !== row.entry || p.id !== row.projectId) throw new Error('Project changed');
          web = initial?.web ?? (await this.startRuntime(p, life, credentials && {
            signal: AbortSignal.any([life, credentials.controller.signal]),
            turnSignal: (conversationId, requestId) => credentials.turnSignal?.(conversationId, requestId),
          }));
          life.throwIfAborted();
          if (!initial && !await probe(web, row.entry)) credentials?.controller.abort();
          const lease = initial?.lease;
          initial = undefined;
          await serve(row, this.session, p, web, life, this.host.account, () => this.readAvatar(p.uri), lease,
            row.folder ? action => this.authorizeFolder(row, p, life, action) : undefined, this.host.vscode.env.language,
            credentials?.controller.signal.aborted ? undefined : credentials);
        } catch (e) {
          if (!life.aborted && (e instanceof RemoteError && e.status === 404 || Date.now() >= nextOfflineCheck)) {
            nextOfflineCheck = Date.now() + 60_000;
            if (await this.reconcileRemote(row, life)) break;
          }
        } finally {
          credentials?.controller.abort();
          await web?.close().catch(() => {});
          await initial?.web.close().catch(() => {});
          initial = undefined;
        }
        await delay(5000, life);
      }
    })()
      .catch(() => {})
      .finally(() => {
        this.workers.delete(row.bot);
        const updated = this.rows.find(item => item.bot === row.bot);
        if (updated && (updated !== row || abort.signal.aborted)) this.start(updated);
      });
  }
  private async readAvatar(uri: string) {
    return this.host.projects?.avatar?.(uri);
  }
  async boundProjectUris(uris: unknown): Promise<string[]> {
    await this.ready;
    if (this.signal.aborted || !this.rows.length || !Array.isArray(uris)) return [];
    const folders = await Promise.all(uris.map(async (uri: unknown) => ({ uri, directory: await libraryDirectory(uri), folder: await this.folderBots?.fromUri(uri) })));
    if (this.signal.aborted) return [];
    const bound = new Set(this.rows.filter(row => !row.folder).map(row => row.directory));
    const instances = new Set(this.rows.flatMap(row => row.folder ? [row.folder.id] : []));
    return folders.flatMap(({ uri, directory, folder }) => typeof uri === 'string' && (folder ? instances.has(folder.id) : !!directory && bound.has(directory)) ? [uri] : []);
  }
  async actions(value: unknown) {
    await this.ready;
    const p = imRecord(value);
    const folder = await this.folderBots?.fromUri(p.uri);
    if (folder && !this.signal.aborted) {
      const bound = this.rows.find(row => row.folder?.id === folder.id);
      if (!bound) return p.missing ? [] : [{ id: 'bind', label: this.language('添加到 IM 通讯录', 'Add to IM contacts'), icon: 'comment-discussion' }];
      return [{ id: 'contact', label: this.language('打开 Bot 对话', 'Open Bot chat'), icon: 'comment-discussion' },
        bound.folder?.suspended
          ? { id: 'resume-folder-bot-im', label: this.language('恢复 IM', 'Resume IM'), icon: 'debug-start' }
          : { id: 'suspend-folder-bot-im', label: this.language('停用 IM 调用…', 'Suspend IM calls…'), icon: 'debug-pause' },
        this.credentialAction(bound),
        { id: 'review-folder-permission', label: this.language('确认 IM 权限…', 'Review IM permissions…'), icon: 'shield' },
        { id: 'unbind-folder-bot', label: this.language('解除 IM 绑定…', 'Unlink from IM…'), icon: 'debug-disconnect' }];
    }
    if (p.missing || p.kind !== 'folder') return [];
    const dir = await libraryDirectory(p.uri);
    if (!dir || this.signal.aborted) return [];
    const bound = this.rows.find((r) => !r.folder && r.directory === dir);
    if (bound) {
      const actions = [{ id: 'contact', label: this.language('打开 Bot 对话', 'Open bot chat') }];
      if (!bound.remote) {
        actions.push(this.credentialAction(bound));
        if (await this.remoteBinding(dir)) actions.push({ id: 'move-to-remote', label: this.language('迁移到远程项目…', 'Move to Remote Project…') });
      }
      return actions;
    }
    const primary = Array.isArray(p.entries) ? p.entries.map(imRecord).find((e) => e.primary)?.type : undefined;
    if ((primary ?? p.projectType) !== 'bot') return [];
    return [{ id: 'bind', label: this.language('添加到 IM 通讯录', 'Add to IM contacts') }];
  }
  private credentialAction(row: Saved) {
    return row.credentials === true
      ? { id: 'disable-im-credentials', label: this.language('撤销 IM 凭据授权…', 'Revoke IM credential access…'), icon: 'shield' }
      : { id: 'enable-im-credentials', label: this.language('授权 IM 凭据…', 'Allow IM credential access…'), icon: 'shield' };
  }
  private async changeCredentials(row: Saved, allow: boolean) {
    if ((row.credentials === true) === allow) return;
    const confirm = allow ? this.language('授权', 'Allow') : this.language('撤销', 'Revoke');
    const choice = await this.host.vscode.window.showWarningMessage(
      allow ? this.language('允许此 Bot 在你的 IM 私聊中使用凭据？', 'Allow this Bot to use credentials in your private IM chat?')
        : this.language('撤销此 Bot 的 IM 凭据授权？', 'Revoke IM credential access for this Bot?'),
      { modal: true, detail: allow ? this.language(
        '只有绑定者的私聊可以发起凭据请求。机密仅在本机 Studio 录入，查询遵循系统与 Bot 权限。项目文件和凭据值不会上传到 IM。',
        'Only the account that linked this Bot can request credentials, and only in a private chat. Enter secrets in local Studio. Queries follow system and Bot permissions. Project files and credential values are not uploaded to IM.',
      ) : this.language('正在运行的 IM 请求会停止，已保存的本机凭据会保留。', 'The active IM run will stop. Saved local credentials are kept.') },
      confirm,
    );
    if (choice !== confirm || this.signal.aborted) return;
    if (allow) {
      const check = AbortSignal.any([this.signal, AbortSignal.timeout(15_000)]);
      let runtime: Runtime | undefined;
      try {
        const project = await this.inspectRow(row, check);
        if (project.id !== row.projectId || project.entryId !== row.entry) throw new Error('Project changed');
        if (row.folder) await this.authorizeFolder(row, project, check);
        runtime = await this.startRuntime(project, check, { signal: check, turnSignal: () => undefined });
        if (!await probe(runtime, row.entry)) throw new Error('Credential protocol unavailable');
        check.throwIfAborted();
      } catch {
        if (this.signal.aborted) return;
        throw new Error(this.language(
          '此 Bot 无法使用 IM 凭据。请确认本机 Studio 的安全存储可用，并将项目 CLI 和 SDK 更新到支持凭据的版本。',
          'IM credential access is unavailable for this Bot. Check local Studio secure storage and update the project CLI and SDK to versions that support credentials.',
        ));
      } finally { await runtime?.close().catch(() => {}); }
    }
    await this.pauseBinding(row, () => this.save(this.rows.map(item => item === row ? { ...row, credentials: allow ? true : undefined } : item)));
  }
  private async remoteBinding(directory: string): Promise<string | undefined> {
    const state = path.join(userInfo().homedir, '.steamharness', 'remote-projects', 'hosts', createHash('sha256').update(directory).digest('hex'), 'binding.json');
    const binding = await readFile(state, 'utf8').then(value => imRecord(JSON.parse(value)), () => undefined).catch(() => undefined);
    return binding?.serverUrl === new URL(this.issuer).origin && binding.ownerId === this.session.userId && uuid(binding.id) ? String(binding.id) : undefined;
  }
  async run(uri: unknown, action: unknown) {
    await this.ready;
    return this.change(async () => {
      this.signal.throwIfAborted();
      if (typeof uri !== 'string' || !uri.startsWith('file:') || !['contact', 'bind', 'review-folder-permission', 'unbind-folder-bot', 'suspend-folder-bot-im', 'resume-folder-bot-im', 'enable-im-credentials', 'disable-im-credentials', 'move-to-remote'].includes(String(action)))
        return;
      const folder = await this.folderBots?.fromUri(uri);
      if (!folder && this.folderBots?.isManagedUri(uri)) return;
      const directory = folder ? folder.directory : await realpath(fileURLToPath(uri));
      const old = this.rows.find(r => folder ? r.folder?.id === folder.id : !r.folder && r.directory === directory);
      if (action === 'move-to-remote') {
        if (folder || !old || old.remote) return;
        const projectId = await this.remoteBinding(directory);
        if (!projectId) throw new Error(this.language('先启动并绑定这个项目的 CLI。', 'Start and bind this project from the CLI first.'));
        const project = await this.inspectRow(old, this.signal);
        const confirm = this.language('迁移', 'Move');
        if (await this.host.vscode.window.showWarningMessage(this.language('迁移到远程项目？', 'Move to the remote project?'), {
          modal: true, detail: this.language('请等待当前 IM 任务结束。迁移后从 CLI 后台运行，个人凭据可在 Studio 重新关联。',
            'Wait for active IM tasks to finish. The CLI host will run future requests. Link your credential device in Studio.'),
        }, confirm) !== confirm) return;
        this.signal.throwIfAborted();
        try {
          await post(this.session, old.key, 'bind', { name: (project.aggregateName || project.name).slice(0, 80),
            device: hostname().slice(0, 60) || 'Studio', remote: { projectId, entryId: old.entry } }, this.signal);
        } catch (error) {
          if (error instanceof RemoteError && error.status === 409) throw new Error(this.language('请等待 IM 任务完成后再迁移。', 'Wait for IM tasks to complete before moving the binding.'));
          throw error;
        }
        await this.pauseBinding(old, () => this.save(this.rows.map(row => row === old ? { ...row, remote: true, credentials: undefined } : row)));
        return { chatUser: old.bot };
      }
      if (action === 'suspend-folder-bot-im' || action === 'resume-folder-bot-im') {
        const suspend = action === 'suspend-folder-bot-im';
        if (!folder || !old?.folder || !!old.folder.suspended === suspend) return;
        if (suspend) {
          const confirm = this.language('停用 IM 调用', 'Suspend IM calls');
          if (await this.host.vscode.window.showWarningMessage(
            this.language(`停用「${folder.name}」的 IM 调用？`, `Suspend IM calls to “${folder.name}”?`),
            { modal: true, detail: this.language('正在执行的 IM 任务会中止。本地分身、IM 绑定和历史消息会保留。', 'Active IM runs will stop. The local Bot, IM binding and message history are kept.') },
            confirm,
          ) !== confirm) return;
        } else {
          await this.folderBots!.check(folder, true);
          const project = await this.inspectRow(old, this.signal);
          if (project.id !== old.projectId || project.entryId !== old.entry) throw new Error(this.language('本机 Bot 入口已变更。', 'The local Bot entry has changed.'));
        }
        await this.pauseBinding(old, async () => {
          await this.setFolderLifecycle(old, suspend ? 'suspend' : 'resume', this.signal);
          await this.save(this.rows.map(item => item === old ? this.folderAvailability(old, suspend) : item));
        });
        return;
      }
      if (action === 'enable-im-credentials' || action === 'disable-im-credentials') {
        if (old) await this.changeCredentials(old, action === 'enable-im-credentials');
        return;
      }
      if (folder && old && action === 'review-folder-permission') {
        await this.folderBots!.check(folder, true);
        const p = await this.folderBots!.inspect(folder, this.signal), approved = this.folderBots!.permission(p);
        if (!await this.folderBots!.approve(folder, approved)) return;
        this.signal.throwIfAborted();
        await this.pauseBinding(old, () => this.save(this.rows.map(item => item === old ? { ...old, folder: { ...old.folder!, approved } } : item)));
        return;
      }
      if (folder && old && action === 'unbind-folder-bot') {
        const confirm = this.language('解除绑定', 'Unlink');
        if (await this.host.vscode.window.showWarningMessage(this.language('解除这个分身的 IM 绑定？本地分身与历史会保留。', 'Unlink this folder Bot from IM? Its local entry and history are retained.'), { modal: true }, confirm) !== confirm) return;
        await this.pauseBinding(old, async () => {
          await post(this.session, old.key, 'unbind', { bot: old.bot }, this.signal);
          await this.save(this.rows.filter(item => item !== old));
        });
        return;
      }
      if (old) return { chatUser: old.bot };
      if (action !== 'bind') return;
      if (!folder) {
        const confirm = this.language('添加 Bot', 'Add Bot');
        const choice = await this.host.vscode.window.showWarningMessage(
          this.language('添加 Bot 到 IM 通讯录？', 'Add this Bot to IM contacts?'),
          {
            modal: true,
            detail: this.language(
              '允许 IM 消息在本机运行此 Bot。项目源码和发行产物不会上传。',
              'IM messages can run this Bot on this device. Project source files and build artifacts will not be uploaded.',
            ),
          },
          confirm,
        );
        if (choice !== confirm || this.signal.aborted) return;
      }
      let web: Runtime | undefined;
      try {
        let p: Project, approved: FolderBotPolicy | undefined;
        if (folder) {
          await this.folderBots!.check(folder, true);
          p = await this.folderBots!.inspect(folder, this.signal);
          approved = this.folderBots!.permission(p);
          if (!await this.folderBots!.approve(folder, approved)) return;
          await this.folderBots!.check(folder);
          p = this.backgroundProject(p, folder, approved);
        } else p = await inspect(this.host.projects, directory, this.signal);
        if (backgroundModels(p, [])?.size !== 0 && !await this.host.account?.authorizeBackgroundModels?.(p, this.signal, true)) return;
        web = await this.startRuntime(p, this.signal);
        this.signal.throwIfAborted();
        await probe(web, p.entryId);
        const key = randomBytes(32).toString('hex'),
          bot =
            'bot_' +
            createHash('sha256')
              .update(JSON.stringify([this.session.userId, key]))
              .digest('hex')
              .slice(0, 32);
        const row: Saved = { directory: p.folderPath, key, bot, entry: p.entryId, projectId: p.id,
          ...(folder && approved && { folder: { id: folder.id, approved } }) };
        if (row.folder) await this.authorizeFolder(row, p, this.signal);
        const name = (p.aggregateName || p.name).slice(0, 80);
        const bound = await post(
          this.session,
          key,
          'bind',
          { name, device: hostname().slice(0, 60) || 'Studio' },
          this.signal,
        );
        if (bound.bot !== bot || !botPrefix.test(bot)) throw new Error('identity');
        try {
          const lease = await requestLease(row, this.session, p, randomUUID(), this.signal, () => this.readAvatar(p.uri));
          if (row.folder) await this.authorizeFolder(row, p, this.signal);
          await this.save([...this.rows, row]);
          this.start(row, { project: p, web, lease });
        } catch (e) {
          await post(this.session, key, 'unbind', { bot }, AbortSignal.timeout(2000)).catch(() => {});
          throw e;
        }
        web = undefined;
        return { chatUser: bot };
      } catch {
        throw new Error(
          this.language(
            '绑定失败：请检查 IM 连接、项目默认 Bot 入口及本机项目 CLI 版本。',
            'Could not bind: check the IM connection, the default bot entry, and the local project CLI version.',
          ),
        );
      } finally {
        await web?.close().catch(() => {});
      }
    });
  }
}
