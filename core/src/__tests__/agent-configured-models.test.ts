import { createEmbeddedBotExecutor } from "./bot-test-helper";
import { configurationFixtureId, declareConfigurationFixture, writeConfigurationFixtureManifest, configurationFixtureStore } from "./configuration-fixture";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { withPlatformConnections } from "../platform-connections";
import { getServerLLMCredentials } from "../provider/llm/server";
import { llmFrames } from "./fixtures/llm-sse";
import { createPiRuntime } from "../agent/pi";
import { } from "../agent/project";
import { AGENT_MODELS_CONFIGURATION_FIELD, AGENT_MODELS_CONFIGURATION_KEY as key, configurationTemplatePath, cacheVerifiedConfigurationTemplate, createConfigurationState, createPublicationDraft, freezeConfigurationTemplate, createLocalProjectConfigurationStore, readProjectConfigurationDefinition, withProjectConfiguration } from "../configuration";
import { createAgentProjectParamResolver } from "../agent/system-llm";
import { resolveAgentSystemAIInput } from "../agent/node";

const third = { id: "third", name: "Custom", source: "third-party", model: "actual-model", apiKind: "openai-responses", baseUrl: "http://localhost:1234/v1", apiKey: "test-only-key" };
const system = { id: "system", name: "Subscribed", source: "system", model: "subscribed-model", credentialId: "subscription-a" };
const snapshot = (models: unknown[]) => ({ id: "profile", name: "Default", revision: 1, values: { [key]: models as any } });

test("system-only model options exclude old third-party entries and cannot use direct endpoint overrides", async () => {
  const previousFetch=globalThis.fetch;
  globalThis.fetch=async()=>{throw new Error("A disabled model must not contact any endpoint.");};
  try {
    const restricted={...snapshot([third,system]),agentModelPolicy:{allowThirdParty:false}};
    const result=await withProjectConfiguration(restricted,()=>createAgentProjectParamResolver()({paramValues:{model:"third"}}));
    assert.equal(result.params?.model?.value,"system"); assert.deepEqual(result.params?.model?.resolvedOptions?.map(item=>item.value),["system"]);
    const input={errCode:0,errMessage:"",prompt:"Hello"};
    await assert.rejects(withProjectConfiguration(restricted,()=>resolveAgentSystemAIInput({...input,model:"third"},{},undefined)),/only allows system AI/);
    for(const overrides of [{baseUrl:third.baseUrl},{apiKey:third.apiKey}]) {
      await assert.rejects(withProjectConfiguration(restricted,()=>resolveAgentSystemAIInput({...input,...overrides},{},undefined)),/only allows system AI/);
      await assert.rejects(withProjectConfiguration(restricted,()=>resolveAgentSystemAIInput(input,overrides,undefined)),/only allows system AI/);
    }
    await assert.rejects(withProjectConfiguration(restricted,()=>resolveAgentSystemAIInput(input,{models:{} as any},undefined)),/only allows system AI/);
    await assert.rejects(withProjectConfiguration(restricted,()=>resolveAgentSystemAIInput(input,{resolvedModel:{} as any},undefined)),/only allows system AI/);
    const empty={...restricted,values:{[key]:[third] as any}};
    const options=await withProjectConfiguration(empty,()=>createAgentProjectParamResolver()({}));
    assert.deepEqual(options.params?.model?.resolvedOptions,[]);
    await assert.rejects(withProjectConfiguration(empty,()=>resolveAgentSystemAIInput(input,{},undefined)),/Add a model/);
  } finally {globalThis.fetch=previousFetch;}
});

test("the local project declaration freezes system-only policy and rejects third-party writes", async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),"agent-system-only-"));
  try {
    await declareConfigurationFixture(root);
    await writeFile(path.join(root,"configuration.json"),JSON.stringify({version:1,fields:[{...AGENT_MODELS_CONFIGURATION_FIELD,allowThirdParty:false}]}));
    const store=await configurationFixtureStore(root,{rootDir:path.join(root,".configurations")});
    const state=await store.read();
    assert.equal(readProjectConfigurationDefinition(root).fields[0]!.allowThirdParty,false);
    await assert.rejects(store.dispatch({action:"save",revision:state.revision,id:state.activeConfigurationId,values:{[key]:[third] as any}}),/only allows system AI/);
    const first=await store.snapshot({runId:"frozen"}); assert.deepEqual(first.agentModelPolicy,{allowThirdParty:false});
    await writeFile(path.join(root,"configuration.json"),JSON.stringify({version:1,fields:[AGENT_MODELS_CONFIGURATION_FIELD]}));
    assert.equal((await store.snapshot()).agentModelPolicy,undefined);
    assert.deepEqual((await store.snapshot({runId:"frozen"})).agentModelPolicy,{allowThirdParty:false});
    const next=await store.read(); await store.dispatch({action:"save",revision:next.revision,id:next.activeConfigurationId,values:{[key]:[third] as any}});
  } finally {await rm(root,{recursive:true,force:true});}
});

