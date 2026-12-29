import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, realpath, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { userInfo } from 'node:os';
import { prepareLocalDirectory } from '@steamharness/project-manifest/node';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { createRemoteRuntime, hexDigest, relayPath, remoteDataRoot, type RelayRequest, type RemoteActor } from './runtime';

export interface Binding { id: string; ownerId: string; serverUrl: string; key: string }
export interface LocalAgent { port: number; key: string; shared: boolean }
export const projectStateDirectory = (directory: string) => path.join(remoteDataRoot(), 'hosts', hexDigest(directory));
export async function readState<T>(filename: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(filename, 'utf8')) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
export async function writeState(filename: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${randomBytes(8).toString('hex')}.tmp`;
  try { await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 }); await rename(temporary, filename); }
  finally { await rm(temporary, { force: true }); }
}

export async function remoteApi<T>(serverUrl: string, pathname: string, options: {
  token?: string; hostKey?: string; body?: unknown; signal?: AbortSignal;
} = {}): Promise<T> {
  const headers = new Headers();
  if (options.token) headers.set('Authorization', `Bearer ${options.token}`);
  if (options.hostKey) headers.set('X-SteamHarness-Remote-Host', options.hostKey);
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${serverUrl}/api/remote-projects${pathname}`, {
    headers, method: options.body !== undefined || options.hostKey ? 'POST' : 'GET',
    ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
    signal: options.signal ?? AbortSignal.timeout(25_000), redirect: 'error',
  });
  const result = await response.json().catch(() => undefined);
  if (!response.ok || result?.errCode !== 0) {
    const message = typeof result?.errMessage === 'string' && result.errMessage || `Remote Server returned HTTP ${response.status}.`;
    throw Object.assign(new Error(message), { status: response.status });
  }
  return result.data as T;
}

export function createAgentProcess(directory: string, workerLauncher?: string): void {
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, '__remote-project-agent', directory, ...(workerLauncher ? [workerLauncher] : [])], {
    stdio: 'ignore', detached: true, windowsHide: true, env: workerEnvironment(),
  });
  child.unref();
}

function workerEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:PATH|SYSTEMROOT|WINDIR|PATHEXT|TEMP|TMP|TMPDIR|LANG|LC_[A-Z_]+|NODE_EXTRA_CA_CERTS)$/iu.test(key)));
}

interface WorkerConnection { url: string; capability: string; systemUser: string; uid: number }
interface Worker { launch: Promise<WorkerConnection>; exited: Promise<void>; close: () => void; grant: string }
function runtimeWorker(directory: string, actor: RemoteActor, launcher?: string): Worker {
  const args = [...process.execArgv, process.argv[1]!, '__remote-project-worker'];
  const child = spawn(launcher ?? process.execPath, launcher ? [process.execPath, ...args] : args, {
    stdio: ['pipe', 'pipe', 'pipe'], env: workerEnvironment(), windowsHide: true, cwd: directory,
  }) as ChildProcessWithoutNullStreams;
  child.stderr.resume();
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
  const encode = JSON.stringify({ directory, actor });
  const launch = new Promise<WorkerConnection>((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => reject(new Error('Remote project worker did not start.')), 60_000);
    child.once('error', reject);
    child.stdin.on('error', reject);
    child.once('exit', () => reject(new Error('Remote project worker exited.')));
    lines.on('line', line => {
      if (line.startsWith('STEAMHARNESS_REMOTE_READY ')) {
        clearTimeout(timer);
        try { resolve(JSON.parse(line.slice('STEAMHARNESS_REMOTE_READY '.length)) as WorkerConnection); }
        catch (error) { reject(error); }
      }
    });
    child.stdin.write(`${encode}\n`);
    void exited.then(() => clearTimeout(timer));
  }).then(connection => {
    if (launcher && (connection.uid >= 0 ? connection.uid === userInfo().uid || connection.uid === 0 : connection.systemUser === userInfo().username)) {
      child.stdin.end();
      throw new Error('The remote worker must use a different, unprivileged system account.');
    }
    const origin = new URL(connection.url);
    if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || origin.origin !== connection.url || !/^[a-f\d]{64}$/u.test(connection.capability)) {
      child.stdin.end();
      throw new Error('Invalid remote worker response.');
    }
    return connection;
  });
  return { launch, exited, close: () => child.stdin.end(), grant: actor.modelGrant };
}

