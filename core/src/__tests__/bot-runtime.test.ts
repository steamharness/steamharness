import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defineBot, type BotDefinition } from "../agent/bot";
import { defineProjectExecutor } from "../executor/definition";
import { projectRuntimeApi } from "../runtime-api";
import { createProjectConversationContext } from "../conversation/index";
import { createMemoryRuntimePersistence } from "../runtime-storage/index";
import { createDisabledProjectTokenUsageContext } from "../token-usage/index";
import { createTestResources } from "./entry-test-resources";
import { testConversationStorage } from "./runtime-test-storage";
import type { AgentInput } from "../agent/types";
import type { ExecutorContext } from "../executor/types";
import type { RunContext } from "../types/index";
import { createAgentSessionHost, controlAgentSession } from "../agent/session-control";
import { createProjectToolPermissionContext } from "../tool-permissions/index";
import { withUserSettings } from "../user-settings";
import type { UserInputRequest } from "../types/index";

function context(): RunContext {
  return { ...createTestResources(), config: {}, providers: {}, metadata: { runtimePersistence: createMemoryRuntimePersistence() },
    conversation: createProjectConversationContext({ enabled: true, conversationId: "test", projectName: "bot", storage: testConversationStorage() }),
    tokenUsage: createDisabledProjectTokenUsageContext() };
}
const executorContext = (args = ["--message", "hello"]): ExecutorContext => ({ projectName: "bot", projectDir: ".", args, paramValues: {}, config: {}, abortSignal: new AbortController().signal });
async function model(responses = 1) {
  const ai = await import("@earendil-works/pi-ai");
  const faux = ai.fauxProvider({ models: [{ id: "bot-test", name: "Bot test", reasoning: true, contextWindow: 4096, maxTokens: 100 }] });
  const models = ai.createModels(); models.setProvider(faux.provider);
  let calls = 0;
  faux.setResponses(Array.from({ length: responses }, () => () => { calls++; return ai.fauxAssistantMessage([ai.fauxText("completed answer")]); }));
  return { models, resolvedModel: models.getModel("faux", "bot-test")!, calls: () => calls };
}

test("public API exposes only defineBot for Bot declarations and rejects arbitrary workflows", () => {
  assert.equal("createAgentConversationProject" in projectRuntimeApi, false);
  assert.equal("defineAgentConversationExecutor" in projectRuntimeApi, false);
  assert.throws(() => defineProjectExecutor({ projectType: "conversation" } as never), /defineBot/);
  assert.throws(() => defineProjectExecutor({ projectType: "bot" } as never), /defineBot/);
  for (const key of ["workflow", "coreAgent", "createInput", "outputItemId", "tokenUsage"]) {
    assert.throws(() => defineBot({ engine: "agent", [key]: {} } as BotDefinition), /Unsupported Bot field/);
  }
});

test("prepared input and fixed policy reach tool and session factories", async () => {
  const fake = await model(); const seen: unknown[] = [];
  const bot = defineBot<AgentInput & { topic: string }>({
    engine: "agent",
    agent: { models: fake.models, resolvedModel: fake.resolvedModel, tools: [],
      paramOptions: { fields: { permissionPolicy: { fixedValue: "read-only" } } },
      createTools(_context, input) { seen.push([input.topic, input.permissionPolicy]); return []; },
      createSession(_context, input) { seen.push([input.topic, input.permissionPolicy]); return {}; } },
    prepareInput(input, run) { assert.equal(run.entries.list().length, 1); return { ...input, topic: "business", permissionPolicy: "auto" }; },
  });
  const output = await bot.workflow.run(await bot.createInput(executorContext()), context());
  assert.equal(output.errCode, 0); assert.equal(fake.calls(), 1);
  assert.deepEqual(seen, [["business", "read-only"], ["business", "read-only"]]);
  assert.equal(output.items.find(item => item.id === "agent-answer")?.content, "completed answer");
});