test("local templates cannot discard a code policy, including when the AI field is private", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-template-policy-"));
  try {
    await declareConfigurationFixture(root);
    const configuration = path.join(root, "configuration.json");
    const field = { ...AGENT_MODELS_CONFIGURATION_FIELD, allowThirdParty: false };
    await writeFile(configuration, JSON.stringify({ version: 2, fields: [field] }));
    const binding = { projectId: await configurationFixtureId(root),entryId:"main",projectVersion: "1.0.0", sourceHash: "0".repeat(64) };
    const previous = freezeConfigurationTemplate(createPublicationDraft(createConfigurationState([AGENT_MODELS_CONFIGURATION_FIELD], () => "official")), binding);
    const oldStore = await configurationFixtureStore(root, { rootDir: path.join(root, ".previous"), template: previous });
    const state = await oldStore.read();
    assert.equal(state.fields[0]!.allowThirdParty, false);
    assert.deepEqual((await oldStore.snapshot()).agentModelPolicy, { allowThirdParty: false });
    await assert.rejects(oldStore.dispatch({ action: "save", revision: state.revision, id: state.activeConfigurationId, values: { [key]: [third] as any } }), /only allows system AI/);

    // Model fields carried the policy before templates had independent policy metadata.
    const legacy = freezeConfigurationTemplate(createPublicationDraft(createConfigurationState([field], () => "official")), binding);
    delete legacy.agentModelPolicy;
    const legacyCache = path.join(root, ".legacy-cache");
    await mkdir(legacyCache);
    await writeFile(path.join(legacyCache, `${createHash("sha256").update(JSON.stringify(legacy)).digest("hex")}.json`), JSON.stringify(legacy));
    await writeFile(path.join(root, configurationTemplatePath("main")), JSON.stringify(legacy));
    const legacyStore = await configurationFixtureStore(root, { rootDir: path.join(root, ".legacy"), templateCacheDir: legacyCache });
    assert.deepEqual((await legacyStore.snapshot()).agentModelPolicy, { allowThirdParty: false });

    const template = freezeConfigurationTemplate(createPublicationDraft(createConfigurationState([{ ...field, sharing: { publish: false } }], () => "official")), binding);
    await writeFile(configuration, JSON.stringify({ version: 2, fields: template.fields, agentModelPolicy: template.agentModelPolicy }));
    await writeFile(path.join(root, "index.ts"), "steamharness.createAgentNode();");
    await writeFile(path.join(root, configurationTemplatePath("main")), JSON.stringify(template));
    const cacheDir = path.join(root, ".cache");
    await cacheVerifiedConfigurationTemplate(template, [], { cacheDir });
    const store = await configurationFixtureStore(root, { rootDir: path.join(root, ".private"), templateCacheDir: cacheDir });
    assert.deepEqual((await store.read()).fields, []);
    assert.equal(readProjectConfigurationDefinition(root).fields[0]!.allowThirdParty, false);
    const snapshot = await store.snapshot({ runId: "offline" });
    assert.deepEqual(snapshot.agentModelPolicy, { allowThirdParty: false });
    await assert.rejects(withProjectConfiguration(snapshot, () => resolveAgentSystemAIInput({ errCode: 0, errMessage: "", prompt: "Hello", baseUrl: third.baseUrl }, {}, undefined)), /only allows system AI/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Agent parameter options come only from the frozen configuration and default to its first model", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Parameter resolution must not load a system catalogue."); };
  try {
    const resolver = createAgentProjectParamResolver();
    const first = await withProjectConfiguration(snapshot([third, system]), () => resolver({}));
    assert.equal(first.params?.model?.value, "third");
    assert.deepEqual(first.params?.model?.resolvedOptions?.map(option => option.value), ["third", "system"]);
    assert.deepEqual(first.params?.provider, { value: null, visible: false, disabled: true, resolvedOptions: [] });
    const selected = await resolver({ config: snapshot([third, system]).values, paramValues: { model: "system" } });
    assert.equal(selected.params?.model?.value, "system");
    const removed = await resolver({ config: snapshot([third]).values, paramValues: { model: "deleted" } });
    assert.equal(removed.params?.model?.value, "third");
    const empty = await resolver({ config: snapshot([]).values });
    assert.deepEqual(empty.params?.model?.resolvedOptions, []); assert.equal(empty.params?.model?.value, null);
  } finally { globalThis.fetch = previousFetch; }
});