export async function runWorker(): Promise<number> {
  const lines = createInterface({ input: process.stdin });
  const iterator = lines[Symbol.asyncIterator]();
  const input = await iterator.next();
  if (input.done) return 1;
  const { directory, actor } = JSON.parse(input.value) as { directory: string; actor: RemoteActor };
  let runtime: Awaited<ReturnType<typeof createRemoteRuntime>> | undefined;
  try {
    runtime = await createRemoteRuntime(directory, actor);
    const { username, uid } = userInfo();
    process.stdout.write(`STEAMHARNESS_REMOTE_READY ${JSON.stringify({ url: runtime.url, capability: runtime.capability, systemUser: username, uid })}\n`);
    await iterator.next();
    return 0;
  } finally { await runtime?.close(); lines.close(); process.stdin.pause(); }
}

export type HostOperation = {
  id: string; actorId: string; modelGrant: string; http: RelayRequest;
} | { id: string; cancel: true } | { id: string; revoke: string };

async function forward(connection: WorkerConnection, request: RelayRequest, frame: (value: unknown) => Promise<unknown>, signal: AbortSignal) {
  const url = relayPath(request);
  const headers = new Headers({ Authorization: `Bearer ${connection.capability}`, 'Accept-Encoding': 'identity' });
  if (request.contentType) headers.set('Content-Type', request.contentType);
  if (request.sandboxOrigin) headers.set('Origin', 'null');
  const response = await fetch(connection.url + url, {
    method: request.method, headers, ...(request.body && { body: Buffer.from(request.body, 'base64') }), redirect: 'manual', signal,
  });
  await relayWorkerResponse(url, response, frame, signal);
}

const maxBufferedAsset = 8 * 1024 * 1024;
const frameSize = 64 * 1024;

export async function relayWorkerResponse(url: string, response: Response, frame: (value: unknown) => Promise<unknown>, signal: AbortSignal) {
  // The loopback worker can close its idle socket while we're waiting for remote
  // frame acknowledgements. Drain bounded UI assets before the first round trip.
  // Leave event streams, project files and unknown-length responses streaming.
  const size = Number(response.headers.get('content-length') ?? NaN);
  const bufferAsset = /^\/entries\/[a-z][a-z0-9_-]*\/assets\//u.test(url)
    && !response.headers.has('content-encoding') && Number.isSafeInteger(size) && size > 0 && size <= maxBufferedAsset;
  const body = response.body && bufferAsset
    ? [Buffer.from(await response.arrayBuffer())]
    : response.body as AsyncIterable<Uint8Array> | null;
  signal.throwIfAborted();
  await frame({ kind: 'headers', status: response.status, headers: Object.fromEntries(response.headers) });
  if (body) {
    for await (const data of body) {
      const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      for (let offset = 0; offset < bytes.length; offset += frameSize) {
        signal.throwIfAborted();
        await frame({ kind: 'data', bytes: bytes.subarray(offset, offset + frameSize).toString('base64') });
      }
    }
  }
  await frame({ kind: 'end' });
}

export async function readLocalAgent(stateDir: string): Promise<LocalAgent | undefined> {
  const agent = await readState<LocalAgent>(path.join(stateDir, 'agent.json'));
  if (!agent) return;
  const response = await fetch(`http://127.0.0.1:${agent.port}/status`, {
    headers: { Authorization: `Bearer ${agent.key}` }, signal: AbortSignal.timeout(500), redirect: 'error',
  }).catch(() => undefined);
  return response?.ok ? agent : undefined;
}

