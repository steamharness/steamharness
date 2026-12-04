import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { register } from 'tsx/esm/api';

register();
const { projectWindowAppearance, entryAvatar } = await import('../extensions/studio-workstation/src/project-window-appearance.ts');
const { startLegacyLocalFrame } = await import('../extensions/studio-workstation/src/workflow-legacy-frame.ts');

test('a published project keeps its listing artwork across copies while entries can declare their own', () => {
  const card = { icon: 'bot', iconBackgroundColor: '#4a1650' };
  const project = { id: 'sample', entryId: 'main', entries: [{ entryId: 'main', type: 'bot' }], defaultEntry: 'main',
    projectType: 'bot', aggregateName: 'Original', aggregateProjectCard: card, distribution: 'source' };
  const listing = { name: 'Published name', avatarUrl: 'data:image/png;base64,YQ==' };
  const local = { projectId: project.id, avatarUrl: 'local-avatar', distribution: 'download' };
  const display = projectWindowAppearance(project, local, listing);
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
