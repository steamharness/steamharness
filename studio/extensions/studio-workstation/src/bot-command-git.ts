import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BotCredentialHostResult } from '../../../../harness/src/types/bot-credential-use';

export interface GitPushTarget { remote: string; url: string; username: string; tokenEnv: string; from?: string }
const runFile = promisify(execFile);
const rejected = () => new Error('Git push target does not match the managed command.');

export function parseGitPushTarget(input: unknown, program: string, argv: string[]): GitPushTarget {
  const value = input as Partial<GitPushTarget> | null;
  if (!value || typeof value !== 'object' || Object.keys(value).some(key => !['remote', 'url', 'username', 'tokenEnv', 'from'].includes(key))
    || program !== 'git' || argv.length !== 3 || argv[0] !== 'push' || value.remote !== argv[1] || !/^[\w][\w.-]{0,80}$/.test(argv[1])
    || !/^(?:HEAD|refs\/heads\/[\w./-]+):refs\/heads\/[\w./-]+$/.test(argv[2]) || typeof value.url !== 'string'
    || typeof value.username !== 'string' || !/^[^:\s\x00-\x1f]{1,128}$/.test(value.username)
    || typeof value.tokenEnv !== 'string' || !/^[a-z_][\w]{0,127}$/i.test(value.tokenEnv)) throw rejected();
  const url = new URL(value.url);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname === '/' || url.href !== value.url) throw rejected();
  if (value.from !== undefined && (typeof value.from !== 'string' || /[\s\x00-\x1f]/.test(value.from) || !/^(?:ssh:\/\/[^/]+\/|[\w.-]+@[\w.-]+:).+/.test(value.from))) throw rejected();
  return { remote: argv[1], url: url.href, username: value.username, tokenEnv: value.tokenEnv, ...(value.from && { from: value.from }) };
}

function gitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(?:PATH|HOME|USERPROFILE|SYSTEMROOT|TMPDIR|TEMP|TMP|WINDIR|GIT_SSL_CAINFO|SSL_CERT_FILE)$/i.test(name)));
}
async function git(args: string[], cwd: string, signal: AbortSignal, env = gitEnv()) {
  const result = await runFile('git', args, { cwd, env, signal, timeout: 12_000, maxBuffer: 64 * 1024, windowsHide: true });
  return result.stdout.trimEnd();
}
export async function verifyGitPush(target: GitPushTarget, cwd: string, signal: AbortSignal) {
  // Git expands pushInsteadOf and multiple push URLs here. Never select the first of several destinations.
  const actual = await git(['remote', 'get-url', '--push', '--all', target.remote], cwd, signal);
  if (actual !== (target.from ?? target.url)) throw rejected();
}

// Let Git supply the normal local/remote ref pairs on stdin. The repository's hook
// runs in its own worktree and never inherits the transport's Authorization header.
async function installPushHook(cwd: string, transport: string, signal: AbortSignal): Promise<NodeJS.ProcessEnv> {
  const hook = await git(['rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-push'], cwd, signal);
  try { await access(hook, constants.X_OK); } catch (error) {
    if (['ENOENT', 'EACCES', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return {};
    throw error;
  }
  const hooks = path.join(transport, 'hooks');
  await mkdir(hooks, { recursive: true });
  await writeFile(path.join(hooks, 'pre-push'), [
    '#!/bin/sh',
    'unset GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0 GIT_CONFIG_GLOBAL GIT_CONFIG_NOSYSTEM GIT_DIR GIT_WORK_TREE GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_ALLOW_PROTOCOL',
    'cd "$STEAMHARNESS_HOOK_WORKDIR" || exit 1',
    'exec "$STEAMHARNESS_HOOK_FILE" "$STEAMHARNESS_HOOK_REMOTE" "$2"', '',
  ].join('\n'), { mode: 0o700 });
  return { STEAMHARNESS_HOOK_WORKDIR: cwd, STEAMHARNESS_HOOK_FILE: hook };
}

/** Push one local commit from a clean transport repository. Its config and hooks cannot pick a different account or rewrite the URL. */
export async function pushWithBoundIdentity(target: GitPushTarget, refspec: string, password: string, cwd: string, signal: AbortSignal): Promise<BotCredentialHostResult> {
  let transport: string | undefined;
  try {
    await verifyGitPush(target, cwd, signal);
    const [source, destination] = refspec.split(':');
    await git(['check-ref-format', destination], cwd, signal);
    const oid = await git(['rev-parse', '--verify', `${source}^{commit}`], cwd, signal);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) throw rejected();
    const objects = await git(['rev-parse', '--path-format=absolute', '--git-path', 'objects'], cwd, signal);
    if (!path.isAbsolute(objects) || objects.includes(path.delimiter)) throw rejected();
    transport = await mkdtemp(path.join(tmpdir(), 'steamharness-push-'));
    const env = { ...gitEnv(), GIT_CONFIG_NOSYSTEM: '1', NETRC: devNull,
      GIT_CONFIG_GLOBAL: devNull, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'https' };
    await git(['init', '--bare', '--template=', `--object-format=${oid.length === 40 ? 'sha1' : 'sha256'}`, '.'], transport, signal, env);
    const hookEnv = await installPushHook(cwd, transport, signal);
    const objectsEnv = { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
    await git(['update-ref', source, oid], transport, signal, objectsEnv);
    const basic = Buffer.from(`${target.username}:${password}`).toString('base64');
    await git(['-c', 'credential.helper=', '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true', 'push', '--', target.url, refspec], transport, signal, {
      ...objectsEnv, ...hookEnv, STEAMHARNESS_HOOK_REMOTE: target.remote, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.${target.url}.extraHeader`, GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    });
    return { status: 'ok', data: { commit: oid, destination } };
  } catch { return { status: 'failed', reason: signal.aborted ? 'timeout' : 'command-error' }; }
  finally { if (transport) await rm(transport, { recursive: true, force: true }).catch(() => undefined); }
}
