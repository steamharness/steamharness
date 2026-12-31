import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createUserModelCatalogProvider } from '../extensions/studio-workstation/src/services/user-model-catalog.ts';
import { verifyAssistantReasoning } from '../scripts/release/desktop.mjs';
import inventory from '../config/capabilities.json' with { type: 'json' };
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const compiled = await build({ entryPoints: ['extensions/studio-workstation/src/user-models.ts'], bundle: true, platform: 'node', format: 'cjs', write: false });
const module = { exports: {} };
runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports, require: createRequire(import.meta.url), structuredClone, URL, AbortController, crypto: globalThis.crypto, TextEncoder, Error, Date });
const { UserModels, USER_MODELS_SECRET } = module.exports;
const compiledLock = await build({ entryPoints: ['extensions/studio-workstation/src/user-models-node.ts'], bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false });
const lockModule = { exports: {} };
const require = createRequire(import.meta.url);
runInNewContext(compiledLock.outputFiles[0].text, { module: lockModule, exports: lockModule.exports, require: id => id === 'vscode' ? {} : require(id) });
const { withUserModelWriteLock } = lockModule.exports;
const third = { id: 'custom', name: 'Custom', model: 'model-one', source: 'third-party', apiKind: 'openai-responses', baseUrl: 'https://example.test/v1', apiKey: 'test-only-user-model-key' };
const system = { id: 'system', name: 'Subscribed', model: 'model-two', source: 'system', credentialId: 'subscription-one' };
const signal = () => new AbortController().signal;
function fixture() {
  const values = new Map(); let notifications = 0, writes = 0;
  const secrets = { get: async key => values.get(key), store: async (key, value) => { writes++; values.set(key, value); } };
  const store = new UserModels(secrets, () => { notifications++; });
  const update = data => store.update({ revision: store.state().revision, ...data }, signal());
  return { store, values, update, notifications: () => notifications, writes: () => writes };
}

test('user model secrets persist across workspaces without entering webview state; no-op edits are deduplicated', async () => {
  const f = fixture(); await f.store.reload();
  assert.equal(f.store.state().systemAvailable, false);
  await f.update({ action: 'save', model: third });
  assert.equal(f.store.models()[0].apiKey, third.apiKey);
  assert.ok(!JSON.stringify(f.store.state()).includes(third.apiKey));
  assert.equal(f.store.state().entries[0].hasApiKey, true);
  const state = f.store.state(); state.entries[0].name = 'mutable';
  assert.equal(f.store.models()[0].name, third.name);
  await f.update({ action: 'save', model: { ...third, apiKey: '' } });
  assert.equal(f.writes(), 1);
  const other = new UserModels({ get: async key => f.values.get(key) }, () => {}); await other.reload();
  assert.equal(other.models()[0].apiKey, third.apiKey);
  await f.update({ action: 'save', model: { ...third, id: 'second' } });
  await f.update({ action: 'default', id: 'second' });
  assert.equal(f.store.models()[0].id, 'second');
  await f.update({ action: 'delete', id: 'second' });
  assert.equal(f.store.models()[0].id, third.id);
  await assert.rejects(f.store.update({ revision: 0, action: 'delete', id: third.id }, signal()), /another window/);
  await assert.rejects(f.update({ action: 'save', model: { ...third, id: 'new', apiKey: '' } }), /invalid/);
  f.store.dispose(); other.dispose();
});

const catalog = (models = [{ id: system.model, name: 'Subscribed model' }]) => ({ entries: [{ id: system.credentialId, name: 'My account', models }] });

test('switching accounts never publishes a successful empty catalogue before the first read', async t => {
  const snapshots = [];
  const store = new UserModels({ get: async () => undefined }, () => snapshots.push(store.state()));
  t.after(() => store.dispose());
  store.registerCatalogProvider({ load: async () => catalog() });
  await store.refreshCatalog();
  assert.equal(store.state().entries.length, 1);
  snapshots.length = 0;
  store.setConnection({ serverUrl: 'https://server.test', accessToken: 'another' });
  assert.ok(snapshots.length > 0);
  assert.ok(snapshots.every(state => state.catalogLoading && !state.entries.length));
  await store.refreshCatalog();
  assert.equal(store.state().catalogLoading, false);
  assert.equal(store.state().entries.length, 1);
});