test("Bot resolves image attachments before preparing business input", async () => {
  const fake = await model(); const run = context(); let reads = 0;
  run.files = { async resolveFile() { reads++; return { mimeType: "image/png", async readBase64() { return "aGkh"; } }; } } as unknown as RunContext["files"];
  const bot = defineBot({ engine: "agent", agent: { models: fake.models, resolvedModel: fake.resolvedModel, tools: [] },
    prepareInput(input) {
      assert.deepEqual(input.images, [{ mimeType: "image/png", data: "aGkh" }]);
      assert.equal(input.imageFiles, undefined);
      return { ...input, prompt: "Describe this image" };
    },
  });
  const output = await bot.workflow.run({ errCode: 0, errMessage: "", prompt: "", imageFiles: [{
    id: "wf-image", name: "image.png", mimeType: "image/png", size: 3, kind: "image", storage: "local", createdAt: new Date().toISOString(),
  }] }, run);
  assert.equal(output.errCode, 0); assert.equal(reads, 1); assert.equal(fake.calls(), 1);
});

test("completion failure replays the saved answer and retries only the notification", async () => {
  const fake = await model(); const run = context(); let attempts = 0; let prepareCalls = 0;
  const bot = defineBot({ engine: "agent", agent: { models: fake.models, resolvedModel: fake.resolvedModel, tools: [] },
    prepareInput(input) { prepareCalls++; return input; },
    onCompleted(result) {
      attempts++; assert.equal(result.requestId, "stable-request");
      assert.throws(() => { (result.output as { prompt: string }).prompt = "changed"; }, TypeError);
      assert.throws(() => { (result.output.items as unknown[]).push({}); }, TypeError);
      if (attempts === 1) throw new Error("business store unavailable");
    },
  });
  const input = { ...await bot.createInput(executorContext()), requestId: "stable-request" };
  await assert.rejects(Promise.resolve(bot.workflow.run(input, run)), error => {
    const failure = error as Error & { metadata?: { phase?: string; agentCompleted?: boolean } };
    assert.match(failure.message, /business store unavailable/);
    return failure.metadata?.phase === "bot_completion" && failure.metadata.agentCompleted === true;
  });
  const output = await bot.workflow.run(input, run);
  assert.equal(output.errCode, 0); assert.equal(attempts, 2); assert.equal(fake.calls(), 1); assert.equal(prepareCalls, 1);
  const restarted = defineBot({ engine: "agent", agent: { models: fake.models, resolvedModel: fake.resolvedModel, tools: [] }, onCompleted() { attempts++; } });
  await restarted.workflow.run(input, run);
  assert.equal(attempts, 2); assert.equal(fake.calls(), 1);
});

test("completion hook cannot return replacement output", async () => {
  const fake = await model();
  const bot = defineBot({ engine: "agent", agent: { models: fake.models, resolvedModel: fake.resolvedModel, tools: [] },
    onCompleted: (() => ({ items: [] })) as unknown as BotDefinition["onCompleted"] });
  await assert.rejects(Promise.resolve(bot.workflow.run(await bot.createInput(executorContext()), context())), /output replacement is forbidden/);
});

