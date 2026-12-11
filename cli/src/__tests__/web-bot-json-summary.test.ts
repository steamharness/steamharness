import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLocalRuntimePersistence } from 'steamharness/runtime-storage';
import { resolveHarnessRoot, resolveHarnessVersion } from './harness-source';
import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import { startEntryWebServer } from '../web/server';

const linkCore = async (directory: string) => {
  await mkdir(path.join(directory, 'node_modules'));
  await symlink(await resolveHarnessRoot(), path.join(directory, 'node_modules/steamharness'), process.platform === 'win32' ? 'junction' : 'dir');
};

it('summarizes JSON in a local Bot after removing Workflow conversion', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'local-bot-json-summary-'))), bot = path.join(root, 'bot'), dataDir = path.join(root, 'web');
  const projectId = randomUUID(), versions = { harness: await resolveHarnessVersion(), cli: await resolveHarnessVersion() };
  const apps: Awaited<ReturnType<typeof startEntryWebServer>>[] = [];
  vi.stubEnv('STEAMHARNESS_WEB_HOST', 'studio'); vi.stubEnv('STEAMHARNESS_CLI_AUTH_DIR', path.join(root, 'auth'));
  const persistence = createLocalRuntimePersistence({ directory: path.join(dataDir, 'projects', projectId, 'entries', 'main', 'runtime') });
  const workspace = persistence.botFiles!({ projectId, entryId: 'main' })!;
  const { temp, artifacts } = await workspace.list(undefined, 0, 1);
  const input = `${temp}/source.json`;
  await workspace.write(input, '[{"status":"done"},{"status":"done"},{}]', false);
  await persistence.close();
  let called = false;
  const model = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const invoke = !body.messages.some((message: { role: string }) => message.role === 'tool');
    called ||= invoke && body.tools.some((tool: { function: { name: string } }) => tool.function.name === 'bot_json_summary');
    const event = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({ id: 'summary', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(event(invoke ? { role: 'assistant', tool_calls: [{ index: 0, id: 'fixture_summary_call', type: 'function', function: { name: 'bot_json_summary', arguments: JSON.stringify({ path: input, groupBy: 'status' }) } }] }
      : { role: 'assistant', content: 'Summary complete' }, null) + event({}, invoke ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  try {
    await mkdir(bot); await linkCore(bot);
    await writeProjectFixture(path.join(bot, 'package.json'), JSON.stringify({ id: projectId, name: 'Bot fixture', type: 'module', version: '1.0.0',
      devDependencies: { steamharness: versions.harness }, entries: [{ entryId: 'main', type: 'bot', name: 'Bot', root: '.', entry: 'index.ts' }], defaultEntry: 'main' }));
    await writeFile(path.join(bot, 'index.ts'), `export const executor = steamharness.defineBot({ engine: 'agent', agent: {
      provider: 'openai', model: 'fixture', apiKind: 'openai-completions', apiKey: 'fixture-credential',
      baseUrl: 'http://127.0.0.1:${(model.address() as { port: number }).port}/v1', tools: [],
      paramOptions: { fields: { provider: false, model: false } },
    } });`);
    const app = await startEntryWebServer({ projectDir: bot, dataDir, host: { surface: 'editor', localBotArtifacts: true } }); apps.push(app);
    const bearer = new URL(app.url).hash.slice('#session='.length);
    const request = (route: string, value: object) => fetch(`${app.origin}/api/${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` }, body: JSON.stringify(value),
    });
    expect((await request('message', { type: 'send', text: 'Summarize the selected file', params: {}, attachments: [] })).status).toBe(200);
    await vi.waitFor(() => expect(app.controller.current.messages.at(-1)?.status).toBe('success'), { timeout: 15_000 });
    expect(called).toBe(true);
    const reports = (await workspace.list(artifacts, 0, 10)).entries;
    expect(reports).toEqual([{ name: expect.stringMatching(/^summary-[a-f0-9]{24}\.json$/u), kind: 'file' }]);
    const report = await workspace.read(`${artifacts}/${reports[0].name}`, 0);
    expect(JSON.parse(report.text)).toEqual({ rowCount: 3, groupBy: 'status', groups: [{ value: 'done', count: 2 }, { missing: true, count: 1 }] });
    const source = { sessionId: app.controller.current.id, messageId: app.controller.current.messages.at(-1)!.id };
    const removed = await request('workflow-draft', source);
    expect(removed.status).toBe(404);
    expect(await removed.json()).toEqual({ message: 'Unknown API endpoint.' });
  } finally {
    for (const app of apps) await app.close();
    model.closeAllConnections(); await new Promise<void>(resolve => model.close(() => resolve()));
    await rm(root, { recursive: true, force: true }); vi.unstubAllEnvs();
  }
}, 40_000);