test('custom model attributes survive reload and imports only fill a local draft', async t => {
  const f = fixture(); t.after(() => f.store.dispose());
  let reply;
  f.store.registerCatalogProvider({ load: async () => catalog(), loadAttributes: async id => {
    assert.equal(id, third.model);
    return new Promise(resolve => { reply = resolve; });
  } });
  f.store.setConnection({ serverUrl: 'https://server.test', accessToken: 'test-account' });
  assert.equal(f.store.state().canImportAttributes, true);
  const importing = f.store.importAttributes(third.model, signal());
  reply({ name: 'System display name', contextWindow: 100000, toolCalling: false });
  const imported = await importing;
  assert.equal(f.writes(), 0);

  const { name, ...attributes } = imported;
  await f.update({ action: 'save', model: { ...third, name }, attributes: { ...attributes, maxTokens: 8192 } });
  await f.store.reload();
  assert.deepEqual(f.store.state().customModelAttributes.custom, { contextWindow: 100000, maxTokens: 8192, toolCalling: false });
  assert.equal(f.store.models().find(entry => entry.id === third.id).apiKey, third.apiKey);
  assert.equal(f.store.models().find(entry => entry.id === third.id).name, name);
  assert.ok(!JSON.stringify(f.store.state()).includes(third.apiKey));

  const stale = f.store.importAttributes(third.model, signal());
  f.store.setConnection({ serverUrl: 'https://server.test', accessToken: 'another-account' });
  reply({ contextWindow: 9 });
  await assert.rejects(stale, /catalogue changed/);
  await f.update({ action: 'delete', id: third.id });
  assert.equal(f.store.attributes(), undefined);
});

test('settings loads plans on demand only for a confirmed empty account catalogue', async t => {
  const f = fixture(); t.after(() => f.store.dispose());
  const url = 'https://server.test/settings/ai#ai-group-subscriptions';
  const offers = [{ name: 'Plan', price: 'CN¥20.00 / 30 days', url: 'https://server.test/settings/ai#ai-subscription-1' }];
  let response = catalog(), failModels = false, modelLoads = 0; const requests = [];
  f.store.registerCatalogProvider({ load: async () => { ++modelLoads; if (failModels) throw new Error('Model catalogue offline'); return response; },
    loadPlans: signal => new Promise((resolve, reject) => requests.push({ signal, resolve, reject })) });
  f.store.setConnection({ serverUrl: 'https://server.test', accessToken: 'test-account-one' });
  await f.store.refreshCatalog();
  assert.equal(f.store.refreshPlans(), undefined);
  response = { entries: [] }; await f.store.refreshCatalog();
  assert.equal(requests.length, 0, 'Model refresh alone does not request plans');
  const loading = f.store.refreshPlans();
  assert.equal(f.store.refreshPlans(), undefined, 'Concurrent reads are deduplicated');
  await Promise.resolve();
  assert.equal(f.store.state().plans.loading, true);
  assert.deepEqual((await f.store.catalog(signal())).entries, [], 'A slow plan request does not block model reads');
  requests[0].resolve({ url, offers }); await loading;
  const published = f.store.state().plans.catalog;
  assert.deepEqual(published.offers, offers);
  published.offers[0].name = 'Changed';
  assert.deepEqual(f.store.state().plans.catalog.offers, offers);
  assert.equal(f.store.refreshPlans(), undefined, 'Reopening settings reuses a recent result');
  await f.store.refreshCatalog(true);
  const retry = f.store.refreshPlans(); await Promise.resolve();
  assert.deepEqual(f.store.state().plans.catalog.offers, offers, 'Refreshing retains the visible plans until the new result arrives');
  requests[1].reject(new Error('private error body')); await retry;
  assert.equal(f.store.state().plans.failed, true);
  assert.deepEqual(f.store.state().plans.catalog.offers, offers, 'A failed refresh preserves the last successful plans');
  assert.equal(f.store.state().catalogError, undefined);
  assert.equal(f.store.refreshPlans(), undefined, 'A failed refresh is not retried repeatedly by publishing settings');
  const calls = modelLoads;
  const recovery = f.store.refreshPlans(true); await Promise.resolve();
  assert.equal(modelLoads, calls, 'Retrying plans does not reload the model catalogue');
  requests[2].resolve({ url, offers }); await recovery;
  assert.equal(f.store.state().plans.failed, false);
  failModels = true;
  await assert.rejects(f.store.refreshCatalog(), /offline/);
  assert.equal(f.store.state().plans, undefined, 'A model catalogue failure never becomes a plan recommendation');
  assert.equal(f.store.refreshPlans(true), undefined);
  failModels = false;
  await f.store.refreshCatalog();
  const stale = f.store.refreshPlans(); await Promise.resolve();
  f.store.setConnection(undefined);
  assert.equal(requests[3].signal.aborted, true);
  requests[3].resolve({ url, offers }); await stale;
  assert.equal(f.store.state().plans, undefined, 'An in-flight result cannot cross sign-out');
  assert.equal(f.store.refreshPlans(), undefined);
});

