import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildStudioNode as build } from '../scripts/node-extension-build.mjs';
const run = promisify(execFile);
const { outputFiles } = await build({ stdin: { resolveDir: fileURLToPath(new URL('../extensions/studio-workstation/src/', import.meta.url)), contents: `export {prepareBotCredentialOperation} from './bot-credential-operations'; export {applyBotBindings} from '../../../../harness/src/agent/bot-bindings'; export {openBotSettings,BOT_SETTINGS_SCHEMA} from '../../../../harness/src/runtime-storage/bot-settings';` }, bundle: true, format: 'esm', platform: 'node', write: false,
  banner: { js: "import {createRequire} from 'node:module'; const __dirname=process.cwd(); const require=createRequire(__dirname+'/package.json');" } });
const { prepareBotCredentialOperation: prepare, applyBotBindings, openBotSettings, BOT_SETTINGS_SCHEMA } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

test('managed author identity and authenticated HTTPS push use the bound settings even when origin is SSH', async t => {
  try { await run('openssl', ['version']); } catch { return t.skip('OpenSSL is needed for the local TLS fixture'); }
  const root = await mkdtemp(path.join(tmpdir(), 'bot-bound-git-')), work = path.join(root, 'source');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(work);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'personal-config') };
  const git = async (...args) => (await run('git', args, { cwd: work, env })).stdout.trim();
  await git('init', '--bare', path.join(root, 'remote.git'));
  await git('--git-dir', path.join(root, 'remote.git'), 'config', 'http.receivepack', 'true');
  await git('init', '-q'); await git('config', 'user.name', 'Personal Fixture'); await git('config', 'user.email', 'personal@example.test');
  const signal = AbortSignal.timeout(25_000);
  const db = new DatabaseSync(':memory:'); db.exec(BOT_SETTINGS_SCHEMA); t.after(() => db.close());
  const store = openBotSettings(() => db, 'fixture', 'conversation');
  const variable = (name, definition) => store.manage('variables', { action: 'set', name, definition });
  const bind = (name, definition) => store.manage('bindings', { action: 'set', name, definition: { operation: 'command.run', target: 'git', ...definition } });
  const command = args => prepare(applyBotBindings({ connector: 'host', operation: 'command.run', args }, store));
  variable('author', { value: 'Report Bot' }); variable('email', { value: 'report@example.test' });
  bind('commit', { argvPrefix: ['commit'], environment: { GIT_AUTHOR_NAME: 'author', GIT_COMMITTER_NAME: 'author', GIT_AUTHOR_EMAIL: 'email', GIT_COMMITTER_EMAIL: 'email' } });
  await git('config', 'commit.gpgSign', 'false');
  const commit = command({ program: 'git', argv: ['commit', '--allow-empty', '-m', 'identity fixture'] });
  assert.deepEqual(commit.slots, []); assert.equal((await commit.run([], signal, work)).status, 'ok');
  assert.equal(await git('log', '-1', '--format=%an/%cn'), 'Report Bot/Report Bot'); assert.equal(await git('config', 'user.name'), 'Personal Fixture');
  await writeFile(path.join(root, 'tls.conf'), '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=CA:TRUE\n');
  await run('openssl', ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', 'tls.conf', '-keyout', 'key.pem', '-out', 'ca.pem'], { cwd: root });
  let token = randomBytes(25).toString('hex'), accepted = 0, denied = 0;
  const server = createServer({ key: await readFile(path.join(root, 'key.pem')), cert: await readFile(path.join(root, 'ca.pem')) }, (req, res) => {
    if (req.headers.authorization !== 'Basic ' + Buffer.from(`bot:${token}`).toString('base64')) { denied++; res.writeHead(401, { 'WWW-Authenticate': 'Basic realm=fixture' }).end(); return; }
    accepted++;
    const url = new URL(req.url, 'https://localhost');
    const backend = spawn('git', ['http-backend'], { env: { ...env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname,
      REQUEST_METHOD: req.method, QUERY_STRING: url.search.slice(1), CONTENT_TYPE: req.headers['content-type'] || '', REMOTE_USER: 'bot' } });
    const chunks = [];
    backend.stdout.on('data', chunk => chunks.push(chunk));
    req.pipe(backend.stdin); backend.stdin.on('error', () => {});
    backend.on('close', () => {
      const response = Buffer.concat(chunks), end = response.indexOf('\r\n\r\n');
      if (end < 0) { res.writeHead(500).end(); return; }
      for (const line of response.subarray(0, end).toString().split('\r\n')) {
        const colon = line.indexOf(':'); if (colon > 0) res.setHeader(line.slice(0, colon), line.slice(colon + 1).trim());
      }
      res.end(response.subarray(end + 4));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const ca = process.env.GIT_SSL_CAINFO;
  process.env.GIT_SSL_CAINFO = path.join(root, 'ca.pem');
  t.after(() => { if (ca === undefined) delete process.env.GIT_SSL_CAINFO; else process.env.GIT_SSL_CAINFO = ca; });
  const from = 'git@fixture.invalid:team/remote.git', url = `https://127.0.0.1:${server.address().port}/remote.git`;
  await git('remote', 'add', 'origin', from);
  const target = { remote: 'origin', from, url, username: 'bot', tokenEnv: 'SERVICE_TOKEN' };
  variable('push.target', { value: target }); variable('push.identity', { credential: { alias: 'work-identity', kind: 'api-key' } });
  bind('push', { argvPrefix: ['push', 'origin'], constraints: { gitPush: 'push.target' }, environment: { SERVICE_TOKEN: 'push.identity' } });
  for (const argv of [['push', 'other', 'HEAD:refs/heads/report'], ['-C', work, 'push', 'origin', 'HEAD:refs/heads/report']]) {
    assert.throws(() => command({ program: 'git', argv }), /push|operation|binding/i);
  }
  const push = command({ program: 'git', argv: ['push', 'origin', 'HEAD:refs/heads/report'] });
  assert.deepEqual(push.slots, [{ name: 'work-identity', kind: 'api-key' }]);
  const approvedCommit = await push.verifyTarget(work, signal);
  assert.equal(approvedCommit, await git('rev-parse', 'HEAD'));
  const hookLog = path.join(work, 'hook-log');
  await writeFile(path.join(work, '.git/hooks/pre-push'), '#!/bin/sh\ntest -z "$GIT_CONFIG_VALUE_0" || exit 1\ncat >hook-log\necho "$1" >>hook-log\n', { mode: 0o700 });
  const nested = path.join(work, 'reports'); await mkdir(nested);
  const result = await push.run([token], signal, nested, approvedCommit);
  assert.equal(result.data?.trackingRef, 'refs/remotes/origin/report'); assert.equal(result.data?.trackingUpdated, true);
  assert.equal(await git('rev-parse', 'refs/remotes/origin/report'), approvedCommit);
  assert.equal(result.status, 'ok'); assert.doesNotMatch(JSON.stringify(result), new RegExp(token)); assert.ok(accepted > 0);
  assert.match(await readFile(hookLog, 'utf8'), /HEAD .*refs\/heads\/report.*\norigin/);
  assert.equal(await git('--git-dir', path.join(root, 'remote.git'), 'rev-parse', 'refs/heads/report'), await git('rev-parse', 'HEAD'));
  const old = token; token = randomBytes(25).toString('hex');
  assert.equal((await push.run([old], signal, work, approvedCommit)).status, 'failed'); assert.ok(denied > 0);
  assert.equal((await push.run([token], signal, work, approvedCommit)).status, 'ok');
  const beforeChangedSource = accepted + denied;
  await git('commit', '--allow-empty', '-m', 'another local commit during approval');
  assert.deepEqual(await push.run([token], signal, work, approvedCommit), { status: 'failed', reason: 'target-blocked' });
  assert.equal(accepted + denied, beforeChangedSource);
  assert.equal(await git('--git-dir', path.join(root, 'remote.git'), 'rev-parse', 'refs/heads/report'), approvedCommit);
  // A fetch can update the working copy while Git is waiting for the receive-pack response.
  await git('config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/test-mirror/*');
  await writeFile(path.join(work, '.git/hooks/pre-push'), `#!/bin/sh\ngit update-ref refs/remotes/test-mirror/report ${approvedCommit}\n`, { mode: 0o700 });
  const secondCommit = await push.verifyTarget(work, signal);
  const delivered = await push.run([token], signal, work, secondCommit);
  assert.deepEqual(delivered.data, { commit: secondCommit, destination: 'refs/heads/report', trackingRef: 'refs/remotes/test-mirror/report', trackingUpdated: false });
  assert.equal(await git('--git-dir', path.join(root, 'remote.git'), 'rev-parse', 'refs/heads/report'), secondCommit);
  assert.equal(await git('rev-parse', 'refs/remotes/test-mirror/report'), approvedCommit);
  await git('config', '--add', 'remote.origin.pushurl', from); await git('config', '--add', 'remote.origin.pushurl', 'https://elsewhere.invalid/repo');
  const sent = accepted + denied;
  await assert.rejects(push.verifyTarget(work, signal)); assert.equal((await push.run([token], signal, work, approvedCommit)).status, 'failed');
  assert.equal(accepted + denied, sent); assert.equal(await git('remote', 'get-url', 'origin'), from);
});