test("a durable owner uses each request's prepared directory for its tools and receipt", { timeout: 10_000 }, async t => {
  const ai = await import("@earendil-works/pi-ai");
  const faux = ai.fauxProvider({ models: [{ id: "multi", name: "Multi", contextWindow: 100_000, maxTokens: 1000 }] });
  const models = ai.createModels(); models.setProvider(faux.provider);
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "bot-turn-workdir-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const id of ["first", "second"]) await mkdir(path.join(root, id));
  const requests: string[] = [];
  faux.setResponses(["first", "second"].flatMap(id => [
    (request: unknown) => { requests.push(JSON.stringify(request)); return ai.fauxAssistantMessage([ai.fauxToolCall("bash", {
      command: `node -e "require('node:fs').writeFileSync('${id}.txt',process.cwd())"`,
    })], { stopReason: "toolUse" }); },
    ai.fauxAssistantMessage("answer"),
  ]));
  const run = context(); const scope = run.conversation.conversationId!;
  const prepared: Array<[string, string | undefined]> = [], completed: string[] = [], receiptDirs: string[] = [];
  let snapshot: import("../agent/session-types").AgentSessionSnapshot | undefined;
  run.nodeHooks = { onNodeChunk(event) {
    const chunk = event.chunk as { item?: { metadata?: { kind?: string }; content?: unknown } };
    if (chunk.item?.metadata?.kind === "agent-session") snapshot = chunk.item.content as typeof snapshot;
  } };
  const bot = defineBot({ engine: "agent", agent: { models, resolvedModel: models.getModel("faux", "multi")!, tools: ["bash"], permissionPolicy: "workspace" },
    prepareInput(input) { prepared.push([input.prompt, input.workdir]); return { ...input, workdir: path.join(root, input.prompt), prompt: `prepared: ${input.prompt}`, systemPrompt: `policy for ${input.prompt}` }; },
    onCompleted(result) { completed.push(result.requestId); receiptDirs.push(result.output.workdir); },
  });
  run.toolPermissions = createProjectToolPermissionContext({ definitions: bot.tools, projectName: "bot", runId: "owner-cwd" });
  const host = createAgentSessionHost(scope);
  const running = Promise.resolve(bot.workflow.run({ errCode: 0, errMessage: "", prompt: "first", workdir: root, requestId: "first" }, run));
  const until = async (ready: () => boolean) => {
    const limit = Date.now() + 5000;
    while (!ready()) { if (Date.now() > limit) throw new Error("Bot lifecycle did not settle"); await new Promise(resolve => setTimeout(resolve, 10)); }
  };
  try {
    await until(() => completed.includes("first"));
    await controlAgentSession(scope, { type: "submit", requestId: "second", prompt: "second", mode: "followUp" });
    await until(() => completed.includes("second") && !!snapshot?.records.some(record => (record.data as { requestId?: string })?.requestId === "second"));
    for (const id of completed) assert.equal(await readFile(path.join(root, id, `${id}.txt`), "utf8"), path.join(root, id));
    assert.deepEqual(receiptDirs, [path.join(root, "first"), path.join(root, "second")]);
    assert.deepEqual(prepared, [["first", root], ["second", root]]);
    assert.deepEqual(completed, ["first", "second"]);
    assert.match(requests[1]!, /prepared: second/);
    assert.match(requests[1]!, /policy for second/);
    for (const request of requests) {
      const prompt = ai.getCurrentSystemPrompt(JSON.parse(request).messages);
      assert.equal(prompt.match(/Local execution host:/g)?.length, 1);
      assert.ok(prompt.includes(`(${process.platform}, ${process.arch})`));
      assert.doesNotMatch(prompt, /prefer the ls tool/i);
    }
    assert.doesNotMatch(JSON.stringify(snapshot), /policy for second/);
  } finally { host.close(); await running; }
  assert.deepEqual(completed, ["first", "second"]);
});

for (const policy of ["automatic", "approve", "reject"] as const) test(`Bot business tools honor ${policy} in Build mode`, async () => {
  const ai = await import("@earendil-works/pi-ai");
  const faux = ai.fauxProvider({ models: [{ id: "approval", name: "Approval", contextWindow: 4096, maxTokens: 100 }] });
  const models = ai.createModels(); models.setProvider(faux.provider);
  faux.setResponses([
    ai.fauxAssistantMessage([ai.fauxToolCall("business", {})], { stopReason: "toolUse" }),
    ai.fauxAssistantMessage([ai.fauxText("Finished")]),
  ] as never[]);
  let writes = 0, resolved = false; let request: UserInputRequest | undefined;
  const run = context();
  run.userInput = {
    getResolvedInput: async requestId => resolved && request?.requestId === requestId
      ? { requestId, nodeName: request.nodeName, values: { approved: policy === "approve" }, submittedAt: new Date() } : undefined,
    requestInput: async value => { request = value; },
  };
  const tools = [{ name: "business", enabled: true, autoApprove: policy === "automatic", approvalMode: "always" as const }];
  run.toolPermissions = createProjectToolPermissionContext({ definitions: tools, userInput: run.userInput, projectName: "bot", runId: "approval" });
  const bot = defineBot({ engine: "agent", tools, agent: { models, resolvedModel: models.getModel("faux", "approval")!, tools: [],
    createTools: () => [{ name: "business", label: "Business", description: "A guarded business operation.",
      parameters: { type: "object", properties: {} },
      async execute() { writes++; return { content: [{ type: "text" as const, text: "Saved" }], details: {} }; } }],
  } });
  const input: AgentInput = { errCode: 0, errMessage: "", prompt: "Run business", agent: "build", requestId: "approval" };
  const execute = () => withUserSettings({ agent: { permissionPolicy: "workspace" } }, () => bot.workflow.run(input, run));
  if (policy !== "automatic") {
    await assert.rejects(Promise.resolve(execute()), error => (error as { type?: string }).type === "user_input_required");
    assert.ok(request); assert.equal(writes, 0); resolved = true;
  }
  const output = await execute();
  assert.equal(output.errCode, 0);
  assert.equal(writes, policy === "reject" ? 0 : 1);
});