test('runtime catalogue reads reuse recent snapshots, expire and preserve explicit refresh', async t => {
  const f = fixture(); t.after(() => f.store.dispose());
  let calls = 0, now = Date.now(); t.mock.method(Date, 'now', () => now);
  f.store.registerCatalogProvider({ load: async () => { calls++; return catalog(); } });
  await f.store.refreshCatalog();
  const first = await f.store.catalog(signal()); first.entries.length = 0;
  assert.equal((await f.store.catalog(signal())).entries.length, 1); assert.equal(calls, 1);
  now += 30_001; await Promise.all([f.store.catalog(signal()), f.store.catalog(signal())]); assert.equal(calls, 2);
  await f.store.refreshCatalog(); assert.equal(calls, 3);
});

test('cancelling a runtime catalogue wait does not abort a shared settings refresh', async t => {
  const f = fixture(); t.after(() => f.store.dispose());
  let finish, upstreamSignal;
  f.store.registerCatalogProvider({ load: signal => { upstreamSignal = signal; return new Promise(resolve => { finish = resolve; }); } });
  const controller = new AbortController();
  const cancelled = f.store.catalog(controller.signal), other = f.store.catalog(signal());
  controller.abort(); await assert.rejects(cancelled, /changed/); assert.equal(upstreamSignal.aborted, false);
  finish(catalog()); assert.equal((await other).entries.length, 1);
});

test('all built-in models load without saving and only the default reference is persisted', async () => {
  const f = fixture();
  await assert.rejects(f.update({ action: 'save', model: system }), /managed/);
  const list = catalog(Array.from({ length: 130 }, (_, index) => ({ id: `model-${index}`, name: `Model ${index}` })));
  const registration = f.store.registerCatalogProvider({ load: async () => list });
  await f.store.refreshCatalog();
  assert.equal(f.store.models().length, 130);
  assert.equal(f.writes(), 0, 'The account catalogue does not enter SecretStorage');
  const selected = f.store.models()[120];
  assert.equal(f.store.state().providerNames[selected.id], 'My account');
  await assert.rejects(f.update({ action: 'delete', id: selected.id }), /managed/);
  await assert.rejects(f.update({ action: 'save', model: { ...third, id: selected.id } }), /valid model/);
  await f.update({ action: 'default', id: selected.id });
  assert.equal(f.store.models()[0].id, selected.id);
  assert.deepEqual(JSON.parse(f.values.get(USER_MODELS_SECRET)).models, []);
  await f.store.refreshCatalog();
  assert.equal(f.store.models()[0].id, selected.id, 'Refresh preserves a stable default reference');
  const other = new UserModels({ get: async key => f.values.get(key) }, () => {});
  await other.reload(); other.registerCatalogProvider({ load: async () => list }); await other.refreshCatalog();
  assert.equal(other.models()[0].id, selected.id);
  await f.update({ action: 'save', model: third });
  await f.update({ action: 'default', id: third.id });
  assert.equal(f.store.models()[0].id, third.id);
  await f.update({ action: 'delete', id: third.id });
  assert.equal(f.store.models()[0].source, 'system');
  registration.dispose(); assert.equal(f.store.models().length, 0);
  f.store.dispose(); other.dispose();
});

