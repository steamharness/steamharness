import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { register } from 'tsx/esm/api';

register();
const { projectWindowAppearance, entryAvatar } = await import('../extensions/studio-workstation/src/project-window-appearance.ts');
const { startLegacyLocalFrame } = await import('../extensions/studio-workstation/src/workflow-legacy-frame.ts');
const { readRunningLibraryProjects } = await import('../extensions/studio-workstation/src/library-activity.ts');

test('a legacy board adapter serves only its own entry and retires its activity on stop and account switch', async t => {
  const storage = await realpath(await mkdtemp(path.join(tmpdir(), 'studio-legacy-board-')));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const upstream = createServer((_req, res) => res.writeHead(401).end());
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening'); t.after(() => upstream.close());
  const address = new URL('http://127.0.0.1:' + upstream.address().port + '/entries/board/');
  const account = new AbortController();
  const project = { id: randomUUID(), entryId: 'board', folderPath: path.join(storage, 'source') };
  const adapter = await startLegacyLocalFrame(address, false, undefined, {
    kanban: { storage, signal: account.signal, project }, script: Buffer.from('board'), style: Buffer.from('styles'),
  });
  t.after(() => adapter.dispose());
  address.port = String(adapter.port);
  assert.equal(await (await fetch(new URL('assets/kanban-workspace.js', address))).text(), 'board');
  assert.equal(await (await fetch(new URL('assets/kanban-workspace.css', address))).text(), 'styles');
  for (const route of ['assets/workflow-workspace.js', '/entries/other/assets/kanban-workspace.js', 'api/message']) {
    assert.equal((await fetch(new URL(route, address))).status, 401);
  }
  const uri = pathToFileURL(project.folderPath).href;
  const waitForActivity = async running => {
    for (let i = 0; i < 60; i++) {
      const active = await readRunningLibraryProjects(storage, [{ uri, projectId: project.id }]);
      if (active.includes(uri) === running) return;
      await delay(50);
    }
    assert.fail('Expected board activity: ' + running);
  };
  await waitForActivity(false);
  adapter.setBoardRunning(true); await waitForActivity(true);
  adapter.setBoardRunning(false); await waitForActivity(false);
  adapter.setBoardRunning(true); await waitForActivity(true);
  account.abort();
  await waitForActivity(false);
  await assert.rejects(fetch(address));
});

test('a published project keeps its listing artwork across copies while entries can declare their own', () => {
  const card = { icon: 'bot', iconBackgroundColor: '#4a1650' };
  const project = { id: 'sample', entryId: 'main', entries: [{ entryId: 'main', type: 'bot' }], defaultEntry: 'main',
    projectType: 'bot', aggregateName: 'Original', aggregateProjectCard: card, distribution: 'source' };
  const listing = { name: 'Published name', developerName: 'river_dev', avatarUrl: 'data:image/png;base64,YQ==' };
  const local = { projectId: project.id, avatarUrl: 'local-avatar', distribution: 'download' };
  const display = projectWindowAppearance(project, local, listing);
  assert.equal(display.developerName, listing.developerName);
  assert.equal(projectWindowAppearance(project, local).developerName, undefined);
  assert.equal(display.avatarUrl, listing.avatarUrl); assert.equal(display.name, listing.name); assert.equal(display.distribution, 'download');
  assert.equal(entryAvatar(project, display), listing.avatarUrl);
  assert.match(decodeURIComponent(entryAvatar({ ...project, projectCard: card }, display)), /#4a1650/);
  assert.equal(projectWindowAppearance(project, local).avatarUrl, local.avatarUrl);
  const unrelated = projectWindowAppearance(project, { ...local, projectId: 'different' });
  assert.match(decodeURIComponent(unrelated.avatarUrl), /#4a1650/); assert.equal(unrelated.distribution, 'source');
});

test('legacy entry pages use the presentation adapter while the project keeps its original port and headers', async t => {
  const upstream = createServer((req, res) => {
    if (req.url === '/entries/main/') { res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "script-src 'self'" }); res.end('<head></head><body>Project</body>'); }
    else { res.writeHead(401); res.end('Requires project session'); }
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening'); t.after(() => upstream.close());
  const address = new URL(`http://127.0.0.1:${upstream.address().port}/entries/main/`);
  const adapter = await startLegacyLocalFrame(address, false, Buffer.from('static adapter'));
  t.after(() => adapter.dispose()); address.port = String(adapter.port);
  const entry = await fetch(address); assert.equal(entry.headers.get('content-security-policy'), "script-src 'self'");
  const html = await entry.text(); assert.match(html, /src="\/studio-project-appearance.js" defer/); assert.doesNotMatch(html, /#web-account/);
  assert.equal(await (await fetch(new URL('/studio-project-appearance.js', address))).text(), 'static adapter');
  assert.equal((await fetch(new URL('api/state', address))).status, 401);
});

test('the launchpad adapts only the selected entry UI and keeps the original session and API checks', async t => {
  const upstream = createServer((req, res) => {
    if (req.url === '/entries/main/api/message' && req.method === 'POST' && req.headers.authorization === 'Bearer fixture') {
      res.writeHead(200); res.end('project'); return;
    }
    if (req.url.startsWith('/entries/main/?')) {
      res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "script-src 'self'" }); res.end('original'); return;
    }
    res.writeHead(401); res.end('requires session');
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening'); t.after(() => upstream.close());
  const address = new URL(`http://127.0.0.1:${upstream.address().port}/entries/main/`);
  const workflow = await startLegacyLocalFrame(address, false, undefined, { workflow: true, script: Buffer.from('workflow'), style: Buffer.from('workflow styles') });
  t.after(() => workflow.dispose());
  const workbench = new URL(address); workbench.port = String(workflow.port);
  assert.equal(await (await fetch(new URL('assets/workflow-workspace.js', workbench))).text(), 'workflow');
  assert.equal(await (await fetch(new URL('assets/workflow-workspace.css', workbench))).text(), 'workflow styles');
  assert.equal((await fetch(new URL('assets/workflow-ui.js', workbench))).status, 401);
  assert.equal((await fetch(new URL('/entries/other/assets/workflow-workspace.js', workbench))).status, 401);
  const adapter = await startLegacyLocalFrame(address, false, undefined, { script: Buffer.from('launchpad'), style: Buffer.from('styles') });
  t.after(() => adapter.dispose()); address.port = String(adapter.port);
  const page = await fetch(new URL('?studioBotChats=1', address));
  assert.equal(page.headers.get('content-security-policy'), "script-src 'self'");
  assert.equal(await page.text(), 'original');
  const asset = new URL('assets/workflow-ui.js', address);
  const script = await fetch(asset);
  assert.equal(await script.text(), 'launchpad');
  assert.equal(script.headers.get('cache-control'), 'no-store');
  assert.equal(await (await fetch(new URL('assets/workflow-ui.css', address))).text(), 'styles');
  assert.equal((await fetch(new URL('/entries/other/assets/workflow-ui.js', address))).status, 401);
  assert.equal((await fetch(asset, { method: 'POST' })).status, 401);
  const api = new URL('api/message', address);
  assert.equal((await fetch(api, { method: 'POST' })).status, 401);
  assert.equal(await (await fetch(api, { method: 'POST', headers: { authorization: 'Bearer fixture' } })).text(), 'project');
});