test("a configured third-party model reaches its own endpoint without contacting system AI", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Third-party execution must not load system AI."); };
  try {
    const result = await withProjectConfiguration(snapshot([third]), () => resolveAgentSystemAIInput({ errCode: 0, errMessage: "", prompt: "Hello", model: "third" }, {}, undefined));
    assert.deepEqual({ provider: result.input.provider, model: result.input.model, baseUrl: result.input.baseUrl, apiKey: result.input.apiKey, apiKind: result.input.apiKind }, {
      provider: "configured-third", model: "actual-model", baseUrl: third.baseUrl, apiKey: third.apiKey, apiKind: third.apiKind,
    });
    await result.close();
    await assert.rejects(withProjectConfiguration(snapshot([]), () => resolveAgentSystemAIInput({ errCode: 0, errMessage: "", prompt: "Hello" }, {}, undefined)), /Add a model/);
    await assert.rejects(withProjectConfiguration({ ...snapshot([]), values: {} }, () => resolveAgentSystemAIInput({ errCode: 0, errMessage: "", prompt: "Hello" }, {}, undefined)), /Add a model/);
    await assert.rejects(withProjectConfiguration(snapshot([third]), () => resolveAgentSystemAIInput({ errCode: 0, errMessage: "", prompt: "Hello", model: "deleted" }, {}, undefined)), /no longer configured/);
  } finally { globalThis.fetch = previousFetch; }
});

test("static Agent discovery adds the first configuration field without executing a project", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-model-configuration-"));
  try {
    await declareConfigurationFixture(root);
    await writeFile(path.join(root, "index.ts"), 'throw new Error("must never execute");\nexport const resolver = steamharness.createAgentProjectParamResolver();');
    await mkdir(path.join(root, "__tests__"));
    await writeFile(path.join(root, "configuration.json"), JSON.stringify({ version: 1, fields: [{ name: "title", type: "string" }] }));
    assert.deepEqual(readProjectConfigurationDefinition(root).fields.map(field => field.name), [key, "title"]);
    const store = await configurationFixtureStore(root, { rootDir: path.join(root, ".configurations") });
    assert.equal((await store.read()).fields[0]!.control, "ai-models");
    assert.deepEqual((await store.snapshot()).values[key], []);
    await writeFile(path.join(root, "index.ts"), '// createAgentProjectParamResolver() is only a comment.');
    await writeFile(path.join(root, "__tests__", "agent.ts"), 'steamharness.createAgentProjectParamResolver();');
    assert.deepEqual(readProjectConfigurationDefinition(root).fields.map(field => field.name), ["title"]);
    await writeFile(path.join(root, "index.ts"), 'import { createAgentNode as agent } from "steamharness/agent"; const node = agent();');
    assert.equal(readProjectConfigurationDefinition(root).fields[0]!.name, key);
    await writeFile(path.join(root, "index.ts"), 'function createAgentNode() {} createAgentNode();');
    assert.deepEqual(readProjectConfigurationDefinition(root).fields.map(field => field.name), ["title"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("custom Agent parameter declarations do not receive patches for undeclared fields", async () => {
  const executor = createEmbeddedBotExecutor({ params: [] });
  assert.deepEqual(await executor.resolveParams!({ args: [], config: snapshot([third]).values } as any), { params: {} });
});

test("a live configuration store discovers Agent source changes without reopening the panel", async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), "agent-discovery-refresh-"));
  try {
    await declareConfigurationFixture(project);
    const source = path.join(project, "index.ts");
    await writeFile(source, "export const title = 'Ordinary project';");
    const store = await configurationFixtureStore(project, { rootDir: path.join(project, ".configurations") });
    assert.equal((await store.read()).fields.some(field => field.name === key), false);
    await writeFile(source, "export const agent = steamharness.createAgentNode();");
    const enabled = await store.read();
    assert.equal(enabled.fields[0]?.name, key);
    await writeFile(source, "export const title = 'Agent removed';");
    const disabled = await store.read();
    assert.equal(disabled.fields.some(field => field.name === key), false);
    assert.ok(disabled.revision > enabled.revision);
  } finally { await rm(project, { recursive: true, force: true }); }
});