test('Studio exposes Claude 5.6 models only from the active account catalogue', async t => {
  const ids = inventory.botReasoning.anthropicAdaptiveThinking;
  assert.deepEqual(ids, ['claude-sonnet-5-6', 'claude-opus-5-6']);
  const f = fixture();
  t.after(() => f.store.dispose());
  const connection = { serverUrl: 'https://example.test', accessToken: 'account-token' };
  const credentials = ids.map((id, index) => {
    const name = index === 0 ? 'Claude Sonnet 5.6' : 'Claude Opus 5.6';
    return { id: 'model:' + id, name, providerType: 'anthropic', models: [id], credentialToken: 'private-grant',
      modelDetails: [{ id, name, contextWindow: 1_000_000, maxTokens: 128_000,
        capabilities: { vision: true, reasoning: true, toolCalling: true, webSearch: false } }] };
  });
  f.store.registerCatalogProvider(createUserModelCatalogProvider({ getAiConnection: () => connection }, 'en',
    async () => Response.json({ errCode: 0, data: { credentials } })));
  await f.store.refreshCatalog();
  for (const { id, name, models } of credentials) {
    const entry = f.store.models().find(model => model.credentialId === id);
    assert.equal(entry.model, models[0]);
    assert.equal(entry.name, name);
    assert.equal(f.store.state().modelDetails[entry.id].contextWindow, 1_000_000);
    assert.equal(f.store.state().modelDetails[entry.id].capabilities.toolCalling, true);
  }
  assert.doesNotMatch(JSON.stringify(f.store.state()), /account-token|private-grant/);
  credentials.length = 0;
  await f.store.refreshCatalog();
  assert.deepEqual(f.store.models(), []);
});

test('Windows and macOS workbench verification requires the Persistent option without changing the default', () => {
  const field = { name: 'effort', flag: '--effort', defaultValue: 'high', options: ['max', 'persistent'].map(value => ({ value })) };
  verifyAssistantReasoning(inventory, { params: [field] });
  assert.throws(() => verifyAssistantReasoning(inventory, { params: [{ ...field, defaultValue: 'persistent' }] }), /reasoning/);
  field.options.pop();
  assert.throws(() => verifyAssistantReasoning(inventory, { params: [field] }), /reasoning/);
});