export async function runAgent(directory: string, launcher?: string): Promise<number> {
  const stateDir = prepareLocalDirectory(projectStateDirectory(await realpath(directory)));
  if (await readLocalAgent(stateDir)) return 0;
  const lock = path.join(stateDir, 'agent.lock');
  const claim = () => writeFile(lock, JSON.stringify({ pid: process.pid }), { mode: 0o600, flag: 'wx' });
  try { await claim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const prior = await readState<{ pid: number }>(lock).catch(() => undefined);
    // The owner may still be writing the newly-created lock.
    if (!prior || !Number.isSafeInteger(prior.pid) || prior.pid <= 0) return 0;
    try { process.kill(prior.pid, 0); return 0; }
    catch (failure) { if ((failure as NodeJS.ErrnoException).code !== 'ESRCH') return 0; }
    await rm(lock, { force: true });
    try { await claim(); }
    catch (failure) { if ((failure as NodeJS.ErrnoException).code === 'EEXIST') return 0; throw failure; }
  }
  const lifetime = new AbortController();
  const stop = () => lifetime.abort();
  const key = randomBytes(32).toString('hex');
  const control = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${key}`) { res.writeHead(403).end(); return; }
    if (req.method === 'GET' && req.url === '/status') { res.writeHead(204).end(); return; }
    if (req.method === 'POST' && req.url === '/stop') { res.writeHead(204).end(); stop(); return; }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    control.once('error', reject);
    control.listen(0, '127.0.0.1', () => resolve());
  });
  const address = control.address();
  if (!address || typeof address === 'string') throw new Error('Remote host control address unavailable.');
  const agentFilename = path.join(stateDir, 'agent.json');
  await writeState(agentFilename, { port: address.port, key, shared: !!launcher } satisfies LocalAgent);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const workers = new Map<string, Worker>();
  const requests = new Map<string, AbortController>();
  const releaseWorkers = () => {
    for (const request of requests.values()) request.abort();
    for (const worker of workers.values()) worker.close();
    workers.clear();
  };
  let previous: Binding | undefined;
  try {
    while (!lifetime.signal.aborted) {
      const binding = await readState<Binding>(path.join(stateDir, 'binding.json'));
      if (!binding) { await delay(500, undefined, { signal: lifetime.signal }); continue; }
      if (previous?.id !== binding.id) { releaseWorkers(); previous = binding; }
      const requestOptions = { hostKey: binding.key, signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(25_000)]) };
      let operations: HostOperation[];
      try { operations = await remoteApi<HostOperation[]>(binding.serverUrl, `/${binding.id}/host/poll`, requestOptions); }
      catch {
        if (!lifetime.signal.aborted) await delay(1200, undefined, { signal: lifetime.signal });
        continue;
      }
      for (const operation of operations) {
        if ('cancel' in operation) { requests.get(operation.id)?.abort(); continue; }
        if ('revoke' in operation) { workers.get(operation.revoke)?.close(); workers.delete(operation.revoke); continue; }
        if (requests.has(operation.id)) continue;
        const abort = new AbortController();
        requests.set(operation.id, abort);
        const signal = AbortSignal.any([lifetime.signal, abort.signal]);
        const frame = (body: unknown) => remoteApi(binding.serverUrl, `/${binding.id}/host/response/${operation.id}`, { hostKey: binding.key, body, signal });
        void (async () => {
          if (operation.actorId !== binding.ownerId && !launcher) throw new Error('An isolated remote worker is required.');
          let worker = workers.get(operation.actorId);
          if (!worker || worker.grant !== operation.modelGrant) {
            worker?.close();
            const next = runtimeWorker(directory, { userId: operation.actorId, modelGrant: operation.modelGrant, serverUrl: binding.serverUrl, remoteId: binding.id },
              operation.actorId !== binding.ownerId ? launcher : undefined);
            workers.set(operation.actorId, next);
            const forget = () => {
              if (workers.get(operation.actorId) === next) workers.delete(operation.actorId);
            };
            void next.exited.then(forget);
            void next.launch.catch(() => { next.close(); forget(); });
            worker = next;
          }
          await forward(await worker.launch, operation.http, frame, signal);
        })().catch(() => signal.aborted ? undefined : frame({ kind: 'error' }).catch(() => undefined)).finally(() => requests.delete(operation.id));
      }
    }
  } catch (error) { if (!lifetime.signal.aborted) throw error; }
  finally {
    releaseWorkers();
    if (previous) await remoteApi(previous.serverUrl, `/${previous.id}/host/offline`, {
      hostKey: previous.key, signal: AbortSignal.timeout(2000),
    }).catch(() => undefined);
    control.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    if ((await readState<LocalAgent>(agentFilename))?.key === key) await rm(agentFilename, { force: true });
    if ((await readState<{ pid: number }>(lock))?.pid === process.pid) await rm(lock, { force: true });
  }
  return 0;
}
