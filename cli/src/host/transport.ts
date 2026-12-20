import { spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliRoot } from '../web/runtime';
import { setTimeout as delay } from 'node:timers/promises';
import { projectError, projectFrameLimit } from '@steamharness/project-manifest';
import { checkPrivate, hostRoot, privateDatabase } from './store';
import type { BackgroundRequest } from './execution';

interface Endpoint {
  port: number;
  key: string;
  pid: number;
}
const nonce = () => randomBytes(32).toString('hex');
const proof = (key: string, challenge: string) => createHmac('sha256', key).update(`cli-host:${challenge}`).digest('hex');
const url = (endpoint: Endpoint) => `http://127.0.0.1:${endpoint.port}`;
const unavailable = () => projectError('PROJECT_HOST_UNAVAILABLE');
const endpointFile = (root: string) => path.join(root, 'endpoint.json');

async function connect(root: string): Promise<Endpoint | undefined> {
  const file = endpointFile(root);
  checkPrivate(file);
  let endpoint: Endpoint;
  try {
    endpoint = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw unavailable();
  }
  if (!endpoint || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535 || !/^[a-f0-9]{64}$/.test(endpoint.key))
    throw unavailable();
  // Check a stale port before sending a capability or any project input to it.
  const challenge = nonce();
  try {
    const response = await fetch(`${url(endpoint)}/ready/${challenge}`, { redirect: 'error', signal: AbortSignal.timeout(1500) });
    if (response.ok && (await response.text()) === proof(endpoint.key, challenge)) return endpoint;
  } catch {
    /* No current owner. Only startup is retried, not an operation. */
  }
  return;
}

function launch(root: string, account: string) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(?:PATH|SYSTEMROOT|WINDIR|PATHEXT|HOME|USERPROFILE|TEMP|TMP|TMPDIR|LANG|LC_[A-Z_]+|STEAMHARNESS_LOCALE|STEAMHARNESS_CLI_HOST_IDLE_MS)$/i.test(
        key,
      ),
    ),
  );
  const rootDir = cliRoot();
  const source = import.meta.url.endsWith('.ts') && process.env.STEAMHARNESS_LOCAL_SOURCE_MODE === '1';
  const command = source
    ? [
        fileURLToPath(import.meta.resolve('tsx/cli')),
        '--tsconfig',
        path.join(rootDir, '.steamharness-local', 'tsconfig.json'),
        path.join(rootDir, 'src', 'index.ts'),
      ]
    : [path.join(rootDir, 'dist', 'index.js')];
  const child = spawn(process.execPath, [...command, '__local-project-host', account], {
    cwd: root,
    env,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    shell: false,
  });
  child.on('error', () => {});
  child.unref();
}