test('the system catalogue never infers hosted clock support from a model name or fixed efforts', async () => {
  const id = 'gpt-6.3-astra';
  for (const [persistent, expected, providerType = 'openai-responses', reasoning = true] of [
    [undefined, null], [null, null], ['persistent', 'persistent'], ['codex', 'codex'], ['invalid', null],
    ['persistent', null, 'anthropic'], ['persistent', null, 'openai-responses', false],
    ['codex', null, 'anthropic'], ['codex', null, 'openai-responses', false],
  ]) {
    const provider = createUserModelCatalogProvider({ getAiConnection: () => ({ serverUrl: 'https://example.test', accessToken: 'private' }) },
      'en', async () => Response.json({ errCode: 0, data: { credentials: [{ id: 'plan', name: 'Plan', providerType, models: [id],
        modelDetails: [{ id, reasoning, thinkingLevelMap: { max: 'max', persistent } }] }] } }));
    const result = await provider.load(signal());
    assert.equal(result.entries[0].models[0].details.persistent, expected);
    assert.doesNotMatch(JSON.stringify(result), /private|thinkingLevelMap/);
  }
  const cost = {
    input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 3.125,
    longContext: { threshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  };
  const details = { id, name: 'GPT-6.3 Astra', reasoning: true, cost };
  const pricedProvider = createUserModelCatalogProvider({ getAiConnection: () => ({ serverUrl: 'https://example.test', accessToken: 'private' }) },
    'en', async () => Response.json({ errCode: 0, data: { credentials: [{ id: 'plan', name: 'Plan', providerType: 'openai-responses', models: [id],
      modelDetails: [details] }], configuredModels: [{ id, details, pricing: { multiplier: 0.5 } }] } }));
  const priced = await pricedProvider.load(signal());
  assert.deepEqual(priced.entries[0].models[0].details.cost, cost);
  assert.deepEqual(priced.configuredModels[0].price, { ...cost, multiplier: 0.5 });
});

test('admin Persistent hints follow the account catalogue without entering editable model attributes', async t => {
  const f = fixture(); t.after(() => f.store.dispose());
  let persistent = null;
  f.store.registerCatalogProvider({ load: async () => catalog([{ id: system.model, name: 'Astra', details: { persistent } }]) });
  await f.store.refreshCatalog();
  const id = f.store.models()[0].id;
  assert.equal(f.store.attributes()[id].thinkingLevelMap.persistent, null);
  persistent = 'persistent';
  await f.store.refreshCatalog();
  assert.equal(f.store.attributes()[id].thinkingLevelMap.persistent, 'persistent');
  assert.equal(f.store.state().customModelAttributes, undefined);
  assert.equal(f.writes(), 0);
});

test('open Bots receive Persistent capability changes even when the model list stays the same', async t => {
  const changes = [];
  const store = new UserModels({ get: async () => undefined }, kind => changes.push(kind));
  t.after(() => store.dispose());
  let details = { persistent: null };
  store.registerCatalogProvider({ load: async () => catalog([{ id: system.model, name: 'Astra', details }]) });
  await store.refreshCatalog();
  const id = store.models()[0].id;
  for (const [next, expected] of [
    [{ persistent: 'persistent' }, 'models'],
    [{ persistent: 'codex' }, 'models'],
    [{ persistent: 'codex', maxTokens: 32000 }, 'display'],
    [{ persistent: 'codex', contextWindow: 128000 }, 'models'],
    [{ persistent: 'codex', contextWindow: 272000, contextWindowOptions: [272000, 1000000] }, 'models'],
    [{ persistent: 'codex', contextWindow: 272000, contextWindowOptions: [272000, 1000000], cost: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 3.125 } }, 'models'],
    [{ persistent: 'codex', contextWindow: 1000000, contextWindowOptions: [272000, 1000000], cost: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 3.125 } }, 'models'],
    [{ persistent: null }, 'models'],
    [{ persistent: 'codex' }, 'models'],
    [{}, 'models'],
    [{}, 'display'],
  ]) {
    changes.length = 0;
    details = next;
    await store.refreshCatalog();
    assert.deepEqual(changes, [expected]);
    assert.equal(store.models()[0].id, id);
    assert.equal(store.attributes()?.[id]?.thinkingLevelMap?.persistent, next.persistent);
    assert.equal(store.attributes()?.[id]?.contextWindow, next.contextWindow);
    const actualCost = store.attributes()?.[id]?.cost;
    assert.deepEqual(actualCost ? { ...actualCost } : undefined, next.cost);
    const actualOptions = store.attributes()?.[id]?.contextWindowOptions;
    assert.deepEqual(actualOptions ? Array.from(actualOptions) : undefined, next.contextWindowOptions);
  }
});

test('refresh is deduplicated, keeps selected models and details on failure, and updates them from the catalogue', async () => {
  const f = fixture(); let calls = 0, fail = false, response = catalog();
  f.store.registerCatalogProvider({ load: async () => { calls++; if (fail) throw new Error('Offline'); return response; } });
  await Promise.all([f.store.refreshCatalog(), f.store.refreshCatalog()]);
  assert.equal(calls, 1);
  const id = f.store.models()[0].id;
  await f.update({ action: 'default', id });
  const details = { capabilities: { reasoning: true }, contextWindow: 128_000, maxTokens: 32_000 };
  response = catalog([{ id: 'another-model', name: 'Second model' }, { id: system.model, name: 'New catalogue name', details }, { id: system.model, name: 'Duplicate' }]);
  await f.store.refreshCatalog();
  assert.equal(f.store.models().length, 2);
  assert.equal(f.store.models()[0].id, id);
  assert.equal(f.store.models()[0].name, 'New catalogue name');
  assert.equal(f.store.models()[0].details, undefined);
  assert.deepEqual(f.store.state().modelDetails[id], details);
  assert.ok(!f.values.get(USER_MODELS_SECRET).includes('contextWindow'));
  fail = true; await assert.rejects(f.store.refreshCatalog(), /Offline/);
  assert.equal(f.store.state().catalogError, 'Offline'); assert.equal(f.store.models().length, 2);
  assert.deepEqual(f.store.state().modelDetails[id], details);
  assert.equal(f.store.state().catalogLoading, false);
  fail = false; response = catalog([]); await f.store.refreshCatalog();
  assert.equal(f.store.models().length, 0); assert.equal(f.store.state().catalogError, undefined);
  assert.equal(Object.keys(f.store.state().modelDetails).length, 0);
  f.store.dispose();
});

