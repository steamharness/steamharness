import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, stat } from 'node:fs/promises';
import { constants, tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function hasDesktopTerminal() {
  return process.platform === 'darwin' && Boolean(process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY);
}

async function showLog(file, output, signal) {
  // A mirrored write can fail if the foreground terminal disappears.
  const ignoreOutputError = () => {};
  output.on('error', ignoreOutputError);
  let offset = 0;
  try {
    for (;;) {
      const lastRead = signal.aborted;
      const { size } = await stat(file);
      if (size > offset) {
        for await (const chunk of createReadStream(file, { start: offset, end: size - 1 })) {
          await new Promise((resolve, reject) => output.write(chunk, error => error ? reject(error) : resolve()));
        }
        offset = size;
      }
      if (lastRead) return;
      await delay(200, undefined, { signal }).catch(error => {
        if (error.name !== 'AbortError') throw error;
      });
    }
  } catch (error) {
    if (error.code !== 'EIO' && error.code !== 'EPIPE') console.error(error.message);
  } finally {
    output.off('error', ignoreOutputError);
  }
}

// The worker owns the complete dev session, including any services it starts.
// Its standard streams must also leave the terminal, or writes fail on PTY close.
export async function runDesktopSession() {
  const directory = await mkdtemp(path.join(tmpdir(), 'steamharness-studio-'));
  const files = ['stdout.log', 'stderr.log'].map(name => path.join(directory, name));
  const descriptors = [];
  try {
    for (const file of files) descriptors.push(await open(file, 'ax', 0o600));
    console.error(`[studio] Desktop logs ${directory}`);
    const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
      detached: true,
      stdio: ['ignore', ...descriptors.map(file => file.fd)],
    });
    const exited = once(child, 'exit');
    const send = signal => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      try { process.kill(-child.pid, signal); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    };
    const interrupt = () => send('SIGINT');
    const terminate = () => send('SIGTERM');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);

    const stopFollowing = new AbortController();
    const following = Promise.all([process.stdout, process.stderr].map((output, index) =>
      showLog(files[index], output, stopFollowing.signal)));
    try {
      const [code, signal] = await exited;
      return code ?? (128 + constants.signals[signal]);
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      stopFollowing.abort();
      await following;
    }
  } finally {
    await Promise.all(descriptors.map(file => file.close()));
  }
}