export async function hostRequest(account: string, request: BackgroundRequest, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted();
  const root = hostRoot(account);
  let endpoint = await connect(root);
  if (!endpoint) {
    if (request.action === 'status' || request.action === 'shutdown') return { running: false };
    launch(root, account);
    for (let i = 0; !endpoint && i < 100; i++) {
      await delay(100, undefined, { signal });
      endpoint = await connect(root);
      // An idle host may still have been draining its controllers when the first launcher tried the lock.
      if (!endpoint && i === 25) launch(root, account);
    }
  }
  if (!endpoint) throw unavailable();
  const body = JSON.stringify(request);
  if (Buffer.byteLength(body) > projectFrameLimit) throw new Error('CLI host request is too large.');
  const timeout = AbortSignal.timeout(120_000);
  const response = await fetch(`${url(endpoint)}/invoke`, {
    method: 'POST',
    redirect: 'error',
    body,
    headers: { Authorization: `Bearer ${endpoint.key}`, 'Content-Type': 'application/json' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch(() => {
    signal?.throwIfAborted();
    throw timeout.aborted ? projectError('ENTRY_RUNTIME_TIMEOUT') : unavailable();
  });
  if (!response.ok) throw unavailable();
  const reply = (await response.json()) as { ok: boolean; value: unknown; error?: string; code?: string };
  if (!reply.ok) throw Object.assign(new Error(reply.error || 'Local task failed.'), { code: reply.code });
  return reply.value;
}

function respond(response: ServerResponse, value: unknown) {
  if (response.destroyed) return;
  const raw = JSON.stringify(value);
  response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(Buffer.byteLength(raw) > 16 * 1024 * 1024 ? JSON.stringify({ ok: false, error: 'Task result is too large.' }) : raw);
}

/** The lifetime lock is independent of the grants DB. A crash releases it without a PID-based takeover. */
export async function serve(account: string): Promise<number> {
  const root = hostRoot(account);
  const lock = privateDatabase(path.join(root, 'owner.sqlite'), 0);
  try {
    lock.exec('BEGIN IMMEDIATE');
  } catch (error) {
    lock.close();
    if ([5, 6].includes((error as { errcode: number }).errcode)) return 0;
    throw error;
  }
  const { ExecutionHost } = await import('./execution');
  const host = new ExecutionHost(account);
  const key = nonce();
  const bearer = Buffer.from(`Bearer ${key}`);
  const idle = Number(process.env.STEAMHARNESS_CLI_HOST_IDLE_MS);
  const idleMs = Number.isSafeInteger(idle) && idle >= 1000 && idle <= 3_600_000 ? idle : 60_000;
  let active = 0,
    last = Date.now(),
    closing = false;
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    const challenge = /^\/ready\/([a-f0-9]{64})$/.exec(req.url ?? '')?.[1];
    if (closing || req.headers.origin || req.headers['sec-fetch-site'] || req.headers.host !== `127.0.0.1:${port}`) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === 'GET' && challenge) {
      res.end(proof(key, challenge));
      return;
    }
    const provided = Buffer.from(req.headers.authorization ?? '');
    if (
      req.method !== 'POST' ||
      req.url !== '/invoke' ||
      provided.length !== bearer.length ||
      !timingSafeEqual(provided, bearer) ||
      req.headers['content-type'] !== 'application/json' ||
      active >= 64
    ) {
      res.writeHead(403).end();
      return;
    }
    const cancel = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) cancel.abort();
    });
    active++;
    let touch = true;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > projectFrameLimit) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      const request = JSON.parse(Buffer.concat(chunks).toString()) as BackgroundRequest;
      touch = request.action !== 'status';
      if (request.action === 'shutdown') {
        if (host.busy || active > 1) throw new Error('The CLI host is busy. Stop active tasks first.');
        respond(res, { ok: true, value: { running: false } });
        void close();
        return;
      }
      const value =
        request.action === 'status'
          ? { running: true, pid: process.pid, busy: host.busy, idleMs }
          : await host.execute(request, cancel.signal);
      respond(res, { ok: true, value });
    } catch (error) {
      respond(res, {
        ok: false,
        code: (error as { code?: string })?.code,
        error: error instanceof Error ? error.message : 'CLI host request failed.',
      });
    } finally {
      active--;
      if (touch) last = Date.now();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as { port: number };
  const file = endpointFile(root),
    temp = path.join(root, `${nonce()}.tmp`);
  const endpoint: Endpoint = { port, key, pid: process.pid };
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const close = async () => {
    if (closing) return;
    closing = true;
    clearInterval(sweep);
    try {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await host.close();
    } finally {
      await rm(file, { force: true }).catch(() => {});
      lock.close();
      finish();
    }
  };
  const sweep = setInterval(
    () => {
      if (active || host.busy) last = Date.now();
      else if (Date.now() - last >= idleMs) void close();
    },
    Math.min(idleMs, 1000),
  );
  process.once('SIGTERM', () => void close());
  process.once('SIGINT', () => void close());
  try {
    await writeFile(temp, JSON.stringify(endpoint), { flag: 'wx', mode: 0o600 });
    await rename(temp, file);
    await done;
  } finally {
    await rm(temp, { force: true });
    await close();
  }
  return 0;
}