test("a configured third-party completion uses the saved URL, key and real model ID", async t => {
  const requests: { url?: string; key?: string; model: string }[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ url: request.url, key: request.headers.authorization, model: body.model });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({ id: 'response', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'Configured answer' }, finish_reason: null }] }) + '\n\ndata: ' + JSON.stringify({ id: 'response', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const configured = { ...third, apiKind: 'openai-completions', baseUrl: `http://127.0.0.1:${address.port}/v1` };
  const resolved = await withProjectConfiguration(snapshot([configured]), () => resolveAgentSystemAIInput({ errCode: 0, errMessage: '', prompt: 'Hello', model: 'third' }, {}, undefined));
  const runtime = await createPiRuntime(resolved.input);
  const result = await runtime.models.streamSimple(runtime.model, { messages: [{ role: 'user', content: 'Hello', timestamp: 0 }] }, { apiKey: resolved.input.apiKey }).result();
  assert.equal(result.stopReason, 'stop'); assert.ok(JSON.stringify(result.content).includes('Configured answer'));
  assert.deepEqual(requests, [{ url: '/v1/chat/completions', key: `Bearer ${third.apiKey}`, model: third.model }]);
  await resolved.close();
});

test("a system model cannot fall back to another subscription or a removed model", async () => {
  const previousFetch = globalThis.fetch;
  const names = ['STEAMHARNESS_AI_SERVER_URL', 'STEAMHARNESS_AI_API_KEY'] as const;
  const previous = names.map(name => process.env[name]);
  process.env.STEAMHARNESS_AI_SERVER_URL = 'https://configured-model-auth.test'; process.env.STEAMHARNESS_AI_API_KEY = 'test-account-token';
  const record = { ...system, id: 'another-subscription', platform: 'test', name: 'Another plan', providerType: 'openai-responses', models: ['subscribed-model'], proxyPath: '/api/ai/proxy', credentialToken: 'temporary-token', expiresAt: new Date(Date.now()+3600000).toISOString() };
  globalThis.fetch = async () => Response.json({ errCode: 0, errMessage: '', data: { credentials: [record], fetchedAt: new Date().toISOString() } });
  try {
    await assert.rejects(withProjectConfiguration(snapshot([system]), () => resolveAgentSystemAIInput({ errCode: 0, errMessage: '', prompt: 'Hello' }, {}, undefined)), /system AI model is unavailable/);
    await assert.rejects(withProjectConfiguration(snapshot([{ ...system, credentialId: record.id, model: 'removed-model' }]), () => resolveAgentSystemAIInput({ errCode: 0, errMessage: '', prompt: 'Hello' }, {}, undefined)), /system AI model is unavailable/);
    const restricted={...snapshot([third,{...system,credentialId:record.id}]),agentModelPolicy:{allowThirdParty:false}};
    const resolved=await withProjectConfiguration(restricted,()=>resolveAgentSystemAIInput({errCode:0,errMessage:'',prompt:'Hello'}, {}, undefined));
    try {assert.equal(resolved.input.model,system.model);assert.equal(resolved.input.apiKind,'openai-responses');assert.ok(resolved.input.baseUrl?.startsWith('http://127.0.0.1:'));}
    finally {await resolved.close();}
  } finally { globalThis.fetch = previousFetch; names.forEach((name, index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index]; }); }
});