test('account switches, sign-out and provider replacement ignore late results and keep custom models', async () => {
  const f = fixture(); await f.update({ action: 'save', model: third });
  const requests = [];
  const registration = f.store.registerCatalogProvider({ load: signal => new Promise(resolve => requests.push({ signal, resolve })) });
  const first = f.store.refreshCatalog();
  f.store.setConnection({ serverUrl: 'https://server.test', accessToken: 'test-account-one' });
  const second = f.store.refreshCatalog();
  requests[1].resolve(catalog([{ id: system.model, name: 'First account model', details: { contextWindow: 1_000_000 } }])); await second;
  assert.equal(f.store.models().length, 2);
  const firstAccountModel = f.store.models().find(model => model.source === 'system');
  assert.equal(f.store.state().modelDetails[firstAccountModel.id].contextWindow, 1_000_000);
  requests[0].resolve(catalog([{ id: 'obsolete', name: 'Obsolete' }])); await assert.rejects(first, /changed/);
  assert.ok(!JSON.stringify(f.store.models()).includes('Obsolete'));
  f.store.setConnection({ serverUrl: 'https://server.test', accessToken: 'test-account-two' });
  assert.equal(f.store.models().length, 1, 'Old account models disappear immediately');
  assert.equal(Object.keys(f.store.state().modelDetails).length, 0);
  assert.equal(f.store.models()[0].id, third.id); assert.equal(requests[0].signal.aborted, true);
  const thirdRequest = f.store.refreshCatalog();
  f.store.setConnection(undefined);
  const signout = f.store.refreshCatalog(); requests[3].resolve({ entries: [], unavailable: true }); await signout;
  requests[2].resolve(catalog()); await assert.rejects(thirdRequest, /changed/);
  assert.equal(f.store.models().length, 1);
  const stale = f.store.refreshCatalog(); registration.dispose();
  f.store.registerCatalogProvider({ load: async () => catalog([{ id: 'replacement', name: 'Replacement' }]) });
  await f.store.refreshCatalog(); requests[4].resolve(catalog()); await assert.rejects(stale, /changed/);
  assert.equal(f.store.models().find(model => model.source === 'system').model, 'replacement');
  assert.ok(!JSON.stringify(f.store.state()).includes('test-account'));
  assert.ok(!f.values.get(USER_MODELS_SECRET).includes('test-account'));
  f.store.dispose();
});

test('legacy system IDs remain usable while names and availability come from the live catalogue', async () => {
  const f = fixture();
  f.values.set(USER_MODELS_SECRET, JSON.stringify({ version: 1, revision: 2, models: [system, third] }));
  await f.store.reload(); assert.deepEqual(f.store.models().map(model => model.id), ['custom']);
  const registration = f.store.registerCatalogProvider({ load: async () => catalog([{ id: system.model, name: 'Subscribed model', details: { maxTokens: 8000 } }]) }); await f.store.refreshCatalog();
  assert.equal(f.store.models()[0].id, system.id); assert.equal(f.store.models()[0].name, 'Subscribed model');
  assert.equal(f.store.state().modelDetails[system.id].maxTokens, 8000);
  await assert.rejects(f.update({ action: 'save', model: system }), /managed/);
  await assert.rejects(f.update({ action: 'save', model: { ...third, id: system.id } }), /managed/);
  registration.dispose(); await f.update({ action: 'save', model: { ...third, name: 'Edited custom' } });
  assert.ok(JSON.parse(f.values.get(USER_MODELS_SECRET)).models.some(model => model.source === 'system'), 'OSS preserves hidden legacy references');
  const abort = new AbortController(); abort.abort();
  await assert.rejects(f.store.update({ revision: f.store.state().revision, action: 'delete', id: third.id }, abort.signal), /cancelled/);
  f.store.dispose();
});