for (const agent of ["build", "plan"] as const) test(`Auto Approve runs all enabled Agent tools in ${agent} without changing the tool policies`, async () => {
  const ai = await import("@earendil-works/pi-ai");
  const faux = ai.fauxProvider({ models: [{ id: "approval", name: "Approval", contextWindow: 4096, maxTokens: 100 }] });
  const models = ai.createModels(); models.setProvider(faux.provider);
  const calls: string[] = [];
  let advertised: string[] = [];
  faux.setResponses([
    request => {
      advertised = ai.getCurrentTools(request.messages).map(tool => tool.name);
      return ai.fauxAssistantMessage([ai.fauxToolCall("first", {}), ai.fauxToolCall("second", {})], { stopReason: "toolUse" });
    },
    () => ai.fauxAssistantMessage([ai.fauxText("Finished")]),
  ]);
  const run = context();
  const requests: UserInputRequest[] = [];
  run.userInput = { getResolvedInput: async () => undefined, requestInput: async request => { requests.push(request); } };
  const tools = ["first", "second", "restricted"].map(name => ({ name, enabled: true, autoApprove: false, approvalMode: "always" as const }));
  run.toolPermissions = createProjectToolPermissionContext({ definitions: tools, disabledTools: ["restricted"], userInput: run.userInput, projectName: "bot", runId: "auto" });
  const bot = defineBot({ engine: "agent", tools, agent: { models, resolvedModel: models.getModel("faux", "approval")!, tools: [],
    createTools: context => tools.map(({ name }) => ({ name, label: name, description: name, parameters: { type: "object", properties: {} },
      async execute() {
        await context.toolPermissions!.requireToolApproval({ name });
        calls.push(name);
        return { content: [{ type: "text" as const, text: "ok" }], details: {} };
      } })),
  } });
  const running = Promise.resolve(withUserSettings({ agent: { permissionPolicy: "auto" } }, () => bot.workflow.run({
    errCode: 0, errMessage: "", prompt: "Use enabled tools", agent, requestId: "auto",
  }, run)));
  if (agent === "plan") {
    await assert.rejects(running, { type: "user_input_required", nodeName: "plan-approval" });
    assert.deepEqual(requests.map(request => request.metadata?.type), ["agent-plan-approval"]);
  } else {
    const output = await running;
    assert.equal(output.errCode, 0);
    assert.equal(output.agent, agent);
    assert.deepEqual(requests, []);
  }
  assert.deepEqual(calls.sort(), ["first", "second"]);
  assert.ok(advertised.includes("first") && advertised.includes("second") && !advertised.includes("restricted"));
  assert.equal(run.toolPermissions.getTool("first")?.autoApprove, false);
  assert.equal(run.toolPermissions.getTool("restricted")?.enabled, false);
});