test("both Bot runtimes use scoped Claude 5.6 grants with adaptive Messages requests", async t => {
  const models = ["claude-sonnet-5-6", "claude-opus-5-6"];
  const proxyPath = "/api/auth/sub2api/llm-proxy/v1";
  const records = models.map(model => ({
    id: `model:${model}`, name: model, platform: "System AI", providerType: "anthropic", models: [model],
    protocols: ["openai-responses", "openai-completion", "anthropic"], proxyPath, credentialToken: `grant-${model}`,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  }));
  const requests: { path?: string; key: unknown; body: Record<string, any> }[] = [];
  const server = createServer(async (request, response) => {
    if (request.url === "/api/ai/catalog") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ errCode: 0, errMessage: "", data: { credentials: records, fetchedAt: new Date().toISOString() } }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ path: request.url, key: request.headers["x-api-key"], body: JSON.parse(Buffer.concat(chunks).toString()) });
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(llmFrames("anthropic", "Claude reply").join(""));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const ai = { serverUrl: `http://127.0.0.1:${address.port}`, accessToken: "test-account" };
  await withPlatformConnections({ ai }, async () => {
    for (const credential of await getServerLLMCredentials()) {
      const model = credential.models[0]!;
      const provider = credential.createProvider({ model });
      assert.equal((await provider.chat({ prompt: "Hi", temperature: 0.2, topP: 0.5 })).text, "Claude reply");
      const configured = { ...system, model, credentialId: credential.id };
      const resolved = await withProjectConfiguration(snapshot([configured]), () => resolveAgentSystemAIInput({
        errCode: 0, errMessage: "", prompt: "Hi", model: configured.id,
      }, {}, undefined));
      try {
        assert.equal(resolved.input.apiKind, "anthropic-messages");
        const runtime = await createPiRuntime(resolved.input);
        assert.deepEqual(runtime.supportedThinkingLevels, ["low", "medium", "high", "xhigh", "max"]);
        const answer = await (await runtime.streamFn(runtime.model, {
          messages: [{ role: "user", content: "Hi", timestamp: 0 }],
        }, { reasoning: "max", maxRetries: 0 })).result();
        assert.equal(answer.stopReason, "stop", answer.errorMessage);
      } finally { await resolved.close(); }
    }
  });
  assert.deepEqual(requests.map(({ path, key, body }) => [path, key, body.model]), models.flatMap(model =>
    Array(2).fill([`${proxyPath}/messages`, `grant-${model}`, model])));
  for (const [index, { body }] of requests.entries()) {
    assert.equal(body.temperature, undefined);
    assert.equal(body.top_p, undefined);
    assert.equal(body.thinking?.budget_tokens, undefined);
    assert.equal(body.thinking?.type, index % 2 ? "adaptive" : undefined);
    assert.equal(body.output_config?.effort, index % 2 ? "max" : undefined);
  }
});