test('legacy account references do not reduce the 100 custom-model allowance', async () => {
  const f = fixture();
  const customs = Array.from({ length: 99 }, (_, index) => ({ ...third, id: `custom-${index}` }));
  f.values.set(USER_MODELS_SECRET, JSON.stringify({ version: 1, revision: 1, models: [system, ...customs] }));
  await f.store.reload();
  await f.update({ action: 'save', model: { ...third, id: 'hundredth' } });
  assert.equal(f.store.models().length, 100);
  await assert.rejects(f.update({ action: 'save', model: { ...third, id: 'too-many' } }), /100 custom/);
  const restored = new UserModels({ get: async key => f.values.get(key) }, () => {}); await restored.reload();
  assert.equal(restored.models().length, 100);
  assert.equal(restored.state().error, undefined);
  f.store.dispose(); restored.dispose();
});

test('simultaneous windows cannot overwrite one revision and locks release after failed writes', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-user-model-lock-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const values = new Map(); let release, entered;
  const storing = new Promise(resolve => { entered = resolve; });
  const paused = new Promise(resolve => { release = resolve; });
  const secrets = { get: async key => values.get(key), store: async (key, value) => {
    entered(); await paused; values.set(key, value);
  } };
  const lock = run => withUserModelWriteLock(directory, run);
  const first = new UserModels(secrets, () => {}, lock), second = new UserModels(secrets, () => {}, lock);
  t.after(() => { first.dispose(); second.dispose(); });
  const save = first.update({ revision: 0, action: 'save', model: third }, signal());
  await storing;
  try {
    await assert.rejects(second.update({ revision: 0, action: 'save', model: { ...third, id: 'other' } }, signal()), /another window/);
  } finally { release(); }
  await save;
  await assert.rejects(second.update({ revision: 0, action: 'save', model: { ...third, id: 'other' } }, signal()), /another window/);
  assert.deepEqual(JSON.parse(values.get(USER_MODELS_SECRET)).models.map(model => model.id), ['custom']);
  await assert.rejects(second.update({ revision: 1, action: 'save', model: { ...third, id: 'other', apiKey: '' } }, signal()), /invalid/);
  await second.update({ revision: 1, action: 'save', model: { ...third, id: 'other' } }, signal());
  assert.deepEqual(JSON.parse(values.get(USER_MODELS_SECRET)).models.map(model => model.id), ['custom', 'other']);
});

