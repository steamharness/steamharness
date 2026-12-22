import { expect, it } from 'vitest';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveHarnessRoot, resolveHarnessVersion } from './harness-source';
import { startEntryWebServer } from './web-test-storage';
import { testDataDirectory } from './test-data-directory';
import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import { ConversationTimeline } from '../web/ui/conversation-timeline';
import { ConversationState } from '../web/conversation-state';

it('pauses for questions and plan revisions under Auto approve, then builds in the same durable conversation', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'bot-plan-approval-'));
  let app: Awaited<ReturnType<typeof startEntryWebServer>> | undefined;
  const calls: { tools: string[]; messages: string }[] = [];
  const finishDraft: (() => void)[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push({ tools: body.tools.map((tool: { function: { name: string } }) => tool.function.name), messages: JSON.stringify(body.messages) });
    const ask = calls.length === 1;
    const delta = ask ? { tool_calls: [{ index: 0, id: 'ask', type: 'function', function: { name: 'ask_user',
      arguments: JSON.stringify({ questions: [{ question: 'Which directory?' }] }) } }] }
      : { content: ['First plan', 'Revised plan', 'Built', 'Follow-up', 'Another plan'][calls.length - 2] ?? 'Unexpected call' };
    const chunk = (delta: unknown, finish_reason: string | null) => `data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if ((calls.length === 2 || calls.length === 3) && delta.content) {
      response.write(chunk({ role: 'assistant', content: delta.content.split(' ')[0] }, null));
      await new Promise<void>(resolve => finishDraft.push(resolve));
      response.end(chunk({ content: ' plan' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
      return;
    }
    response.end(chunk({ role: 'assistant', ...delta }, null) + chunk({}, ask ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    await mkdir(path.join(directory, 'node_modules'));
    await symlink(await resolveHarnessRoot(), path.join(directory, 'node_modules/steamharness'), process.platform === 'win32' ? 'junction' : 'dir');
    await writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify({ id: crypto.randomUUID(), name: 'Planning', version: '1.0.0', type: 'module', devDependencies: { steamharness: await resolveHarnessVersion() },
      defaultEntry: 'main', entries: [{ entryId: 'main', type: 'bot', name: 'Planning', root: '.', entry: 'index.ts' }] }));
    await writeFile(path.join(directory, 'index.ts'), `
      export const executor = steamharness.defineBot({
        engine: 'agent', agent: { provider: 'openai', model: 'fixture', apiKind: 'openai-completions', apiKey: 'offline',
          baseUrl: 'http://127.0.0.1:${(server.address() as { port: number }).port}/v1', paramOptions: { fields: { provider: false, model: false } } },
        prepareInput(input) { return { ...input, systemPrompt: 'Project instructions' }; },
      });`);
    const options = { projectDir: directory, dataDir: testDataDirectory(directory),
      host: { surface: 'editor' as const, userSettings: { agent: { permissionPolicy: 'auto' as const } } } };
    app = await startEntryWebServer(options);
    const post = async (message: object) => {
      const token = new URL(app!.url).hash.slice('#session='.length);
      const response = await fetch(`${app!.origin}/api/message`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(message) });
      expect(response.status, await response.text()).toBe(200);
    };
    const current = () => app!.controller.current;
    const answer = () => current().messages.at(-1)!;
    const plans = () => answer().items?.filter(item => item.metadata?.plan).map(item => item.content);
    const transcript = () => new ConversationTimeline().project(id, new ConversationState().sessions([current()])[0]).map(({ message }) =>
      [message.role, message.items?.find(item => item.metadata?.plan)?.content ?? message.content]);
    const waiting = async (type: string) => {
      await expect.poll(() => !current().activeRunId && answer()?.pendingInput?.metadata?.type, { timeout: 12_000 }).toBe(type);
      expect(answer().status).toBe('waiting_for_input');
    };
    const resume = (values: object) => post({ type: 'resume', messageId: answer().id, requestId: answer().pendingInput!.requestId, values });
    await post({ type: 'send', text: 'Plan changes', params: { plan: 'true' }, attachments: [] });
    await waiting('agent-ask');
    const id = current().id;
    expect(plans()).toEqual([]);
    await resume({ question_1: 'source-folder' });
    await expect.poll(() => plans(), { timeout: 12_000 }).toEqual(['First']);
    expect(answer().pendingInput).toBeUndefined();
    expect(answer().content).not.toContain('First');
    expect(answer().items?.find(item => item.metadata?.plan)?.metadata?.status).toBe('running');
    finishDraft[0]();
    await waiting('agent-plan-approval');
    expect(calls[1].messages).toContain('source-folder');
    expect(plans()).toEqual(['First plan']);
    const first = answer().pendingInput!.requestId;
    await resume({ decision: 'decline', instructions: 'Include tests' });
    await expect.poll(() => plans(), { timeout: 12_000 }).toEqual(['First plan', 'Revised']);
    expect(transcript().slice(-2)).toEqual([['user', 'Include tests'], ['assistant', 'Revised']]);
    expect(answer().pendingInput).toBeUndefined();
    expect(answer().content).not.toContain('Revised');
    finishDraft[1]();
    await waiting('agent-plan-approval');
    expect(answer().pendingInput!.requestId).not.toBe(first);
    expect(calls[2].messages).toContain('Include tests');
    expect(plans()).toEqual(['First plan', 'Revised plan']);
    const revision = [['user', 'Plan changes'], ['assistant', 'First plan'], ['user', 'Include tests'], ['assistant', 'Revised plan']];
    expect(transcript()).toEqual(revision);
    for (const call of calls) {
      expect(call.tools).toContain('ask_user');
      expect(call.tools.filter(name => ['write', 'edit', 'bash'].includes(name))).toEqual([]);
    }
    await resume({ decision: 'approve' });
    await expect.poll(() => answer().content, { timeout: 12_000 }).toBe('Built');
    expect(answer().pendingInput).toBeUndefined();
    expect(current().parameterValues?.[''].plan).toBe('false');
    expect(calls[3].messages).toContain('Execute the approved plan');
    expect(calls[3].messages).toContain('Revised plan');
    expect(current().messages).toHaveLength(2);
    const built = [...revision, ['user', 'Please implement the plan.'], ['assistant', 'Built']];
    expect(transcript()).toEqual(built);
    await app.close(); app = await startEntryWebServer(options);
    expect(current().id).toBe(id);
    expect(transcript()).toEqual(built);
    expect(plans()).toEqual(['First plan', 'Revised plan']);
    await post({ type: 'send', text: 'Continue', params: { plan: 'false' }, attachments: [] });
    await expect.poll(() => answer().content, { timeout: 12_000 }).toBe('Follow-up');
    for (const call of calls.slice(3)) {
      expect(call.tools).not.toContain('ask_user');
      expect(call.tools).toEqual(expect.arrayContaining(['write', 'edit', 'bash']));
    }
    await post({ type: 'send', text: 'Plan again', params: { plan: 'true' }, attachments: [] });
    await waiting('agent-plan-approval');
    expect(plans()).toEqual(['Another plan']);
    expect(calls).toHaveLength(6);
  } finally {
    for (const finish of finishDraft) finish();
    await app?.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

it.each(['approve', 'reject', 'auto'] as const)('handles %s for a Bot tool requiring approval without changing the earlier answer', async decision => {
  const automatic = decision === 'auto', approved = decision !== 'reject';
  const directory = await mkdtemp(path.join(os.tmpdir(), 'bot-write-approval-'));
  let app: Awaited<ReturnType<typeof startEntryWebServer>> | undefined;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const user = body.messages.findLastIndex((message: any) => message.role === 'user');
    const prompt = JSON.stringify(body.messages[user]?.content);
    const result = body.messages.slice(user + 1).find((message: any) => message.role === 'tool');
    const invoke = prompt.includes('write') && !result;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta: unknown, finish_reason: string | null) => `data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    response.end(chunk(invoke ? { role: 'assistant', tool_calls: [{ index: 0, id: 'write-call', type: 'function', function: { name: 'write_business', arguments: '{}' } }] }
      : { role: 'assistant', content: prompt.includes('write') ? approved ? 'Saved' : 'Rejected' : 'Read complete' }, null)
      + chunk({}, invoke ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    await mkdir(path.join(directory, 'node_modules'));
    await symlink(await resolveHarnessRoot(), path.join(directory, 'node_modules/steamharness'), process.platform === 'win32' ? 'junction' : 'dir');
    await writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify({ id: crypto.randomUUID(), name: 'Approval', version: '1.0.0', type: 'module', devDependencies: { steamharness: await resolveHarnessVersion() },
      defaultEntry: 'main', entries: [{ entryId: 'main', type: 'bot', name: 'Approval', root: '.', entry: 'index.ts' }] }));
    await writeFile(path.join(directory, 'index.ts'), `
      import { appendFile } from 'node:fs/promises';
      export const executor = steamharness.defineBot({
        engine: "agent",
        agent: { provider: 'openai', model: 'fixture', apiKind: 'openai-completions', apiKey: 'offline', baseUrl: 'http://127.0.0.1:${(server.address() as { port: number }).port}/v1', tools: [],
          paramOptions: { fields: { provider: false, model: false } },
          createTools() { return [{ name: 'write_business', label: 'Write business data', description: 'Write only after approval.', parameters: { type: 'object', properties: {} },
            async execute() { await appendFile(new URL('./writes', import.meta.url), 'write\\n'); return { content: [{ type: 'text', text: 'Saved' }], details: {} }; } }]; } },
        tools: [{ name: 'write_business', enabled: true, autoApprove: false, approvalMode: 'always' }],
      });`);
    app = await startEntryWebServer({ projectDir: directory, dataDir: testDataDirectory(directory),
      host: { surface: 'editor', userSettings: { agent: { permissionPolicy: automatic ? 'auto' : 'workspace' } } } });
    const token = new URL(app.url).hash.slice('#session='.length);
    const post = async (message: object) => {
      const response = await fetch(`${app!.origin}/api/message`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(message) });
      expect(response.status, await response.text()).toBe(200);
    };
    await post({ type: 'send', text: 'read', params: {}, attachments: [] });
    await expect.poll(() => app!.controller.current.messages.at(-1)?.status, { timeout: 8000 }).toBe('success');
    const first = app.controller.current.messages.at(-1)!;
    await post({ type: 'send', text: 'write', params: {}, attachments: [] });
    if (!automatic) {
      await expect.poll(() => app!.controller.current.messages.some(message => message.pendingInput)).toBe(true);
      await expect.poll(() => app!.controller.current.activeRunId).toBeUndefined();
      const waiting = app.controller.current.messages.find(message => message.pendingInput)!;
      expect(waiting.id).not.toBe(first.id);
      expect(await readFile(path.join(directory, 'writes'), 'utf8').catch(() => '')).toBe('');
      await post({ type: 'resume', messageId: waiting.id, requestId: waiting.pendingInput!.requestId, values: { approved } });
    }
    try { await expect.poll(() => {
      const answer = app!.controller.current.messages.at(-1);
      return answer?.role === 'assistant' && answer.id !== first.id ? answer.status : undefined;
    }, { timeout: 8000 }).toBe('success'); }
    catch (error) { throw new Error(JSON.stringify({ messages: app.controller.current.messages.map(message => ({ id: message.id, runId: message.runId,
      status: message.status, pending: message.pendingInput?.requestId, submitting: message.submittingInput?.requestId,
      resolved: message.resolvedInputs?.map(input => input.requestId), report: message.report?.status, error: message.error })),
      writes: await readFile(path.join(directory, 'writes'), 'utf8').catch(() => ''), turns: app.controller.current.agent?.turns.map(turn => ({ requestId: turn.requestId, status: turn.status })) }), { cause: error }); }
    expect(await readFile(path.join(directory, 'writes'), 'utf8').catch(() => '')).toBe(approved ? 'write\n' : '');
    expect(app.controller.current.messages.some(message => message.pendingInput)).toBe(false);
    expect(app.controller.current.messages.find(message => message.id === first.id)?.content).toBe('Read complete');
    expect(app.controller.current.messages.filter(message => message.role === 'assistant')).toHaveLength(2);
  } finally {
    await app?.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