test("both Bot runtimes use Gemini streamGenerateContent with the selected model grant", async t => {
  const protocol = 'google-generative-ai';
  const proxyPath = '/api/auth/sub2api/llm-proxy/v1beta';
  const models = ['gemini-4-neon', 'gemini-4-carbon'];
  const records = models.map(model => ({ id: `model:${model}`, name: model, platform: 'System AI', providerType: protocol,
    protocols: [protocol], models: [model], credentialToken: `grant-${model}`, proxyPath,
    expiresAt: new Date(Date.now() + 3600_000).toISOString() }));
  const requests: { url: string; key: unknown; body: any }[] = [];
  let carbonCalls = 0;
  let outOfQuota = false;
  const server = createServer(async (request, response) => {
    if (request.url === '/api/ai/catalog') {
      response.writeHead(200, { 'content-type': 'application/json' });
      const credentials = request.headers['x-steamharness-ai-protocol'] === protocol ? records : [];
      response.end(JSON.stringify({ errCode: 0, errMessage: '', data: { credentials, fetchedAt: new Date().toISOString() } }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ url: request.url!, key: request.headers['x-goog-api-key'], body: JSON.parse(Buffer.concat(chunks).toString()) });
    if (outOfQuota) {
      response.writeHead(429, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'No available quota.' } }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (request.url?.includes('gemini-4-carbon') && ++carbonCalls === 1) {
      response.end('data: ' + JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{
        functionCall: { id: 'lookup-1', name: 'look_up', args: {} }, thoughtSignature: 'YXNkZg==',
      }] } }] }) + '\n\n');
      return;
    }
    response.end(llmFrames(protocol, 'Gemini reply').join(''));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const ai = { serverUrl: `http://127.0.0.1:${address.port}`, accessToken: 'account-test' };
  await withPlatformConnections({ ai }, async () => {
    const [neon] = await getServerLLMCredentials();
    assert.equal((await neon!.createProvider({ model: models[0]! }).chat({ prompt: 'Hi' })).text, 'Gemini reply');
    const configured = { ...system, model: models[1], credentialId: records[1]!.id };
    const resolved = await withProjectConfiguration(snapshot([configured]), () => resolveAgentSystemAIInput({
      errCode: 0, errMessage: '', prompt: 'Hello', model: configured.id,
    }, {}, undefined));
    try {
      assert.equal(resolved.input.apiKind, protocol);
      const pi = await createPiRuntime(resolved.input);
      const context: Parameters<typeof pi.streamFn>[1] = { messages: [{ role: 'user', content: 'Hello', timestamp: 0 }],
        tools: [{ name: 'look_up', description: 'Look up a record', parameters: { type: 'object', properties: {} } as never }] };
      const run = async (maxRetries = 0) => (await pi.streamFn(pi.model, context, { reasoning: 'medium', maxRetries })).result();
      const toolReply = await run();
      assert.equal(toolReply.stopReason, 'toolUse', toolReply.errorMessage);
      context.messages.push(toolReply, { role: 'toolResult', toolCallId: 'lookup-1', toolName: 'look_up', isError: false,
        content: [{ type: 'text', text: 'Found it' }], timestamp: 1 });
      const reply = await run();
      assert.equal(reply.stopReason, 'stop', reply.errorMessage);
      assert.deepEqual(reply.content.map(part => part.type === 'text' && part.text), ['Gemini reply']);
      const wrongModel = await fetch(`${resolved.input.baseUrl}/models/${models[0]}:streamGenerateContent?alt=sse`, { method: 'POST' });
      assert.equal(wrongModel.status, 404);
      outOfQuota = true;
      const count = requests.length;
      const rejected = await run(1);
      assert.equal(rejected.stopReason, 'error');
      assert.match(rejected.errorMessage ?? '', /insufficient_quota/);
      assert.equal(requests.length, count + 1);
    } finally {
      await resolved.close();
    }
  });
  assert.deepEqual(requests.map(({ url, key }) => [url, key]), [models[0], models[1], models[1], models[1]].map(model => [
    `${proxyPath}/models/${model}:streamGenerateContent?alt=sse`, `grant-${model}`,
  ]));
  assert.equal(requests[0]!.body.model, undefined);
  assert.deepEqual(requests[1]!.body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: 'MEDIUM' });
  assert.equal(requests[1]!.body.tools[0].functionDeclarations[0].name, 'look_up');
  assert.equal(requests[2]!.body.contents[1].parts[0].thoughtSignature, 'YXNkZg==');
  assert.equal(requests[2]!.body.contents[2].parts[0].functionResponse.id, 'lookup-1');
});