test('model write locks exclude another process and release after that host crashes', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-user-model-crash-'));
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const database = new DatabaseSync(process.argv[1]);
    database.exec('BEGIN IMMEDIATE');
    process.send('locked');
    setInterval(() => {}, 1000);
  `, path.join(directory, 'user-models-lock.sqlite')], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
    await rm(directory, { recursive: true, force: true });
  });
  assert.deepEqual(await once(child, 'message'), ['locked', undefined]);
  await assert.rejects(withUserModelWriteLock(directory, async () => assert.fail('Another host owns the lock')), /another window/);
  const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
  assert.equal(await withUserModelWriteLock(directory, async () => 'saved'), 'saved');
});

test('configured models are listed with rates without granting access, including when another model is callable', async t => {
  const f = fixture(); t.after(() => f.store.dispose());
  const configuredModels = [
    { id: system.model, name: 'Subscribed', available: true, source: 'Starter' },
    { id: 'listed', name: 'Listed only', available: false, price: { input: 1, output: 2, cacheRead: 0, cacheWrite: 3, multiplier: 0.5 } },
  ];
  f.store.registerCatalogProvider({
    load: async () => ({...catalog(), configuredModels}),
    loadPlans: async () => ({url:'https://store.test/',offers:[{name:'Starter',price:'¥39',url:'https://store.test/offer'}]}),
  });
  f.store.setConnection({ serverUrl: 'https://server.test', accessToken: 'test-only' });
  await f.store.refreshCatalog();
  await f.store.refreshPlans();
  const state=f.store.state();
  assert.equal(state.configuredModels.length,2);
  assert.equal(state.configuredModels[1].price.input,1);
  assert.equal(state.plans.catalog.offers.length,1);
  assert.equal(f.store.models().length,1);
  assert.equal(f.store.models()[0].model,system.model);
  assert.equal((await f.store.catalog(signal())).configuredModels, undefined, 'Project consumers never get a billing snapshot');
  await assert.rejects(f.update({action:'default',id:'listed'}));
  state.configuredModels[1].price.input = 999;
  assert.equal(f.store.state().configuredModels[1].price.input,1);
  f.store.setConnection(undefined);
  assert.equal(f.store.state().configuredModels,undefined);
  assert.equal(f.store.state().plans,undefined);
});

test('focus checks keep a priced catalogue and its offers stable, even after a transient read failure', async t => {
  const f = fixture();
  t.after(() => f.store.dispose());
  let reject;
  let offline = false;
  const model = { id: system.model, name: 'Listed', available: true };
  const plans = { url: 'https://store.test/', offers: [{ name: 'Plan', price: '¥8', url: 'https://store.test/1' }] };
  f.store.setConnection({ serverUrl: 'https://server.test', accessToken: 'one' });
  f.store.registerCatalogProvider({
    load: async () => offline ? new Promise((_, fail) => { reject = fail; }) : { ...catalog(), configuredModels: [model] },
    loadPlans: async () => plans,
  });
  await f.store.refreshCatalog();
  await f.store.refreshPlans();
  const before = f.store.state();
  offline = true;
  const pending = f.store.refreshCatalog(true);
  assert.deepEqual(f.store.state(), before);
  reject(new Error('offline'));
  await assert.rejects(pending, /offline/);
  assert.deepEqual(f.store.state().plans, before.plans);
  assert.equal(f.store.state().catalogError, 'offline');
  assert.equal(f.store.state().catalogLoading, false);
  offline = false;
  await f.store.refreshCatalog(true);
  await f.store.refreshPlans();
  assert.deepEqual(f.store.state(), before);
  f.store.setConnection(undefined);
  assert.equal(f.store.state().plans, undefined);
  assert.equal(f.store.state().configuredModels, undefined);
});

test('an exhausted reference is removed from execution, restored on balance fallback, and keeps the same ID', async t => {
  const f = fixture();
  t.after(() => f.store.dispose());
  let active = true, balance = false;
  f.store.registerCatalogProvider({
    load: async () => ({
      ...catalog(),
      configuredModels: [
        { id: system.model, name: 'Listed', available: active, balance },
        { id: 'ungranted', name: 'No reference', available: true },
      ],
    }),
  });
  await f.store.refreshCatalog();
  const id = f.store.models()[0].id;
  active = false;
  assert.equal((await f.store.refreshCatalog()).entries.length, 0);
  assert.equal(f.store.models().length, 0);
  assert.equal(f.store.state().configuredModels.length, 2);
  await assert.rejects(f.update({ action: 'default', id }), /no longer available/);
  active = balance = true;
  await f.store.refreshCatalog();
  assert.equal(f.store.models().length, 1);
  assert.equal(f.store.models()[0].id, id);
  assert.equal(f.store.state().configuredModels[0].balance, true);
  assert.deepEqual(f.store.unavailableSystemModels(), [
    { model: 'ungranted', name: 'No reference', temporarilyUnavailable: true },
  ]);
});

test('unavailable built-in models are exposed for composer preview without plan, quota, credentials, or prices', async t => {
  const changes = [];
  const store = new UserModels({ get: async () => undefined }, kind => changes.push(kind));
  t.after(() => store.dispose());
  let configuredModels = [
    { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', available: false, price: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, multiplier: 1 }, plansUrl: 'https://store.test/plans' },
    { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', available: false, temporarilyUnavailable: true },
  ];
  store.registerCatalogProvider({
    load: async () => ({ entries: [], configuredModels }),
  });
  store.setConnection({ serverUrl: 'https://server.test', accessToken: 'test-only' });
  changes.length = 0;
  await store.refreshCatalog();
  assert.deepEqual(changes, ['models'], 'Open Bots receive built-in preview updates even when no models are executable');
  assert.deepEqual(store.models(), [], 'Listed models without quota never enter executable models');
  assert.deepEqual(store.unavailableSystemModels(), [
    { model: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
    { model: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', temporarilyUnavailable: true },
  ]);
  assert.doesNotMatch(JSON.stringify(store.unavailableSystemModels()), /price|plansUrl|credentialId/);
  store.setConnection(undefined);
  assert.equal(store.unavailableSystemModels(), undefined);
});
