import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import { DEVELOPER_ASSISTANT_PROJECT_ID } from '../web/assistant-project';
import type { Project, Runtime } from '../web/workflow-types';
import { seedTestSessions, startWebServer } from './web-test-storage';

it('exports a restored assistant reply with a portable filename and preserves its original ID', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'assistant-export-'));
  const projectDir = path.join(root, 'assistant');
  const dataDir = path.join(root, 'data');
  const entry = { entryId: 'main', type: 'bot' as const, root: '.', entry: 'index.ts', name: 'Assistant' };
  const project: Project = {
    id: DEVELOPER_ASSISTANT_PROJECT_ID, uri: '', folderPath: projectDir, entryRoot: projectDir,
    projectType: 'bot', name: entry.name, aggregateName: entry.name, entryId: entry.entryId, defaultEntry: entry.entryId,
    entries: [entry], entrypoints: [], fields: [],
  };
  const runtime: Runtime = {
    available: true, inspect: async () => ({ projects: [project], errors: [] }), resolveParams: vi.fn(),
    run: vi.fn(), uploadFiles: vi.fn(), readFile: vi.fn(), deleteFiles: vi.fn(), cancelConversation: vi.fn(),
    deleteConversation: vi.fn(), cancel: vi.fn(), dispose: vi.fn(),
  };
  let app: Awaited<ReturnType<typeof startWebServer>> | undefined;
  vi.stubEnv('STEAMHARNESS_CLI_AUTH_DIR', path.join(root, 'auth'));
  try {
    await mkdir(projectDir);
    await writeProjectFixture(path.join(projectDir, 'package.json'), JSON.stringify({
      id: project.id, name: 'assistant-export', version: '1.0.0', entries: [entry], defaultEntry: entry.entryId,
    }));
    await writeFile(path.join(projectDir, 'index.ts'), 'export {};');
    const sessionId = crypto.randomUUID();
    const messageId = 'session:17:run/part:approved';
    const events = [{ type: 'output', value: '结果' }];
    await seedTestSessions(dataDir, [{
      id: sessionId, title: 'Saved conversation',
      messages: [{ id: messageId, role: 'assistant', content: '回复', status: 'success', events }],
    }]);
    app = await startWebServer({
      projectDir, dataDir, runtime, host: {
        surface: 'assistant', assistantProjectDir: projectDir,
        assistant: { standalone: true, workdir: root, roots: [{ uri: 'file:///work', folderPath: root, name: 'Work' }] },
      },
    });
    const url = new URL(app.url);
    const response = await fetch(new URL('api/message', url), {
      method: 'POST',
      headers: { Authorization: `Bearer ${new URLSearchParams(url.hash.slice(1)).get('session')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'export-message', sessionId, messageId }),
    });
    expect(response.status).toBe(200);
    const { messages: [download, receipt] } = await response.json();
    expect(download).toMatchObject({ type: 'download', name: 'run-session-17-run-part-approved.json' });
    expect(JSON.parse(download.content)).toMatchObject({ id: messageId, content: '回复', events });
    expect(receipt).toEqual({ type: 'exported', sessionId, messageId });
    expect(runtime.run).not.toHaveBeenCalled();
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});