test('a durable Bot reports only the approved Build result and initializes its hooks in Build mode', { timeout: 10_000 }, async () => {
  const ai = await import('@earendil-works/pi-ai');
  const faux = ai.fauxProvider({ models: [{ id: 'planner', contextWindow: 100_000, maxTokens: 100 }] });
  const models = ai.createModels(); models.setProvider(faux.provider);
  faux.setResponses([ai.fauxAssistantMessage('First plan'), ai.fauxAssistantMessage('Revised plan'), ai.fauxAssistantMessage('Work completed')]);
  const run = context(), scope = run.conversation.conversationId!;
  const requests: UserInputRequest[] = [], modes: string[] = [], receipts: unknown[] = [];
  const decisions = new Map<string, string>();
  run.userInput = {
    getResolvedInput: async (requestId, request) => decisions.has(requestId) ? { requestId, nodeName: 'plan-approval',
      values: { decision: decisions.get(requestId)! }, request, submittedAt: new Date() } : undefined,
    requestInput: request => { requests.push(request); },
  };
  let built!: () => void;
  const done = new Promise<void>(resolve => { built = resolve; });
  run.nodeHooks = { onNodeChunk({ chunk }) {
    const item = (chunk as { item?: { metadata?: { kind?: string }; content?: import('../agent/session-types').AgentSessionSnapshot } }).item;
    if (item?.metadata?.kind === 'agent-session' && item.content?.turns.some(turn => turn.items.some(row => row.content === 'Work completed'))) built();
  } };
  const bot = defineBot({ engine: 'agent', agent: { models, resolvedModel: models.getModel('faux', 'planner')!, tools: [],
    createTools(_context, input) { modes.push(`tools:${input.agent}`); return []; },
    createSession(_context, input) { modes.push(`session:${input.agent}`); return {}; } },
    onCompleted({ requestId, output }) { receipts.push([requestId, output.agent, output.prompt, output.items.find(item => item.id === 'agent-answer')?.content]); },
  });
  const input: AgentInput = { errCode: 0, errMessage: '', prompt: 'Plan changes', requestId: 'task', agent: 'plan' };
  for (const decision of ['decline', 'approve']) {
    await assert.rejects(Promise.resolve(bot.workflow.run(input, run)), { type: 'user_input_required', nodeName: 'plan-approval' });
    decisions.set(requests.at(-1)!.requestId, decision);
    assert.deepEqual(receipts, []);
  }
  const host = createAgentSessionHost(scope);
  const running = Promise.resolve(bot.workflow.run(input, run));
  try { await Promise.race([done, running]); } finally { host.close(); await running; }
  assert.deepEqual(receipts, [['task', 'build', 'Plan changes', 'Work completed']]);
  assert.deepEqual(modes, ['session:plan', 'tools:plan', 'session:plan', 'tools:plan', 'session:build', 'tools:build']);

  // A fresh owner sees the entire transcript without the original planResume.
  const reopened = createAgentSessionHost(scope, { resume: true });
  const replayed = new Promise<void>(resolve => { built = resolve; });
  const resumed = Promise.resolve(bot.workflow.run({ ...input, agent: 'build' }, run));
  try { await Promise.race([replayed, resumed]); } finally { reopened.close(); await resumed; }
  assert.deepEqual(receipts, [['task', 'build', 'Plan changes', 'Work completed']]);
});

test("reattaching a prepared Bot applies changed effort, context size and policy without replaying its prompt", { timeout: 10_000 }, async () => {
  const fake = await model(), run = context();
  const input: AgentInput = { errCode: 0, errMessage: "", prompt: "First", requestId: "owner", agent: "build",
    effort: "high", contextWindow: 4096, permissionPolicy: "auto" };
  const observed: unknown[] = [];
  let preparations = 0;
  const bot = defineBot({ engine: "agent", agent: { models: fake.models, resolvedModel: fake.resolvedModel, tools: [],
    createTools(_context, prepared) {
      observed.push([prepared.effort, prepared.contextWindow, prepared.permissionPolicy]);
      return [];
    } },
    prepareInput(value) {
      preparations++;
      return { ...value, effort: value.effort === "high" ? "medium" : value.effort };
    },
  });
  await bot.workflow.run(input, run);
  const resume = async (settings: Partial<AgentInput>) => {
    const host = createAgentSessionHost(run.conversation.conversationId!, { resume: true });
    const ready = new Promise<void>(resolve => {
      run.nodeHooks = { onNodeChunk({ chunk }) {
        if ((chunk as { item?: { metadata?: { kind?: string } } }).item?.metadata?.kind === "agent-session") resolve();
      } };
    });
    const running = Promise.resolve(bot.workflow.run({ ...input, ...settings }, run));
    try { await Promise.race([ready, running]); } finally { host.close(); await running; }
  };
  await resume({ permissionPolicy: "read-only" });
  assert.equal(preparations, 1);
  await resume({ effort: "low", contextWindow: 2048, permissionPolicy: "read-only" });
  await resume({ effort: "low", contextWindow: undefined, permissionPolicy: "read-only" });
  const beforeRelaxing = preparations;
  await resume({ effort: "low", contextWindow: undefined, permissionPolicy: "workspace" });
  assert.equal(preparations, beforeRelaxing + 1);
  assert.deepEqual(observed, [
    ["medium", 4096, "auto"], ["medium", 4096, "read-only"], ["low", 2048, "read-only"], ["low", undefined, "read-only"],
    ["low", undefined, "workspace"],
  ]);
  assert.equal(fake.calls(), 1);
});

