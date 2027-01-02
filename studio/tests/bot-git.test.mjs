import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { devNull } from 'node:os';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import capabilities from '../config/capabilities.json' with { type: 'json' };

const realRequire = createRequire(import.meta.url);
const entry = fileURLToPath(new URL('../extensions/studio-workstation/src/workflow-bot-git.ts', import.meta.url));
const { outputFiles: [bundle] } = await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['vscode'] });

test('desktop Source Control passes empty and nonempty configuration values to Git in order', async () => {
  const source = new URL('../upstream/vscode/src/vs/workbench/services/extensions/common/extensionHostEnv.ts', import.meta.url);
  const { outputFiles: [connection] } = await build({ entryPoints: [fileURLToPath(source)], bundle: true, platform: 'node', format: 'esm', write: false });
  const { MessagePortExtHostConnection, writeExtHostConnection, readExtHostConnection } =
    await import('data:text/javascript;base64,' + Buffer.from(connection.contents).toString('base64'));
  const key = 'credential.https://git.example.invalid.helper';
  const env = { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: '', GIT_CONFIG_KEY_1: key, GIT_CONFIG_VALUE_1: 'example' };
  writeExtHostConnection(new MessagePortExtHostConnection(), env);
  const child = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  readExtHostConnection(child);
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const values = execFileSync('git', ['config', '--null', '--get-all', key], {
    env: { ...base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, ...child }, encoding: 'utf8',
  });
  assert.equal(values, '\0example\0');
});

function fixture() {
  let active = true, approved = false;
  const module = { exports: {} }, commands = [], prompts = [], replies = [];
  const vscode = { workspace: { isTrusted: true }, window: {
    async showWarningMessage(title, options, confirm) { prompts.push({ title, ...options }); return approved ? confirm : undefined; },
  } };
  runInNewContext(bundle.text, { module, exports: module.exports, require: name => name === 'vscode' ? vscode : realRequire(name), console });
  const plan = { branch: 'dev', head: 'fff0123456789abc', remote: 'git.example.org/org/project', target: 'origin/dev', directory: '/project' };
  const session = { async gitCommand(entryId, input) {
    assert.equal(entryId, 'main');
    commands.push({ ...input }); return input.confirmed ? { ok: true } : plan;
  } };
  const receive = module.exports.bindWorkbenchGit(session, 'main', { async postMessage(reply) { replies.push(reply.gitResult); } }, () => active);
  const message = { action: 'sync', ticket: randomUUID(), requestId: randomUUID(), confirmed: true, directory: '/not-allowed', remote: 'other' };
  return { session, prompts, replies, commands, plan, message, receive, vscode,
    approve: () => { approved = true; }, hide: () => { active = false; } };
}

test('the Git review webview loads only local scripts and styles, without direct repository access', () => {
  const module = { exports: {} };
  let viewProvider;
  const vscode = {
    env: { language: 'zh-cn' },
    Uri: { joinPath: (root, name) => root + '/' + name },
    window: { registerWebviewViewProvider(id, provider) { assert.equal(id, 'studio.launchpadGitReview'); viewProvider = provider; } },
  };
  runInNewContext(bundle.text, { module, exports: module.exports, require: id => id === 'vscode' ? vscode : realRequire(id), crypto: globalThis.crypto });
  module.exports.registerGitReviewView({ extensionUri: 'file:///extension' });
  const webview = { asWebviewUri: value => value, cspSource: 'https://local.assets' };
  viewProvider.resolveWebviewView({ webview });
  assert.ok(capabilities.conversationGit.firstRunContextOnly && capabilities.conversationGit.nativeSourceControl);
  assert.deepEqual(capabilities.conversationGit.nativeTitlebar, ['repository', 'auto', 'checkout', 'sync', 'publish']);
  assert.deepEqual(capabilities.conversationGit.rightTool, ['workspace', 'turn', 'scm', 'graph']);
  assert.match(webview.html, /lang="zh-cn"/);
  assert.match(webview.html, /default-src 'none'/);
  assert.match(webview.html, /git-review-ui\.js/);
  assert.match(webview.html, /git-review-ui\.css/);
  assert.doesNotMatch(webview.html, /unsafe-inline|command:|<iframe|connect-src/);
  assert.deepEqual([...webview.options.localResourceRoots], ['file:///extension/dist']);
});

test('Workbench always obtains native confirmation from the CLI plan and never accepts a webview confirmation or path', async () => {
  assert.equal(capabilities.conversationGit.nativeConfirmation, true);
  assert.equal(capabilities.conversationGit.fastForwardOnly, true);
  const f = fixture();
  await f.receive(f.message);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.prompts[0].modal, true);
  assert.match(f.prompts[0].detail, /git.example.org\/org\/project/);
  assert.doesNotMatch(f.prompts[0].detail, /not-allowed/);
  assert.deepEqual(f.commands, [{ ticket: f.message.ticket, action: 'sync' }]);
  assert.equal(f.replies[0].status, 'cancelled');
  f.approve();
  for (const action of capabilities.conversationGit.workbenchActions.filter(action => action !== 'refresh')) {
    await f.receive({ ...f.message, action });
    assert.deepEqual(f.commands.at(-1), { ticket: f.message.ticket, action, confirmed: true });
    assert.equal(f.replies.at(-1).status, 'done');
  }
});

test('rejects untrusted, hidden, malformed and stale workbench Git actions', async () => {
  const f = fixture(); f.approve();
  await f.receive({ ...f.message, action: 'reset' });
  await f.receive({ ...f.message, ticket: '--help' });
  f.vscode.workspace.isTrusted = false;
  await f.receive(f.message); assert.equal(f.commands.length, 0);
  f.vscode.workspace.isTrusted = true;
  f.plan.remote = 'other\npath';
  await f.receive(f.message);
  assert.equal(f.prompts.length, 0);
  f.plan.remote = 'git.example.org/org/project';
  f.vscode.window.showWarningMessage = async (_, options, confirm) => { f.hide(); return confirm; };
  await f.receive(f.message);
  assert.equal(f.replies.at(-1).status, 'cancelled');
  assert.ok(f.commands.every(item => !item.confirmed));
});