test("newly enabled system models trigger a fresh no-cache catalog read instead of failing on a warm cache", async t => {
  const protocol = 'google-generative-ai';
  const baseRecord = {
    id: 'model:gpt-6.2-sol', name: 'GPT-6.2 Sol', platform: 'System AI', providerType: 'openai-responses',
    protocols: ['openai-responses'], models: ['gpt-6.2-sol'], credentialToken: 'grant-sol',
    proxyPath: '/api/auth/sub2api/llm-proxy/v1', expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  const neonRecord = {
    id: 'model:gemini-4-neon', name: 'Gemini 4 Neon', platform: 'System AI', providerType: protocol,
    protocols: [protocol], models: ['gemini-4-neon'], credentialToken: 'grant-neon',
    proxyPath: '/api/auth/sub2api/llm-proxy/v1beta', expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  let unlocked = false;
  const cacheHeaders: Array<string | undefined> = [];
  const server = createServer((request, response) => {
    if (request.url === '/api/ai/catalog') {
      cacheHeaders.push(typeof request.headers['cache-control'] === 'string' ? request.headers['cache-control'] : undefined);
      const credentials = unlocked ? [baseRecord, neonRecord] : [baseRecord];
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ errCode: 0, errMessage: '', data: { credentials, fetchedAt: new Date().toISOString() } }));
      return;
    }
    response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const ai = { serverUrl: `http://127.0.0.1:${address.port}`, accessToken: 'fresh-cache-test' };
  await withPlatformConnections({ ai }, async () => {
    // Prime the 30s catalog cache before gemini-4-neon is enabled.
    const initial = await getServerLLMCredentials();
    assert.deepEqual(initial.map(item => item.id), ['model:gpt-6.2-sol']);
    unlocked = true;
    const configured = { ...system, id: 'sys-neon', model: 'gemini-4-neon', credentialId: 'model:gemini-4-neon' };
    const resolved = await withProjectConfiguration(snapshot([configured]), () => resolveAgentSystemAIInput({
      errCode: 0, errMessage: '', prompt: 'Hello', model: configured.id,
    }, {}, undefined));
    try {
      assert.equal(resolved.input.model, 'gemini-4-neon');
      assert.equal(resolved.input.apiKind, protocol);
    } finally {
      await resolved.close();
    }
  });
  assert.deepEqual(cacheHeaders, [undefined, 'no-cache']);
});

test("a slower non-fresh catalog read finishing after a concurrent fresh read never overwrites the fresh catalog", async t => {
  const protocol = 'google-generative-ai';
  const baseRecord = {
    id: 'model:gpt-6.2-sol', name: 'GPT-6.2 Sol', platform: 'System AI', providerType: 'openai-responses',
    protocols: ['openai-responses'], models: ['gpt-6.2-sol'], credentialToken: 'grant-sol',
    proxyPath: '/api/auth/sub2api/llm-proxy/v1', expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  const neonRecord = {
    id: 'model:gemini-4-neon', name: 'Gemini 4 Neon', platform: 'System AI', providerType: protocol,
    protocols: [protocol], models: ['gemini-4-neon'], credentialToken: 'grant-neon',
    proxyPath: '/api/auth/sub2api/llm-proxy/v1beta', expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  let calls = 0;
  let markStarted!: () => void, releaseFirst!: () => void;
  const firstStarted = new Promise<void>(resolve => { markStarted = resolve; });
  const released = new Promise<void>(resolve => { releaseFirst = resolve; });
  const server = createServer((request, response) => {
    if (request.url === '/api/ai/catalog') {
      const n = ++calls;
      if (n === 1) {
        markStarted();
        void released.then(() => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ errCode: 0, errMessage: '', data: { credentials: [baseRecord], fetchedAt: new Date().toISOString() } }));
        });
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ errCode: 0, errMessage: '', data: { credentials: [baseRecord, neonRecord], fetchedAt: new Date().toISOString() } }));
      return;
    }
    response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const ai = { serverUrl: `http://127.0.0.1:${address.port}`, accessToken: 'fresh-order-test' };
  await withPlatformConnections({ ai }, async () => {
    const first = getServerLLMCredentials();
    await firstStarted;
    const second = await getServerLLMCredentials({ fresh: true });
    assert.deepEqual(second.map(item => item.id), ['model:gpt-6.2-sol', 'model:gemini-4-neon']);
    releaseFirst();
    const firstResult = await first;
    assert.deepEqual(firstResult.map(item => item.id), ['model:gpt-6.2-sol', 'model:gemini-4-neon']);
    const cached = await getServerLLMCredentials();
    assert.deepEqual(cached.map(item => item.id), ['model:gpt-6.2-sol', 'model:gemini-4-neon']);
  });
  assert.equal(calls, 2);
});

for (const apiKind of ['openai-responses', 'anthropic-messages'] as const) {
  test(`configured ${apiKind} uses its own protocol path and key without duplicating /v1`, async t => {
    const requests: { url?: string; key?: string; model: string }[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push({ url: new URL(request.url!, 'http://localhost').pathname, key: request.headers[apiKind === 'anthropic-messages' ? 'x-api-key' : 'authorization'] as string, model: body.model });
      response.writeHead(400, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'offline fixture rejection' } }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
    const address = server.address(); assert.ok(address && typeof address === 'object');
    const resolved = await withProjectConfiguration(snapshot([{ ...third, apiKind, baseUrl: `http://127.0.0.1:${address.port}/v1` }]), () => resolveAgentSystemAIInput({ errCode: 0, errMessage: '', prompt: 'Hello' }, {}, undefined));
    const runtime = await createPiRuntime(resolved.input);
    const result = await runtime.models.streamSimple(runtime.model, { messages: [{ role: 'user', content: 'Hello', timestamp: 0 }] }, { apiKey: resolved.input.apiKey }).result();
    assert.equal(result.stopReason, 'error');
    assert.deepEqual(requests, [{ url: apiKind === 'anthropic-messages' ? '/v1/messages' : '/v1/responses', key: apiKind === 'anthropic-messages' ? third.apiKey : `Bearer ${third.apiKey}`, model: third.model }]);
    await resolved.close();
  });
}