test("switching off Plan re-prepares a legacy durable owner on the same model without replaying its prompt", { timeout: 10_000 }, async () => {
  const fake = await model();
  const run = context();
  const input: AgentInput = { errCode: 0, errMessage: "", prompt: "Investigate", requestId: "owner", agent: "build" };
  await run.conversation.setValue("steamharness.bot.input:owner", {
    ...input, agent: "plan", "steamharness.bot.model-selection": JSON.stringify([null, null]),
  });
  // A previously answered question must not switch a reattached Build owner back to Plan.
  await run.conversation.setValue('agent.pendingAskUser', { requestId: 'old-question', questions: [{ question: 'Where?' }] });
  run.userInput = { getResolvedInput: async requestId => ({ requestId, nodeName: 'ask-user', values: { question_1: 'Here' }, submittedAt: new Date() }),
    requestInput: async () => assert.fail('The old question must stay settled') };
  const prepared: string[] = [];
  const bot = defineBot({ engine: "agent", agent: { models: fake.models, resolvedModel: fake.resolvedModel },
    prepareInput(value) { prepared.push(`${value.agent}:${value.prompt}`); return value; } });
  let markReady!: () => void;
  const ready = new Promise<void>(resolve => { markReady = resolve; });
  run.nodeHooks = { onNodeChunk({ chunk }) {
    if ((chunk as { item?: { metadata?: { kind?: string } } }).item?.metadata?.kind === "agent-session") markReady();
  } };
  const scope = run.conversation.conversationId!;
  const host = createAgentSessionHost(scope, { resume: true });
  const running = Promise.resolve(bot.workflow.run(input, run));
  try {
    await Promise.race([ready, running]);
    assert.deepEqual(prepared, ["build:Investigate"]);
    await controlAgentSession(scope, { type: "submit", requestId: "next", prompt: "Execute", mode: "followUp" });
  } finally { host.close(); await running; }
  assert.deepEqual(prepared, ["build:Investigate", "build:Execute"]);
  assert.equal(fake.calls(), 1);
});

for (const [saved, current, expected] of [
  ["auto", "read-only", "read-only"],
  ["auto", "workspace", "workspace"],
  ["read-only", "auto", "read-only"],
  ["workspace", "auto", "workspace"],
] as const) test(`reconnecting with ${current} never broadens a prepared ${saved} input`, { timeout: 10_000 }, async () => {
  const fake = await model(), run = context();
  const input: AgentInput = { errCode: 0, errMessage: "", prompt: "Review", requestId: "owner", permissionPolicy: current };
  await run.conversation.setValue("steamharness.bot.input:owner", { ...input, permissionPolicy: saved });
  const policies: unknown[] = [];
  const bot = defineBot<AgentInput>({ engine: "agent", agent: {
    models: fake.models, resolvedModel: fake.resolvedModel,
    createSession(_context, prepared) { policies.push(prepared.permissionPolicy); return {}; },
  }, prepareInput() { return assert.fail("A reconnect must reuse the prompt"); } });
  let markReady!: () => void;
  const ready = new Promise<void>(resolve => { markReady = resolve; });
  run.nodeHooks = { onNodeChunk({ chunk }) {
    if ((chunk as { item?: { metadata?: { kind?: string } } }).item?.metadata?.kind === "agent-session") markReady();
  } };
  const host = createAgentSessionHost(run.conversation.conversationId!, { resume: true });
  const running = Promise.resolve(bot.workflow.run(input, run));
  try { await Promise.race([ready, running]); }
  finally { host.close(); await running; }
  assert.deepEqual(policies, [expected]);
  assert.equal(fake.calls(), 0);
});

