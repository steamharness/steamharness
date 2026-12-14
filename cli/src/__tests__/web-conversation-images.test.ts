import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLocalRuntimePersistence } from 'steamharness/runtime-storage';
import { resolveHarnessRoot, resolveHarnessVersion } from './harness-source';
import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import { readConversationImage } from '../web/conversation-images';
import { startEntryWebServer } from '../web/server';
import { agentActivity } from '../web/ui/agent-activity';

it.skipIf(process.platform !== 'win32')('serves a Markdown image when the Windows path uses different casing', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'web-bot-image-case-')));
  try {
    const folder = path.join(root, 'Screenshots');
    await mkdir(folder);
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    await writeFile(path.join(folder, 'Preview.PNG'), data, 'base64');
    const target = path.join(root, 'screenshots', 'preview.png').replaceAll('\\', '/');
    const message = { id: 'answer', role: 'assistant' as const, content: `![Preview](<${target}>)` };
    const scope = { projectDir: root, storageDir: path.join(root, 'storage'), projectData: path.join(root, 'storage', 'project') };
    expect(await readConversationImage(message, target, scope)).toEqual({ bytes: Buffer.from(data, 'base64'), mime: 'image/png' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('projects image reads and only serves raster files embedded in a local Bot answer within its scope', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'web-bot-image-')));
  const projectDir = path.join(root, 'bot'), dataDir = path.join(root, 'data'), projectId = randomUUID();
  const workdir = path.join(dataDir, 'projects', projectId);
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const file = path.join(workdir, 'Light mode (1).png'), outside = path.join(root, 'outside.png');
  const persistence = createLocalRuntimePersistence({ directory: path.join(workdir, 'entries', 'main', 'runtime') });
  const files = persistence.botFiles!({ projectId, entryId: 'main' })!;
  const { artifacts } = await files.list(undefined, 0, 1);
  const generated = (await files.write(`${artifacts}/result.png`, '', false)).absolutePath;
  const other = path.join(workdir, 'entries', 'other', 'other.png');
  const ordinary = path.join(workdir, 'link.png'), code = path.join(workdir, 'code.png');
  const invalid = path.join(workdir, 'invalid.png'), linked = path.join(workdir, 'linked.png');
  const markdown = (name: string) => `![Preview](<${name.replaceAll('\\', '/')}>)`;
  const reply = [...[file, generated, outside, other, invalid, linked].map(markdown), markdown(ordinary).slice(1), '`' + markdown(code) + '`'].join('\n\n');
  let app: Awaited<ReturnType<typeof startEntryWebServer>> | undefined;
  const model = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const invoke = !body.messages.some((message: { role: string }) => message.role === 'tool');
    const event = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({ id: 'view', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(event(invoke ? { role: 'assistant', tool_calls: [{ index: 0, id: 'image_call', type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ path: path.basename(file) }) } }] } : { role: 'assistant', content: reply }, null)
      + event({}, invoke ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  try {
    vi.stubEnv('STEAMHARNESS_CLI_AUTH_DIR', path.join(root, 'auth'));
    await mkdir(path.dirname(other), { recursive: true });
    for (const name of [file, outside, other, generated, ordinary, code]) await writeFile(name, data, 'base64');
    await writeFile(invalid, 'not a PNG'); await link(outside, linked);
    await mkdir(path.join(projectDir, 'node_modules'), { recursive: true });
    await symlink(await resolveHarnessRoot(), path.join(projectDir, 'node_modules/steamharness'), process.platform === 'win32' ? 'junction' : 'dir');
    await writeProjectFixture(path.join(projectDir, 'package.json'), JSON.stringify({ id: projectId, name: 'Bot fixture', type: 'module', version: '1.0.0',
      devDependencies: { steamharness: await resolveHarnessVersion() }, entries: [{ entryId: 'main', type: 'bot', name: 'Bot', root: '.', entry: 'index.ts' }], defaultEntry: 'main' }));
    await writeFile(path.join(projectDir, 'index.ts'), `export const executor = steamharness.defineBot({ engine: 'agent', agent: {
      provider: 'openai', model: 'fixture', apiKind: 'openai-completions', apiKey: 'fixture-credential',
      baseUrl: 'http://127.0.0.1:${(model.address() as { port: number }).port}/v1', tools: ['read'],
      paramOptions: { fields: { provider: false, model: false } },
    } });`);
    app = await startEntryWebServer({ projectDir, dataDir, host: { surface: 'editor' } });
    const bearer = new URL(app.url).hash.slice('#session='.length);
    const post = (route: string, body: object) => fetch(`${app!.origin}/api/${route}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) });
    expect((await post('message', { type: 'send', text: 'View this image', params: {}, attachments: [] })).status).toBe(200);
    await vi.waitFor(() => expect(app!.controller.current.messages.at(-1)?.status).toBe('success'), { timeout: 15_000 });
    const session = app.controller.current, answer = session.messages.at(-1)!;
    const read = answer.items!.map(item => agentActivity(item)).find(activity => activity?.toolName === 'read');
    expect(read?.images).toEqual([{ path: file, src: `data:image/png;base64,${data}` }]);
    const source = { sessionId: session.id, messageId: answer.id };
    expect((await fetch(`${app.origin}/api/conversation-image`, { method: 'POST' })).status).toBe(401);
    for (const target of [file, generated]) {
      const response = await post('conversation-image', { ...source, path: target.replaceAll('\\', '/') });
      expect(response.status).toBe(200); expect(response.headers.get('content-type')).toBe('image/png');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(Buffer.from(await response.arrayBuffer()).toString('base64')).toBe(data);
    }
    for (const target of [outside, other, ordinary, code, invalid, linked]) {
      const response = await post('conversation-image', { ...source, path: target.replaceAll('\\', '/') });
      expect(response.status).toBe(404); expect(await response.text()).not.toContain(root);
    }
    expect((await post('conversation-image', { ...source, messageId: session.messages[0].id, path: file })).status).toBe(404);
    expect((await post('conversation-image', { ...source, sessionId: randomUUID(), path: file })).status).toBe(404);
  } finally {
    await app?.close(); await persistence.close();
    model.closeAllConnections(); await new Promise<void>(resolve => model.close(() => resolve()));
    await rm(root, { recursive: true, force: true }); vi.unstubAllEnvs();
  }
}, 40_000);
