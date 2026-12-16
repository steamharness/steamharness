import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { emptyRuntimeRecord } from '../runtime-storage/history';
import { createLocalRuntimePersistence } from '../runtime-storage/local';
import { applyBotBindings } from '../agent/bot-bindings';
import { withBotRequest, withBotToolCall } from '../agent/bot-lifecycle';
import { botSettingsTools } from '../agent/bot-settings';
import { createBotCredentialUseTool } from '../agent/bot-credential';
import type { NodeContext } from '../types/context';
import type { BotCredentialUse } from '../types/bot-credential-use';

const bot = { projectId: 'project', entryId: 'bot' };
const command: BotCredentialUse = { connector: 'host', operation: 'command.run', args: { program: 'report', argv: ['build'] } };

test('stored defaults, overrides and bindings survive reopening and stay within the host instance and entry', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bot-settings-'));
  let db = createLocalRuntimePersistence({ directory });
  const clone = createLocalRuntimePersistence({ directory: path.join(directory, 'clone') });
  t.after(async () => { await db.close(); await clone.close(); await rm(directory, { recursive: true, force: true }); });
  const first = db.botSettings!(bot, 'first');
  for (const [name, value] of Object.entries({ 'report.columns': ['count', 'date'], 'deploy.region': 'east', 'other': { empty: null, active: false } })) {
    first.manage('variables', { action: 'set', name, definition: { value } });
  }
  first.manage('variables', { action: 'set', name: 'deploy.region', definition: { value: 'west' }, scope: 'conversation' });
  first.manage('bindings', { action: 'set', name: 'report', definition: { operation: 'command.run', target: 'report', argvPrefix: ['build'], environment: { REGION: 'deploy.region' } } });
  await db.close(); db = createLocalRuntimePersistence({ directory });
  const own = db.botSettings!(bot, 'first'), other = db.botSettings!(bot, 'second');
  assert.deepEqual(own.manage('variables', { action: 'get', name: 'report.columns' }).entry?.definition, { value: ['count', 'date'] });
  assert.deepEqual(applyBotBindings(command, own).args.publicEnv, { REGION: 'west' });
  assert.deepEqual(applyBotBindings(command, other).args.publicEnv, { REGION: 'east' });
  own.manage('bindings', { action: 'set', name: 'flags', definition: { operation: 'command.run', target: 'report', flags: { '--region': 'deploy.region' } } });
  assert.deepEqual(applyBotBindings({ ...command, args: { ...command.args, argv: ['build', '--', 'input'] } }, own).args.argv, ['build', '--region=west', '--', 'input']);
  assert.deepEqual(applyBotBindings({ ...command, args: { ...command.args, argv: ['build', '--region', 'central'] } }, own).args.argv, ['build', '--region', 'central']);
  assert.deepEqual(applyBotBindings({ ...command, args: { ...command.args, publicEnv: { REGION: 'explicit' } } }, own).args.publicEnv, { REGION: 'explicit' });
  const revision = own.manage('variables', { action: 'get', name: 'deploy.region' }).entry!.revision;
  own.manage('variables', { action: 'delete', name: 'deploy.region', scope: 'conversation', expectedRevision: revision });
  assert.deepEqual(applyBotBindings(command, own).args.publicEnv, { REGION: 'east' });
  assert.throws(() => own.manage('variables', { action: 'set', scope: 'conversation', name: 'deploy.region', expectedRevision: revision, definition: { value: 'stale' } }));
  for (const store of [clone.botSettings!(bot), db.botSettings!({ ...bot, entryId: 'other' })]) assert.deepEqual(store.manage('variables', { action: 'list' }).entries, []);
  assert.throws(() => own.manage('variables', { action: 'list', conversationId: 'second' }));
  assert.throws(() => db.botSettings!(bot).manage('bindings', { action: 'list', scope: 'conversation' }));
  own.manage('variables', { action: 'delete', name: 'deploy.region' });
  assert.throws(() => applyBotBindings(command, own), /missing/);
});