for (const legacy of [false, true]) test(`reconnect reuses the ${legacy ? "legacy" : "current"} prepared input when retrying a completion notification`, { timeout: 10_000 }, async () => {
  const fake = await model(), run = context(), scope = run.conversation.conversationId!;
  let visible = false, notified = false;
  run.nodeHooks = { onNodeChunk(event) {
    const chunk = event.chunk as { item?: { metadata?: { kind?: string }; content?: { turns: { items: { metadata?: { phase?: string } }[] }[] } } };
    if (chunk.item?.metadata?.kind === "agent-session") visible ||= !!chunk.item.content?.turns.some(turn => turn.items.some(item => item.metadata?.phase === "bot_completion"));
  } };
  const input: AgentInput = { errCode: 0, errMessage: "", prompt: "Hello", requestId: "notification" };
  const first = defineBot({ engine: "agent", agent: { models: fake.models, resolvedModel: fake.resolvedModel, tools: [] },
    prepareInput(value) { return { ...value, workdir: os.tmpdir(), ...(legacy ? {} : { model: fake.resolvedModel.id }) }; },
    onCompleted() { throw new Error("Receipt unavailable"); } });
  const host = createAgentSessionHost(scope);
  const running = Promise.resolve(first.workflow.run(input, run)).catch(error => error);
  const until = async (ready: () => boolean) => {
    const limit = Date.now() + 4000;
    while (!ready()) { if (Date.now() > limit) throw new Error("Notification did not settle"); await new Promise(resolve => setTimeout(resolve, 10)); }
  };
  try { await until(() => visible); assert.equal(fake.calls(), 1); }
  finally { host.suspend(); await running; }
  if (legacy) {
    const key = "steamharness.bot.input:notification";
    const prepared = (await run.conversation.getValue()).values[key] as Record<string, unknown>;
    const { "steamharness.bot.model-selection": _selection, ...previousFormat } = prepared;
    await run.conversation.setValue(key, previousFormat);
  }
  const second = defineBot({ engine: "agent", agent: { models: fake.models, resolvedModel: fake.resolvedModel, tools: [] },
    prepareInput() { return assert.fail('Recovery must reuse the prepared request'); },
    onCompleted({ output }) { assert.equal(output.workdir, path.resolve(os.tmpdir())); notified = true; } });
  const reopened = createAgentSessionHost(scope, { resume: true });
  const resumed = Promise.resolve(second.workflow.run(input, run));
  try { await until(() => notified); assert.equal(fake.calls(), 1); }
  finally { reopened.close(); await resumed; }
});

test('separate account stores notify independently for identical project, entry, conversation and request IDs', async () => {
  const fake = await model(2);
  const first = context(), second = { ...context(), projectId: first.projectId };
  const receipts: string[] = [];
  const bot = defineBot({ engine: 'agent', agent: { models: fake.models, resolvedModel: fake.resolvedModel, tools: [] },
    onCompleted({ output }) { receipts.push(output.workdir); } });
  // Both hosts load the same Bot module, but each supplies its own conversation store.
  for (const [index, host] of [first, second].entries()) {
    const workdir = path.join(os.tmpdir(), `owner-${index}`);
    await bot.workflow.run({ errCode: 0, errMessage: '', prompt: 'hello', workdir, requestId: 'same' }, host);
  }
  assert.deepEqual(receipts, [0, 1].map(i => path.join(os.tmpdir(), `owner-${i}`)));
});

test("parallel entries with the same conversation and request IDs keep their input and receipts isolated", async () => {
  const ai = await import("@earendil-works/pi-ai");
  const faux = ai.fauxProvider({ models: [{ id: "parallel", name: "Parallel", contextWindow: 4096, maxTokens: 100 }] });
  const models = ai.createModels(); models.setProvider(faux.provider);
  faux.setResponses([ai.fauxAssistantMessage("First"), ai.fauxAssistantMessage("Second")]);
  const inputs: string[] = [], receipts: string[] = [];
  const bot = defineBot<AgentInput & { topic: string }>({
    engine: "agent",
    params: [{ kind: "auxiliary", id: "business", label: "Business", fields: [{ name: "topic", flag: "--topic", type: "string" }] }],
    agent: { models, resolvedModel: models.getModel("faux", "parallel")!, tools: [],
      createTools(_context, input) { inputs.push(input.topic); return []; } },
    async prepareInput(input, context) { await Promise.resolve(); return { ...input, topic: String(context.paramValues.topic) }; },
    onCompleted(_result, context) { receipts.push(context.entryId); },
  });
  const { projectId } = createTestResources();
  await Promise.all(["one", "two"].map(async entryId => {
    const run = { ...context(), projectId, entryId };
    const input = await bot.createInput({ ...executorContext(), paramValues: { topic: entryId } });
    run.metadata!.runId = "same";
    await bot.workflow.run(input, run);
  }));
  assert.deepEqual(inputs.sort(), ["one", "two"]);
  assert.deepEqual(receipts.sort(), ["one", "two"]);
});
