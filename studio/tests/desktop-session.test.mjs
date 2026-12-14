import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

// zpty creates a macOS PTY without opening a terminal window or using system input.
const driver = String.raw`
zmodload zsh/zpty || exit 1
zpty -b studio 'exec "$@"' || exit 1
while zpty -t studio; do
  if zpty -r studio data; then print -rn -- "$data"; fi
  if read -t 0.05 -r action; then
    case $action in
      close) zpty -d studio; exit ;;
      interrupt) zpty -w -n studio $'\x03' ;;
    esac
  fi
done
while zpty -r studio data; do print -rn -- "$data"; done
zpty -d studio
`;
const fixture = `
import { hasDesktopTerminal, runDesktopSession } from ${JSON.stringify(new URL('../scripts/desktop-session.mjs', import.meta.url).href)};
if (hasDesktopTerminal()) {
  console.log('launcher pid', process.pid);
  process.exitCode = await runDesktopSession();
  console.log('launcher result', process.exitCode);
} else {
  const timer = setInterval(() => console.log('worker tick'), 100);
  setTimeout(() => process.exit(1), 15_000).unref();
  process.once('SIGINT', () => {
    clearInterval(timer);
    console.error('worker interrupted');
    process.exitCode = 130;
  });
  console.log('worker pid', process.pid, Boolean(process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY));
}
`;

async function waitFor(read) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(25);
  }
  assert.fail('Timed out waiting for the desktop session');
}

function signalProcess(pid, signal) {
  try { process.kill(pid, signal); return true; }
  catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
}

async function start(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-session-test-'));
  const terminal = spawn('/bin/zsh', ['-fc', driver, 'studio-pty', process.execPath, '--input-type=module', '-e', fixture], {
    env: { ...process.env, TMPDIR: directory },
  });
  const closed = once(terminal, 'close');
  let transcript = '';
  for (const stream of [terminal.stdout, terminal.stderr]) {
    stream.setEncoding('utf8').on('data', chunk => { transcript += chunk; });
  }
  t.after(async () => {
    const pid = Number(transcript.match(/worker pid (\d+)/)?.[1]);
    if (pid) signalProcess(pid, 'SIGTERM');
    if (terminal.exitCode === null && terminal.signalCode === null) terminal.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  });
  await waitFor(() => /worker tick/u.test(transcript));
  const parent = Number(transcript.match(/launcher pid (\d+)/)?.[1]);
  const worker = transcript.match(/worker pid (\d+) (true|false)/u);
  const log = transcript.match(/Desktop logs ([^\r\n]+)/u)?.[1];
  assert.ok(parent && worker && log, transcript);
  assert.equal(worker[2], 'false');
  return { terminal, closed, parent, worker: Number(worker[1]), log, transcript: () => transcript };
}

const macOSOnly = { skip: process.platform !== 'darwin' };

test('closing the launcher PTY leaves the Studio session running and writing to its log', macOSOnly, async t => {
  const session = await start(t);
  session.terminal.stdin.write('close\n');
  await session.closed;
  await waitFor(() => !signalProcess(session.parent, 0));

  const stdout = path.join(session.log, 'stdout.log');
  const { size } = await stat(stdout);
  await waitFor(async () => (await stat(stdout)).size > size);
  assert.ok(signalProcess(session.worker, 0));
});

test('Ctrl+C still stops the desktop session and flushes its last log message', macOSOnly, async t => {
  const session = await start(t);
  session.terminal.stdin.write('interrupt\n');
  await waitFor(() => session.transcript().includes('launcher result 130'));
  await session.closed;
  assert.match(session.transcript(), /worker interrupted/u);
  assert.match(await readFile(path.join(session.log, 'stderr.log'), 'utf8'), /worker interrupted/u);
  assert.equal(signalProcess(session.worker, 0), false);
});