test('both Bot tools use the host conversation and resolve public descriptors before requesting approval', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bot-settings-tools-'));
  const db = createLocalRuntimePersistence({ directory, allowBotSettings: true });
  t.after(async () => { await db.close(); await rm(directory, { recursive: true, force: true }); });
  const uses: BotCredentialUse[] = [];
  const context = { ...bot, metadata: { runtimePersistence: db }, conversation: { conversationId: 'one' }, userInput: {
    credentialUseOperations: [{ id: 'https.get-json', description: 'Read API' }, { id: 'fixture.inspect', description: 'Inspect fixture' }], waitForCredentialUse: async ({ credentialUse }: { credentialUse: BotCredentialUse }) => { uses.push(credentialUse); return { status: 'ok', data: {} }; },
  } } as unknown as NodeContext;
  const [vars, bindings] = botSettingsTools(context, false);
  for (const tool of [vars, bindings]) {
    const empty = { name: '', definition: {}, expectedRevision: null };
    const list = tool.prepareArguments!({ ...empty, action: 'list' });
    assert.deepEqual(list, { action: 'list' });
    assert.deepEqual(await tool.execute('list', list), await tool.execute('plain', { action: 'list' }));
    assert.deepEqual(tool.prepareArguments!({ ...empty, action: 'get', name: 'test' }), { action: 'get', name: 'test' });
    const write = { action: 'set', name: 'test', definition: { value: null }, expectedRevision: null };
    assert.deepEqual(tool.prepareArguments!(write), write);
  }
  const ref = { alias: 'work', kind: 'structured', field: 'Token' };
  await vars.execute('1', { action: 'set', name: 'identity', definition: { credential: ref } });
  await bindings.execute('2', { action: 'set', name: 'service', definition: { operation: 'https.get-json', target: 'https://reports.test', credential: 'identity' } });
  const use = createBotCredentialUseTool(context)!;
  const input = { connector: 'host', operation: 'https.get-json', args: { url: 'https://reports.test/list' } };
  await use.execute('3', input);
  assert.deepEqual(uses[0], { ...input, name: 'work', args: { ...input.args, auth: { kind: 'structured', scheme: 'bearer', field: 'Token' } } });
  for (const other of [{ ...input, name: 'personal' }, { ...input, binding: 'service', args: { url: 'https://other.test/list' } }, { ...input, name: 'work', args: { url: 'https://other.test/list' } }]) await assert.rejects(use.execute('4', other), /conflict/);
  assert.equal(uses.length, 1);
  await assert.rejects(botSettingsTools(context, true)[0].execute('5', { action: 'delete', name: 'identity' }), /read-only/);
  await assert.rejects(vars.execute('6', { action: 'set', name: 'forged', definition: { credential: { ...ref, value: 'not-a-reference' } } }));
  await vars.execute('7', { action: 'set', name: 'columns', definition: { value: ['count', 'date'] } });
  await bindings.execute('8', { action: 'set', name: 'custom', definition: { operation: 'fixture.inspect', target: 'report', parameters: { select: 'columns' } } });
  await use.execute('9', { connector: 'host', operation: 'fixture.inspect', args: { target: 'report' } });
  assert.deepEqual(uses[1].args.select, ['count', 'date']);
});


test('shared child calls isolate overrides and each queued turn checks its current permissions', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bot-settings-scope-'));
  const db = createLocalRuntimePersistence({ directory, allowBotSettings: true });
  t.after(async () => { await db.close(); await rm(directory, { recursive: true, force: true }); });
  const context = { ...bot, metadata: { runtimePersistence: db }, conversation: { conversationId: 'parent' } } as unknown as NodeContext;
  const [vars] = botSettingsTools(context, false, async id => id === 'restricted');
  const get = () => vars.execute('read', { action: 'get', name: 'region' });
  const put = (value: string, scope: string) => vars.execute('write', { action: 'set', name: 'region', definition: { value }, scope });
  await put('default', 'bot'); await put('parent only', 'conversation');
  const child = await withBotToolCall('child-read', get, 42);
  assert.match(JSON.stringify(child.content), /default/);
  assert.doesNotMatch(JSON.stringify(child.content), /parent only/);
  await withBotToolCall('child-write', () => put('child value', 'conversation'), 42);
  assert.match(JSON.stringify((await withBotToolCall('child-read', get, 42)).content), /child value/);
  assert.match(JSON.stringify((await withBotToolCall('sibling-read', get, 43)).content), /default/);
  await assert.rejects(withBotRequest('restricted', () => put('readonly edit', 'bot')), /read-only/);
  assert.match(JSON.stringify((await get()).content), /parent only/);
});


test('isolating a fork carries only its own settings; deleting a view or its host purges the matching overrides', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bot-settings-history-'));
  const db = createLocalRuntimePersistence({ directory, botScope: bot });
  t.after(async () => { await db.close(); await rm(directory, { recursive: true, force: true }); });
  const root = db.botSettings!(bot, 'owner');
  const put = (store: typeof root, value: string, scope = 'conversation') => store.manage('variables', { action: 'set', name: 'test', definition: { value }, scope });
  const get = (store: typeof root) => store.manage('variables', { action: 'get', name: 'test' }).entry?.definition;
  put(root, 'default', 'bot'); put(root, 'owner'); put(root.forChild!(12), 'fork'); put(root.forChild!(13), 'sibling'); put(root.forChild!(14), 'surviving child');
  const lease = await db.acquire('owner');
  const record = await lease.write(emptyRuntimeRecord('conversation', 'owner'));
  const child = (key: string, id: number) => lease.write({ ...emptyRuntimeRecord('conversation', key, 'owner'), state: { agentOwnerId: 'owner', agentConversationId: id } });
  const fork = await child('fork-view', 12), sibling = await child('sibling-view', 13);
  const independent = await db.acquire('fork-view');
  await independent.write({ ...fork, scope: 'fork-view', state: {} }); await independent.close();
  assert.deepEqual(get(db.botSettings!(bot, 'fork-view')), { value: 'fork' }); assert.deepEqual(get(root.forChild!(12)), { value: 'default' });
  await lease.delete(sibling); assert.deepEqual(get(root.forChild!(13)), { value: 'default' }); assert.deepEqual(get(root), { value: 'owner' });
  await lease.delete(record); await lease.close();
  assert.deepEqual(get(root.forChild!(14)), { value: 'default' }); assert.deepEqual(get(db.botSettings!(bot, 'fork-view')), { value: 'fork' });
});
