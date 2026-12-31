import { testAgentStorage } from "./runtime-test-storage";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as ai from "@earendil-works/pi-ai";
import { DurableAgent } from "../agent/durable-agent";
import { HarnessError } from "../workflow/errors";
import type { AgentSessionSnapshot } from "../agent/session-types";
import { projectSessionEntries, projectSessionUsage } from "../agent/session";
import type { AgentSearchMessage, AgentSearchStreamOptions } from "../agent/web-search";
import { createBuiltinAgentTools } from "../agent/tools";
import { createRegistry, defineExtension, defineTask } from "@earendil-works/pi-durable";
import { submitAgentNotification } from "../agent/notifications";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) { if (Date.now() > deadline) throw new Error("Session state did not settle."); await new Promise(done => setTimeout(done, 10)); }
}
function session(options: import("../agent/session-types").AgentSessionOptions = {}, databasePath?: string, resumeSession = false) {
  const faux = ai.fauxProvider({ models: [{ id: "test", contextWindow: 100_000, maxTokens: 100 }, { id: "other", contextWindow: 100_000, maxTokens: 100 }] });
  const models = ai.createModels(); models.setProvider(faux.provider);
  const lease = latch();
  const suspend = latch();
  const instance = new DurableAgent({ models, storage: databasePath ? testAgentStorage(databasePath) : undefined, session: options, sessionLease: lease.promise, sessionSuspend: suspend.promise, resumeSession, retryDelayMs: 0, initialState: {
    systemPrompt: "Session test", model: models.getModel("faux", "test")!, thinkingLevel: "off", messages: [], tools: [],
  } });
  let snapshot: AgentSessionSnapshot | undefined;
  instance.subscribe(event => { const value = event as unknown as { type: string; snapshot: AgentSessionSnapshot }; if (value.type === "project_session") snapshot = value.snapshot; });
  return { instance, faux, lease, suspend, snapshot: () => snapshot! };
}

test("a parked tool publishes the committed text before the host answers the approval", async t => {
  const f = session();
  t.after(() => f.instance.close());
  let calls = 0;
  f.instance.state.tools = [{ name: "stamp", label: "Stamp", description: "Test", parameters: ai.Type.Object({}),
    execute: async () => { calls++; return { content: [ai.fauxText("Stamped")], details: {} }; } }];
  f.instance.beforeToolCall = async () => ({ block: true, reason: "Waiting", pause: new HarnessError({ type: "user_input_required", message: "Approve?" }) });
  f.faux.setResponses([ai.fauxAssistantMessage([ai.fauxText("Checking"), ai.fauxToolCall("stamp", {})], { stopReason: "toolUse" })]);
  f.instance.requestId = "check";
  await f.instance.prompt("Stamp");
  assert.equal(calls, 0);
  assert.ok(f.snapshot().turns.find(turn => turn.requestId === "check")?.items.some(item => item.content === "Checking" && item.metadata?.status === "success"));
});

test("background results survive parent retry exhaustion and host reopen without replaying committed tools", async t => {
  const registry = createRegistry();
  const task = defineTask<{ event: string; content: string }, { phase: "notify" }, null>({ name: "test.progress", version: 1,
    initial: () => ({ phase: "notify" }), phases: { notify: async (task, runtime, ctx) => {
      await runtime.commit(async tx => {
        await submitAgentNotification(tx, task.conversationId, { key: "batch", requestId: task.input.event, content: task.input.content });
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, ctx);
    } }, abort: async (_task, runtime, ctx) => { await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx); } });
  registry.install(defineExtension({ name: "test.progress", tasks: [task] }));
  const options = { registry, compaction: { enabled: false } };
  const database = `notifications:${crypto.randomUUID()}`;
  let effects = 0;
  const inspect = { name: "inspect", label: "Inspect", description: "Commit once", parameters: ai.Type.Object({}),
    execute: async () => { effects++; return { content: [ai.fauxText("Already committed")], details: {} }; } };
  const first = session(options, database); first.instance.state.tools = [inspect];
  first.faux.setResponses([ai.fauxAssistantMessage([ai.fauxToolCall("inspect", {})], { stopReason: "toolUse" }),
    ...Array.from({ length: 11 }, () => ai.fauxAssistantMessage([], { stopReason: "error", errorMessage: "API error (503): Service temporarily unavailable" }))]);
  const running = first.instance.prompt("Finish the original task");
  t.after(async () => { first.suspend.resolve(); await running; await first.instance.close(); });
  await until(() => first.snapshot()?.turns[0]?.status === "unanswered");
  for (const progress of [1, 2, 3]) {
    const receipt = await first.instance.control({ type: "task", name: "test.progress", requestId: `dispatch:${progress}`, background: true,
      input: { event: `progress:${progress}`, content: `Batch ${progress}/3` } });
    await until(() => first.snapshot()?.history.some(task => task.id === receipt.taskId) === true);
  }
  assert.equal(first.faux.state.callCount, 12); assert.equal(effects, 1);
  assert.equal(first.snapshot().turns.length, 1, "Deferred notices must not become fake user turns");
  first.suspend.resolve(); await running; await first.instance.close();
  const second = session(options, database, true); second.instance.state.tools = [inspect];
  second.faux.setResponses([request => {
    assert.match(JSON.stringify(request.messages), /Batch 3\/3/);
    assert.doesNotMatch(JSON.stringify(request.messages), /Batch [12]\/3/);
    assert.match(JSON.stringify(request.messages), /Already committed/);
    return ai.fauxAssistantMessage("Completed from saved results");
  }]);
  const resumed = second.instance.prompt("Do not submit the bootstrap prompt");
  t.after(async () => { second.lease.resolve(); await resumed; await second.instance.close(); });
  await until(() => !!second.snapshot());
  assert.equal(second.faux.state.callCount, 0, "Reattachment alone must not reset an exhausted request budget");
  await second.instance.control({ type: "submit", requestId: "explicit-continue", mode: "followUp", prompt: "Continue" });
  await until(() => second.snapshot()?.turns.some(turn => turn.requestId === "explicit-continue" && turn.status === "done") === true);
  assert.equal(second.faux.state.callCount, 1); assert.equal(effects, 1);
});

for (const defer of [false, true]) test(`coalesced progress retains internal identity and shares the parent answer (defer=${defer})`, async t => {
  const registry = createRegistry();
  const task = defineTask<{ event: string }, { phase: "notify" }, null>({ name: "test.progress", version: 1,
    initial: () => ({ phase: "notify" }), phases: { notify: async (task, runtime, ctx) => {
      await runtime.commit(async tx => {
        await submitAgentNotification(tx, task.conversationId, { key: "batch", requestId: task.input.event, content: task.input.event });
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, ctx);
    } }, abort: async (_task, runtime, ctx) => { await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx); } });
  registry.install(defineExtension({ name: "test.progress", tasks: [task] }));
  const f = session({ registry, compaction: { enabled: false } });
  const gate = latch();
  f.instance.state.tools = [{ name: "hold", label: "Hold", description: "Hold", parameters: ai.Type.Object({}),
    execute: async () => { await gate.promise; return { content: [ai.fauxText("Released")], details: {} }; } }];
  f.faux.setResponses([ai.fauxAssistantMessage([ai.fauxToolCall("hold", {})], { stopReason: "toolUse" }), ai.fauxAssistantMessage("Done"), ai.fauxAssistantMessage("Continued")]);
  const running = f.instance.prompt("Start");
  t.after(async () => { gate.resolve(); f.lease.resolve(); await running; await f.instance.close(); });
  await until(() => f.snapshot()?.tasks.some(task => task.kind === "pi.tool") === true);
  for (const event of ["notice:1", "notice:2"]) {
    const receipt = await f.instance.control({ type: "task", name: "test.progress", requestId: `dispatch:${event}`, background: true, input: { event } });
    await until(() => f.snapshot()?.history.some(task => task.id === receipt.taskId) === true);
  }
  if (defer) await f.instance.control({ type: "submit", requestId: "explicit-input", mode: "followUp", prompt: "Continue" });
  else gate.resolve();
  const turns = f.snapshot().turns.filter(turn => turn.requestId.startsWith("notice:"));
  await until(() => f.snapshot().turns.find(turn => turn.requestId === "notice:2")?.status === (defer ? "unanswered" : "done"));
  assert.equal(turns.length, 2);
  assert.ok(f.snapshot().turns.filter(turn => turn.requestId.startsWith("notice:")).every(turn => turn.hiddenInput === true && turn.mode === "steer"));
  if (!defer) {
    assert.equal(f.faux.state.callCount, 2, "Progress must join the current tool round rather than start another model turn");
    assert.equal(f.snapshot().turns.find(turn => turn.requestId === "notice:2")!.items.length, 0, "A merged notification must not duplicate the parent's assistant answer");
  }
});

test("sleep resumes its committed deadline after a host restart without starting the full delay again", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-sleep-recovery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = path.join(directory, "session.sqlite");
  const sleep = createBuiltinAgentTools({ Type: ai.Type, scope: { workdir: directory, allowedDirectories: [directory] } }).find(tool => tool.name === "sleep")!;
  const first = session({ compaction: { enabled: false } }, database);
  first.instance.state.tools = [sleep];
  first.faux.setResponses([ai.fauxAssistantMessage([ai.fauxToolCall("sleep", { seconds: 180 })], { stopReason: "toolUse" })]);
  const running = first.instance.prompt("Wait for progress");
  t.after(async () => { first.suspend.resolve(); await running; await first.instance.close(); });
  await until(() => JSON.stringify(first.snapshot() ?? {}).includes("wakeAt"));
  const progress = first.snapshot().turns[0].items.find(item => item.title === "sleep")!;
  assert.match(JSON.stringify(progress.content), /Waiting 180 seconds.*Expected end:/);
  assert.equal(progress.metadata?.status, "running");
  const wakeAt = Number(/"wakeAt":(\d+)/.exec(JSON.stringify(first.snapshot()))![1]);
  first.suspend.resolve(); await running; await first.instance.close();
  const realNow = Date.now.bind(Date);
  t.mock.method(Date, "now", () => realNow() + 181_000);
  const second = session({ compaction: { enabled: false } }, database, true);
  second.instance.state.tools = [sleep];
  second.faux.setResponses([request => {
    assert.match(JSON.stringify(request.messages), /Waited 180 seconds/);
    return ai.fauxAssistantMessage("Finished waiting");
  }]);
  const resumed = second.instance.prompt("Do not submit this bootstrap");
  t.after(async () => { second.lease.resolve(); await resumed; await second.instance.close(); });
  await until(() => second.snapshot()?.turns[0]?.status === "done");
  assert.equal(second.faux.state.callCount, 1);
  assert.ok(wakeAt < Date.now(), "The original persisted deadline has elapsed");
  const output = second.snapshot().turns[0].items.find(item => item.title === "sleep")!;
  assert.equal(output.metadata?.status, "success");
  assert.match(JSON.stringify(output.content), /Ended at:/);
  assert.match(JSON.stringify(output.content), new RegExp(`"wakeAt":${wakeAt}`));
});

test("restored failed responses never display unexecuted tool calls as running", () => {
  const failed = ai.fauxAssistantMessage([ai.fauxText("Retained output"), ai.fauxToolCall("inspect", {})], {
    stopReason: "error", errorMessage: "Upstream response stream was interrupted",
  });
  const entries = [{ id: 1, kind: "pi.assistant", model: [failed] }] as unknown as
    Parameters<typeof projectSessionEntries>[0];
  const items = projectSessionEntries(entries, undefined, "restored-failure");
  assert.ok(items.some(item => item.content === "Retained output"));
  assert.equal(items.filter(item => item.metadata?.partType === "tool").length, 0);
});

test("only live Plan prose streams as a single card, separate from reasoning, tools and failed output", () => {
  const draft = ai.fauxAssistantMessage([ai.fauxThinking("Check"), ai.fauxText("# Scope"), ai.fauxText("\n\n1. Inspect")], { stopReason: "pending" });
  const preview = (message: typeof draft) => projectSessionEntries([], message, "planning", [], [], "partial");
  const items = preview(draft);
  assert.equal(items.length, 2);
  assert.equal(items[0]?.metadata?.partType, "reasoning");
  assert.equal(items[1]?.content, "# Scope\n\n1. Inspect");
  assert.equal(items[1]?.metadata?.plan, true);
  assert.equal(items[1]?.metadata?.status, "running");
  assert.ok(!projectSessionEntries([], draft, "build").some(item => item.metadata?.plan));
  for (const message of [
    ai.fauxAssistantMessage([ai.fauxThinking("Check")]),
    ai.fauxAssistantMessage("  "),
    ai.fauxAssistantMessage([ai.fauxText("Checking"), ai.fauxToolCall("ls", {})]),
    ai.fauxAssistantMessage([ai.fauxText("Question"), ai.fauxToolCall("ask_user", {})]),
    ai.fauxAssistantMessage("Incomplete", { stopReason: "error" }),
    ai.fauxAssistantMessage("Stopped", { stopReason: "aborted" }),
  ]) assert.ok(!preview(message).some(item => item.metadata?.plan));
});

test("durable turns restore one artifact card for each successful delivery receipt", () => {
  const artifact = { id: "ba_0123456789abcdef0123456789abcdef", name: "report.md", title: "Report", size: 6 };
  const result = (id: number, toolName: string, isError = false) => ({ id, kind: "pi.toolResult", model: [{
    role: "toolResult", toolName, toolCallId: `call-${id}`, content: [], isError, details: { botArtifact: artifact },
  }] });
  const project = (...entries: ReturnType<typeof result>[]) => projectSessionEntries(
    entries as unknown as Parameters<typeof projectSessionEntries>[0], undefined, "artifact-turn");
  assert.deepEqual(project(result(1, "other_tool"), result(2, "bot_files_publish", true)), []);
  const items = project(result(1, "bot_files_publish"), result(2, "bot_files_publish"));
  assert.equal(items.length, 1);
  assert.deepEqual(items[0]?.content, { id: artifact.id, name: artifact.name, size: artifact.size });
  assert.equal(items[0]?.metadata?.kind, "bot-artifact");
});

test("session trace items preserve model spans and match persisted tools by assistant entry as well as call ID", () => {
  const response = (startedAt: number, endedAt: number) => ({ ...ai.fauxAssistantMessage([
    { type: "thinking", thinking: "Inspect the database" }, ai.fauxText("Checking"),
    { ...ai.fauxToolCall("db_status", {}), id: "reused-call" },
  ], { stopReason: "toolUse" }), projectTiming: { startedAt, endedAt } });
  const entries = [
    { id: 1, kind: "pi.assistant", model: [response(1000, 20_000)] },
    { id: 2, kind: "pi.toolResult", model: [{ role: "toolResult", toolCallId: "reused-call", content: [ai.fauxText("42 documents")], isError: false }] },
    { id: 3, kind: "pi.assistant", model: [response(21_000, 52_000)] },
  ] as unknown as Parameters<typeof projectSessionEntries>[0];
  const tasks = [
    { id: 11, kind: "pi.tool", input: { kind: "model", assistant: 1, callId: "reused-call" }, startedAt: 20_000, endedAt: 21_000 },
    { id: 12, kind: "pi.tool", input: { kind: "model", assistant: 3, callId: "reused-call" }, startedAt: 52_000 },
  ] as unknown as Parameters<typeof projectSessionEntries>[3];
  const items = projectSessionEntries(entries, undefined, "trace", tasks);
  const timing = (item: typeof items[number]) => [item.metadata?.startedAt, item.metadata?.endedAt];
  assert.deepEqual(items.filter(item => item.metadata?.partType === "reasoning").map(timing), [[1000, 20_000], [21_000, 52_000]]);
  assert.deepEqual(items.filter(item => item.metadata?.partType === "text").map(timing), [[1000, 20_000], [21_000, 52_000]]);
  const tools = items.filter(item => item.metadata?.partType === "tool");
  assert.deepEqual(tools.map(timing), [[20_000, 21_000], [52_000, undefined]]);
  assert.equal(tools[0]!.metadata?.status, "success");
  assert.equal(tools[1]!.metadata?.status, "running");
  const partial = projectSessionEntries([], response(1000, 2000), "live")[0]!;
  assert.equal(partial.metadata?.status, "running");
  const legacy = projectSessionEntries([{ id: 1, model: [ai.fauxAssistantMessage("Old answer")] }] as unknown as Parameters<typeof projectSessionEntries>[0], undefined, "legacy")[0]!;
  assert.deepEqual(timing(legacy), [undefined, undefined]);
});

for (const boundary of ["create", "iterate", "result"] as const) {
  for (const partial of boundary === "create" ? [false] : [false, true]) {
    test(`durable ${boundary} exceptions recover after tools without replaying them (partial=${partial})`, { timeout: 5000 }, async t => {
      const f = session({ compaction: { enabled: false } }); t.after(() => f.instance.close()); f.lease.resolve();
      let tools = 0, calls = 0;
      f.instance.state.tools = [{ name: "inspect", label: "Inspect", description: "Inspect", parameters: ai.Type.Object({}),
        execute: async () => { tools++; return { content: [ai.fauxText("Committed result")], details: {} }; } }];
      f.faux.setResponses([
        ai.fauxAssistantMessage([ai.fauxToolCall("inspect", {})], { stopReason: "toolUse" }),
        request => {
          assert.match(JSON.stringify(request.messages), /Committed result/);
          if (partial) assert.match(JSON.stringify(request.messages), /Before interruption/);
          return ai.fauxAssistantMessage("Finished");
        },
      ]);
      const base = f.instance.models.streamSimple.bind(f.instance.models);
      f.instance.models.streamSimple = (...args) => {
        if (++calls !== 2) return base(...args);
        const error = new Error("Provider transport failed", { cause: { code: "ECONNREFUSED" } });
        if (boundary === "create") throw error;
        const source = ai.createAssistantMessageEventStream();
        const message = ai.fauxAssistantMessage(partial ? "Before interruption" : []);
        if (boundary === "iterate") source[Symbol.asyncIterator] = async function* () {
          if (partial) yield { type: "text_delta", contentIndex: 0, delta: "Before interruption", partial: message };
          throw error;
        };
        else {
          if (partial) source.push({ type: "text_delta", contentIndex: 0, delta: "Before interruption", partial: message });
          source.end(); source.result = async () => { throw error; };
        }
        return source;
      };
      await f.instance.prompt("Inspect and finish");
      assert.equal(f.instance.state.errorMessage, undefined);
      assert.equal(f.snapshot().turns[0]!.status, "done");
      assert.equal(tools, 1); assert.equal(calls, 3);
      const retries = f.snapshot().turns[0]!.items.filter(item => item.metadata?.partType === "retry");
      assert.equal(retries.length, 1);
      assert.match(JSON.stringify(retries), /ECONNREFUSED/);
    });
  }
}

test("durable generation respects the provider cooldown and shares the retry budget with other failures", { timeout: 5000 }, async t => {
  const f = session({ compaction: { enabled: false } }); t.after(() => f.instance.close()); f.lease.resolve();
  const times: number[] = [];
  const base = f.instance.models.streamSimple.bind(f.instance.models);
  f.faux.setResponses([ai.fauxAssistantMessage("Finished")]);
  f.instance.models.streamSimple = (...args) => {
    times.push(Date.now());
    if (times.length === 1) throw Object.assign(new Error("Too many requests"), { status: 429,
      headers: new Headers({ "Retry-After": "1", "X-Private": "secret-header" }) });
    if (times.length === 2) throw Object.assign(new Error("Unavailable"), { status: 503 });
    return base(...args);
  };
  await f.instance.prompt("Continue");
  assert.equal(times.length, 3);
  assert.ok(times[1]! - times[0]! >= 990);
  const turn = f.snapshot().turns[0]!;
  assert.equal(turn.status, "done");
  const records = f.snapshot().records.filter(record => record.kind === "project.retry");
  assert.deepEqual(records.map(record => (record.data as { attempt: number }).attempt), [1, 2]);
  assert.doesNotMatch(JSON.stringify(records), /secret-header/);
});

for (const repeated of [false, true]) test(`a rejected reasoning history starts one fresh turn after tools (repeated=${repeated})`, async t => {
  const f = session({ compaction: { enabled: false } });
  t.after(() => f.instance.close()); f.lease.resolve();
  let writes = 0;
  f.instance.state.tools = [{name:"stamp",label:"Stamp",description:"Test",parameters:ai.Type.Object({}),
    execute: async () => { writes++; return { content:[ai.fauxText("stamp receipt")], details:{} }; }}];
  const rejection = () => ai.fauxAssistantMessage([], {stopReason:"error",
    errorMessage:'workflow-system-test API error (400): {"code":"AI_MODEL_HISTORY_REJECTED"}'});
  let resumed = "";
  f.faux.setResponses([
    ai.fauxAssistantMessage([ai.fauxToolCall("stamp",{})], {stopReason:"toolUse"}),
    rejection(), request => { resumed=JSON.stringify(request.messages); return repeated ? rejection() : ai.fauxAssistantMessage("Finished"); },
    ai.fauxAssistantMessage("Unexpected"),
  ]);
  await f.instance.prompt("Stamp once");
  assert.match(resumed,/Stamp once.*stamp receipt.*do not repeat completed actions/);
  assert.equal(writes,1);
  assert.equal(f.faux.state.callCount,3);
  assert.equal(f.snapshot().turns.length,1);
  assert.equal(f.snapshot().turns[0]?.status,repeated ? "unanswered" : "done");
});

test("a durable structured quota rejection does not spend ten model retries", async t => {
  const f = session({ compaction: { enabled: false } }); t.after(() => f.instance.close()); f.lease.resolve();
  f.faux.setResponses([ai.fauxAssistantMessage([], { stopReason: "error",
    errorMessage: 'provider API error (429): {"code":"insufficient_quota","message":"Check billing"}' }), ai.fauxAssistantMessage("Wrong")]);
  await f.instance.prompt("Continue");
  assert.equal(f.faux.state.callCount, 1);
  assert.match(f.snapshot().turns[0]!.detail ?? "", /insufficient_quota/);
});

test("a fresh follow-up never spends a retry on the previous turn's final rejection", { timeout: 5000 }, async t => {
  const f = session({ compaction: { enabled: false } });
  f.faux.setResponses([
    ai.fauxAssistantMessage([], { stopReason: "error", errorMessage: 'provider API error (429): {"code":"insufficient_quota"}' }),
    ...Array.from({ length: 10 }, () => ai.fauxAssistantMessage([], { stopReason: "error", errorMessage: "HTTP 503" })),
    ai.fauxAssistantMessage("Finished"),
  ]);
  const running = f.instance.prompt("First");
  t.after(async () => { f.lease.resolve(); await running; await f.instance.close(); });
  await until(() => f.snapshot()?.turns[0]?.status === "unanswered");
  await f.instance.control({ type: "submit", requestId: "follow-up", mode: "followUp", prompt: "Retry now" });
  await until(() => ["done", "unanswered"].includes(f.snapshot()?.turns[1]?.status ?? ""));
  const retries = f.snapshot().records.filter(row => row.kind === "project.retry");
  assert.ok(!JSON.stringify(retries).includes("insufficient_quota"));
  assert.equal(f.snapshot().turns[1]!.status, "done");
  assert.equal(f.faux.state.callCount, 12);
  assert.equal(retries.length, 10);
});

test("a throttled response with partial output exposes the same cooldown as an empty response", async t => {
  const f = session({ compaction: { enabled: false } });
  f.faux.setResponses([{ ...ai.fauxAssistantMessage("Already shown", { stopReason: "error", errorMessage: "HTTP 429" }),
    projectRetryAfterMs: 300 } as ai.AssistantMessage, ai.fauxAssistantMessage("Continued")]);
  const running = f.instance.prompt("Start");
  t.after(async () => { f.lease.resolve(); await running; await f.instance.close(); });
  await until(() => f.snapshot()?.turns[0]?.status === "done");
  const items = f.snapshot().turns[0]!.items.filter(item => item.metadata?.partType === "retry");
  assert.equal(items.length, 1);
  assert.equal(typeof (items[0]!.content as { retryAt?: number }).retryAt, "number");
});

test("a suspended generation retains its 429 deadline without charging another retry", { timeout: 5000 }, async t => {
  const database = `throttle:${crypto.randomUUID()}`;
  const first = session({ compaction: { enabled: false } }, database);
  first.instance.models.streamSimple = () => { throw Object.assign(new Error("Too many requests"), { status: 429,
    headers: new Headers({ "Retry-After": "1" }) }); };
  const running = first.instance.prompt("Continue");
  t.after(async () => { first.suspend.resolve(); await running; await first.instance.close(); });
  await until(() => !!first.snapshot()?.records.some(record => record.kind === "project.retry"));
  const { retryAt } = first.snapshot().records.find(record => record.kind === "project.retry")!.data as { retryAt: number };
  assert.ok(retryAt > Date.now());
  const retryDeadline = (snapshot: AgentSessionSnapshot) => (snapshot.turns[0]?.items.find(item => item.metadata?.partType === "retry")?.content as { retryAt?: number })?.retryAt;
  assert.equal(retryDeadline(first.snapshot()), retryAt);
  first.suspend.resolve(); await running; await first.instance.close();
  const second = session({ compaction: { enabled: false } }, database, true);
  let sentAt = 0;
  second.faux.setResponses([() => { sentAt = Date.now(); return ai.fauxAssistantMessage("Finished"); }]);
  const resumed = second.instance.prompt("Reattach");
  t.after(async () => { second.lease.resolve(); await resumed; await second.instance.close(); });
  await until(() => second.snapshot()?.turns[0]?.status === "done");
  assert.ok(sentAt >= retryAt - 5);
  assert.equal(retryDeadline(second.snapshot()), retryAt);
  assert.equal(second.faux.state.callCount, 1);
  assert.equal(second.snapshot().records.filter(record => record.kind === "project.retry").length, 1);
});

test("a user stop interrupts a durable rate-limit wait before the next model request", { timeout: 5000 }, async t => {
  const f = session({ compaction: { enabled: false } });
  let calls = 0;
  f.instance.models.streamSimple = () => { calls++; throw Object.assign(new Error("Too many requests"), { status: 429,
    headers: new Headers({ "Retry-After": "60" }) }); };
  const running = f.instance.prompt("Continue");
  t.after(async () => { f.suspend.resolve(); await running; await f.instance.close(); });
  await until(() => !!f.snapshot()?.records.some(record => record.kind === "project.retry"));
  await f.instance.control({ type: "cancel", requestId: "stop", scope: "foreground" });
  await until(() => f.snapshot()?.turns[0]?.reason === "aborted");
  assert.equal(calls, 1);
});

test("synchronous provider exceptions exhaust exactly ten durable retries", { timeout: 5000 }, async t => {
  const f = session({ compaction: { enabled: false } }); t.after(() => f.instance.close()); f.lease.resolve();
  let calls = 0;
  f.instance.models.streamSimple = () => { calls++; throw Object.assign(new Error("Provider failed"), { status: 501 }); };
  await f.instance.prompt("Continue");
  assert.equal(calls, 11);
  const turn = f.snapshot().turns[0]!;
  assert.equal(turn.status, "unanswered"); assert.equal(turn.reason, "model_error");
  assert.ok(typeof turn.startedAt === "number" && typeof turn.endedAt === "number" && turn.endedAt >= turn.startedAt);
  assert.match(turn.detail ?? "", /501/);
  assert.equal(turn.items.filter(item => item.metadata?.partType === "retry").length, 10);
});

for (const status of [401, 422]) test(`a rejected deferred fetch with HTTP ${status} exhausts the fallback budget`, { timeout: 5000 }, async t => {
  const f = session({ compaction: { enabled: false } }); t.after(() => f.instance.close()); f.lease.resolve();
  f.faux.setResponses(Array.from({ length: 11 }, () => ai.fauxAssistantMessage([], { stopReason: "deferred", deferred: {
    provider: "faux", modelId: "test", api: "faux", id: "deferred-result", pollAfterMs: 0,
  } })));
  let polls = 0;
  f.instance.models.fetchDeferred = async () => { polls++; throw Object.assign(new Error("Provider rejected request"), { status }); };
  await f.instance.prompt("Continue");
  assert.equal(f.faux.state.callCount, 11); assert.equal(polls, 11);
  assert.equal(f.snapshot().turns[0]!.status, "unanswered");
  assert.match(f.snapshot().turns[0]!.detail ?? "", new RegExp(String(status)));
});

test("a rejected transient deferred fetch enters the persisted generation retry policy", { timeout: 5000 }, async t => {
  const f = session({ compaction: { enabled: false } }); t.after(() => f.instance.close()); f.lease.resolve();
  f.faux.setResponses([ai.fauxAssistantMessage([], { stopReason: "deferred", deferred: {
    provider: "faux", modelId: "test", api: "faux", id: "deferred-result", pollAfterMs: 0,
  } }), ai.fauxAssistantMessage("Recovered")]);
  let polls = 0;
  f.instance.models.fetchDeferred = async () => { polls++; throw new Error("Poll failed", { cause: { code: "ETIMEDOUT" } }); };
  await f.instance.prompt("Continue");
  assert.equal(f.instance.state.errorMessage, undefined);
  assert.equal(f.snapshot().turns[0]!.status, "done");
  assert.equal(f.faux.state.callCount, 2); assert.equal(polls, 1);
  assert.equal(f.snapshot().turns[0]!.items.filter(item => item.metadata?.partType === "retry").length, 1);
});

test("web-search observer errors remain fatal even when their text resembles a transport failure", { timeout: 5000 }, async t => {
  const f = session({ compaction: { enabled: false } }); t.after(() => f.instance.close()); f.lease.resolve();
  let calls = 0;
  f.instance.subscribe(event => { if (event.type === "project_web_search" as string) throw new Error("Connection error in search observer"); });
  f.instance.models.streamSimple = (...args) => {
    calls++;
    const source = ai.createAssistantMessageEventStream();
    void (async () => {
      try {
        await (args[2] as AgentSearchStreamOptions)?.onAgentWebSearch?.({ id: "search", status: "running", query: "Inspect", sources: [] });
        source.push({ type: "done", reason: "stop", message: ai.fauxAssistantMessage("Finished") });
      } catch (cause) {
        source.push({ type: "error", reason: "error", error: ai.fauxAssistantMessage([], { stopReason: "error", errorMessage: String(cause) }) });
      }
      source.end();
    })();
    return source;
  };
  await assert.rejects(f.instance.prompt("Search"), /search observer/);
  assert.equal(calls, 1);
});

test("host suspension preserves an active generation and resumes committed text without replaying tools", { timeout: 10_000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-host-suspend-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = path.join(directory, "session.sqlite");
  const first = session({ compaction: { enabled: false } }, database);
  first.instance.requestId = "original";
  let tools = 0, requests = 0;
  first.instance.state.tools = [{ name: "inspect", label: "Inspect", description: "Test", parameters: ai.Type.Object({}),
    execute: async () => { tools++; return { content: [ai.fauxText("Inspected")], details: {} }; } }];
  first.faux.setResponses([ai.fauxAssistantMessage([ai.fauxToolCall("inspect", {})], { stopReason: "toolUse" })]);
  const base = first.instance.models.streamSimple.bind(first.instance.models);
  first.instance.models.streamSimple = (...args) => {
    if (requests++ === 0) return base(...args);
    const stream = ai.createAssistantMessageEventStream();
    const partial = ai.fauxAssistantMessage("Before restart", { stopReason: "pending" });
    stream.push({ type: "text_delta", contentIndex: 0, delta: "Before restart", partial });
    args[2]!.signal!.addEventListener("abort", () => {
      stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted" } }); stream.end();
    }, { once: true });
    return stream;
  };
  const running = first.instance.prompt("Inspect"); void running.catch(() => undefined);
  t.after(async () => { first.suspend.resolve(); await running; await first.instance.close(); });
  await until(() => first.snapshot()?.turns[0]?.items.some(item => item.content === "Before restart") === true);
  first.suspend.resolve(); await running; await first.instance.close();
  const second = session({ compaction: { enabled: false } }, database, true);
  second.instance.requestId = "original";
  second.faux.setResponses([ai.fauxAssistantMessage("Finished")]);
  const resumed = second.instance.prompt("Do not submit this bootstrap"); void resumed.catch(() => undefined);
  t.after(async () => { second.lease.resolve(); await resumed; await second.instance.close(); });
  await until(() => second.snapshot()?.turns[0]?.status === "done");
  assert.equal(tools, 1); assert.equal(second.faux.state.callCount, 1);
  assert.equal(second.snapshot().turns.length, 1);
  assert.equal(second.snapshot().turns[0]!.prompt, "Inspect");
  assert.match(JSON.stringify(second.snapshot().turns[0]!.items), /Before restart/);
  const retry = second.snapshot().turns[0]!.items.find(item => item.metadata?.partType === "retry");
  assert.equal((retry?.content as { kind?: string })?.kind, "recovery");
  assert.ok(second.snapshot().records.some(record => record.kind === "project.retry" && (record.data as { kind?: string })?.kind === "recovery"));
});

for (const partial of [false, true]) test(`a follow-up exposes retry exhaustion with its durable failure reason (partial=${partial})`, async t => {
  const f = session({ compaction: { enabled: false } });
  f.faux.setResponses([ai.fauxAssistantMessage("First answer")]);
  const running = f.instance.prompt("First"); void running.catch(() => undefined);
  t.after(async () => { f.lease.resolve(); await running; await f.instance.close(); });
  await until(() => f.snapshot()?.turns[0]?.status === "done");
  f.faux.setResponses(Array.from({ length: 11 }, () => ai.fauxAssistantMessage(partial ? "Partial" : [], { stopReason: "aborted", errorMessage: "aborted" })));
  await f.instance.control({ type: "submit", requestId: "follow-up", prompt: "Continue", mode: "followUp" });
  await until(() => f.snapshot()?.turns[1]?.status === "unanswered");
  const failed = f.snapshot().turns[1]!;
  assert.equal(failed.reason, "model_error"); assert.match(failed.detail ?? "", /connection lost/);
  assert.equal(failed.items.filter(item => item.metadata?.partType === "retry").length, 10);
  assert.equal((failed.items.find(item => item.metadata?.partType === "retry")?.content as { kind?: string })?.kind, "dropped");
  assert.equal(f.snapshot().turns[0]!.status, "done");
  await f.instance.control({ type: "snapshot", requestId: "read-failure" });
  assert.deepEqual(f.snapshot().turns[1], failed);
});

function reportScriptedUsage(instance: DurableAgent, messages: ai.AssistantMessage[]): void {
  const streamSimple = instance.models.streamSimple.bind(instance.models);
  let index = 0;
  instance.models.streamSimple = (...args) => {
    const usage = messages[index++]!.usage;
    const source = streamSimple(...args), stream = ai.createAssistantMessageEventStream();
    void (async () => {
      for await (const event of source) {
        if (event.type === "done") event.message.usage = usage;
        else if (event.type === "error") event.error.usage = usage;
        stream.push(event);
      }
      stream.end(await source.result());
    })();
    return stream;
  };
}

test("fork search activities stay in their own turn and never stream into the root answer", async t => {
  const { instance, faux, lease, snapshot } = session({ compaction: { enabled: false } });
  faux.setResponses([ai.fauxAssistantMessage("Root answer"), ai.fauxAssistantMessage("Fork answer")]);
  const base = instance.models.streamSimple.bind(instance.models);
  let call = 0;
  instance.models.streamSimple = (...args) => {
    const search = { id: `search-${++call}`, status: "success" as const, query: `Query ${call}`,
      sources: [{ url: `https://example.test/${call}`, title: `Source ${call}` }] };
    const source = base(...args), stream = ai.createAssistantMessageEventStream();
    void (async () => {
      await (args[2] as AgentSearchStreamOptions)?.onAgentWebSearch?.(search);
      for await (const event of source) {
        if (event.type === "done") (event.message as AgentSearchMessage).projectWebSearch = {
          api: "anthropic-messages", searches: [search], sources: search.sources, native: [{ encrypted_content: "opaque-data" }],
        };
        stream.push(event);
      }
      stream.end(await source.result());
    })();
    return stream;
  };
  const live: string[] = [];
  instance.subscribe(event => { if (event.type === "project_web_search" as string) live.push((event as unknown as { search: { id: string } }).search.id); });
  instance.requestId = "root-search";
  const running = instance.prompt("Search root");
  t.after(async () => { lease.resolve(); await running; await instance.close(); });
  await until(() => snapshot()?.turns.some(turn => turn.status === "done"));
  const root = snapshot().turns.find(turn => turn.requestId === "root-search")!;
  const fork = await instance.control({ type: "fork", requestId: "fork-search", entryId: root.answerId! });
  await instance.control({ type: "submit", requestId: "child-search", targetId: fork.forkId, prompt: "Search fork", mode: "followUp" });
  await until(() => snapshot().turns.some(turn => turn.requestId === "child-search" && turn.status === "done"));
  assert.deepEqual(live, ["search-1"]);
  const child = snapshot().turns.find(turn => turn.requestId === "child-search")!;
  assert.match(JSON.stringify(child.items), /Query 2|Source 2/);
  assert.doesNotMatch(JSON.stringify(child.items), /opaque-data|encrypted_content/);
  assert.doesNotMatch(JSON.stringify(root.items), /Query 2/);
});

test("retry records stay between interrupted and resumed text in live and reopened turns", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-session-retry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = path.join(directory, "session.sqlite"), first = session({ compaction: { enabled: false } }, database);
  first.faux.setResponses([
    ai.fauxAssistantMessage("Before interruption", { stopReason: "error", errorMessage: "terminated" }),
    ai.fauxAssistantMessage("After first retry", { stopReason: "error", errorMessage: "terminated" }),
    ai.fauxAssistantMessage("Final answer"),
  ]);
  first.instance.requestId = "retry-turn";
  const running = first.instance.prompt("Continue after interruptions");
  t.after(async () => { first.lease.resolve(); await running; await first.instance.close(); });
  await until(() => first.snapshot()?.turns.some(turn => turn.status === "done"));
  const items = first.snapshot().turns.find(turn => turn.requestId === "retry-turn")!.items;
  assert.deepEqual(items.map(item => item.metadata?.partType), ["text", "retry", "text", "retry", "text"]);
  const retries = items.filter(item => item.metadata?.partType === "retry");
  assert.equal(new Set(retries.map(item => item.id)).size, 2);
  assert.ok(retries.every(item => item.collapsed));
  assert.deepEqual(retries.map(item => {
    const content = item.content as { attempt: number; maxAttempts: number; reason: string };
    return [content.attempt, content.maxAttempts, content.reason];
  }), [[1, 10, "terminated"], [2, 10, "terminated"]]);
  first.lease.resolve(); await running; await first.instance.close();
  const reopened = session({ compaction: { enabled: false } }, database);
  reopened.instance.requestId = "retry-turn"; reopened.lease.resolve();
  t.after(() => reopened.instance.close());
  await reopened.instance.prompt("Continue after interruptions");
  assert.equal(reopened.faux.state.callCount, 0);
  assert.deepEqual(reopened.snapshot().turns.find(turn => turn.requestId === "retry-turn")!.items, items);
});

for (const partial of [false, true]) test(`a 502 followed by an unknown interrupted tool call recovers without replaying committed tools (partial=${partial})`, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-session-upstream-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = path.join(directory, "session.sqlite"), first = session({ compaction: { enabled: false } }, database);
  const errorMessage = "Upstream response stream was interrupted";
  let tools = 0;
  first.instance.state.tools = [{ name: "inspect", label: "Inspect", description: "Inspect", parameters: ai.Type.Object({}),
    execute: async () => { tools++; return { content: [ai.fauxText("Committed result")], details: {} }; } }];
  first.faux.setResponses([
    ai.fauxAssistantMessage([ai.fauxToolCall("inspect", {})], { stopReason: "toolUse" }),
    ai.fauxAssistantMessage([], { stopReason: "error", errorMessage: "502 Upstream service temporarily unavailable" }),
    ai.fauxAssistantMessage([...(partial ? [ai.fauxThinking("Retained reasoning"), ai.fauxText("Before interruption")] : []),
      { ...ai.fauxToolCall("inspect", {}), id: "incomplete-call" }], { stopReason: "error", errorMessage }),
    request => {
      assert.match(JSON.stringify(request.messages), /Committed result/);
      if (partial) {
        assert.match(JSON.stringify(request.messages), /Before interruption/);
        assert.match(JSON.stringify(request.messages), /Retained reasoning/);
      }
      assert.doesNotMatch(JSON.stringify(request.messages), /incomplete-call/);
      return ai.fauxAssistantMessage("Finished");
    },
  ]);
  first.instance.requestId = "upstream-turn";
  const running = first.instance.prompt("Inspect and finish"); void running.catch(() => undefined);
  t.after(async () => { first.lease.resolve(); await running; await first.instance.close(); });
  await until(() => first.snapshot()?.turns[0]?.status === "done");
  assert.equal(tools, 1);
  assert.equal(first.faux.state.callCount, 4);
  const turn = first.snapshot().turns[0]!;
  const retries = turn.items.filter(item => item.metadata?.partType === "retry");
  assert.equal(retries.length, 2);
  assert.deepEqual(retries.map(item => (item.content as { attempt: number }).attempt), [1, 2]);
  assert.equal(turn.items.filter(item => item.metadata?.partType === "tool").length, 1);
  const retry = retries[1]!.content as { attempt: number; maxAttempts: number; kind: string; reason: string };
  assert.equal(retry.attempt, 2); assert.equal(retry.maxAttempts, 10); assert.equal(retry.kind, "dropped");
  assert.ok(retry.reason.includes(errorMessage));
  first.lease.resolve(); await running; await first.instance.close();
  const reopened = session({ compaction: { enabled: false } }, database);
  reopened.instance.requestId = "upstream-turn"; reopened.lease.resolve();
  t.after(() => reopened.instance.close());
  await reopened.instance.prompt("Inspect and finish");
  assert.equal(reopened.faux.state.callCount, 0);
  assert.deepEqual(reopened.snapshot().turns[0]!.items, turn.items);
});

for (const errorMessage of ["未知供应商错误", "", undefined, "401 Unauthorized", "quota exceeded"])
for (const partial of [false, true]) test(`model errors (${String(errorMessage)}) exhaust ten retries and expose the original reason (partial=${partial})`, async t => {
  const f = session({ compaction: { enabled: false } });
  f.faux.setResponses(Array.from({ length: 11 }, () => ai.fauxAssistantMessage(partial ? "Partial" : [], { stopReason: "error", errorMessage })));
  const running = f.instance.prompt("Continue"); void running.catch(() => undefined);
  t.after(async () => { f.lease.resolve(); await running; await f.instance.close(); });
  await until(() => f.snapshot()?.turns[0]?.status === "unanswered");
  const turn = f.snapshot().turns[0]!;
  assert.equal(turn.reason, "model_error"); assert.ok(turn.detail?.includes(errorMessage || "Model request failed"));
  assert.equal(f.faux.state.callCount, 11);
  assert.equal(turn.items.filter(item => item.metadata?.partType === "retry").length, 10);
});

for (const recovers of [false, true]) test(`model errors do not advance queued inputs before success (recovers=${recovers})`, async t => {
  const f = session({ compaction: { enabled: false } }), gate = latch();
  const base = f.instance.models.streamSimple.bind(f.instance.models);
  let calls = 0;
  f.instance.models.streamSimple = (...args) => {
    if (++calls > 1) return base(...args);
    const stream = ai.createAssistantMessageEventStream();
    void gate.promise.then(() => {
      const error = ai.fauxAssistantMessage("Retained partial", { stopReason: "error", errorMessage: "未识别的错误" });
      stream.push({ type: "error", reason: "error", error }); stream.end(error);
    });
    return stream;
  };
  f.faux.setResponses(recovers ? [request => {
    assert.doesNotMatch(JSON.stringify(request.messages), /Queued question/);
    assert.match(JSON.stringify(request.messages), /Retained partial/);
    return ai.fauxAssistantMessage("Recovered answer");
  }, request => {
    assert.match(JSON.stringify(request.messages), /Queued question/);
    return ai.fauxAssistantMessage("Queued answer");
  }] : Array.from({ length: 10 }, () => ai.fauxAssistantMessage([], { stopReason: "error", errorMessage: "未识别的错误" })));
  f.instance.requestId = "initial";
  const run = f.instance.prompt("Original question");
  t.after(async () => { gate.resolve(); f.lease.resolve(); await run; await f.instance.close(); });
  await until(() => calls === 1);
  await f.instance.control({ type: "submit", requestId: "queued", prompt: "Queued question", mode: "followUp" });
  gate.resolve();
  await until(() => f.snapshot()?.turns.some(turn => turn.requestId === (recovers ? "queued" : "initial") && turn.status === (recovers ? "done" : "unanswered")));
  assert.equal(calls, recovers ? 3 : 11);
  if (!recovers) assert.equal(f.snapshot().turns.find(turn => turn.requestId === "queued")?.status, "queued");
});

test("session retry counters restart after successful tool requests and preserve both records on replay", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-session-retry-reset-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = path.join(directory, "session.sqlite"), first = session({ compaction: { enabled: false } }, database);
  first.instance.state.tools = [{ name: "inspect", label: "Inspect", description: "Test", parameters: ai.Type.Object({}),
    execute: async () => ({ content: [ai.fauxText("Inspected")], details: {} }) }];
  first.faux.setResponses([
    ai.fauxAssistantMessage("First partial", { stopReason: "error", errorMessage: "terminated" }),
    ai.fauxAssistantMessage([ai.fauxToolCall("inspect", {})], { stopReason: "toolUse" }),
    ai.fauxAssistantMessage("Second partial", { stopReason: "error", errorMessage: "terminated" }),
    ai.fauxAssistantMessage("Finished"),
  ]);
  first.instance.requestId = "retry-reset";
  const running = first.instance.prompt("Inspect");
  t.after(async () => { first.lease.resolve(); await running; await first.instance.close(); });
  await until(() => first.snapshot()?.turns.some(turn => turn.status === "done"));
  const items = first.snapshot().turns.find(turn => turn.requestId === "retry-reset")!.items;
  const retries = items.filter(item => item.metadata?.partType === "retry");
  assert.equal(new Set(retries.map(item => item.id)).size, 2);
  assert.deepEqual(retries.map(item => (item.content as { attempt: number }).attempt), [1, 1]);
  first.lease.resolve(); await running; await first.instance.close();
  const reopened = session({ compaction: { enabled: false } }, database);
  reopened.instance.requestId = "retry-reset"; reopened.lease.resolve();
  t.after(() => reopened.instance.close());
  await reopened.instance.prompt("Inspect");
  assert.equal(reopened.faux.state.callCount, 0);
  assert.deepEqual(reopened.snapshot().turns.find(turn => turn.requestId === "retry-reset")!.items, items);
});

test("turn usage and live context isolate forks, cached tool rounds and temporary repository replay", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-session-usage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = path.join(directory, "session.sqlite"), first = session({ compaction: { enabled: false } }, database);
  first.instance.state.tools = [{ name: "echo", label: "Echo", description: "Return a result", parameters: ai.Type.Object({}),
    execute: async () => ({ content: [ai.fauxText("Tool result")], details: {} }) }];
  const input = [441, 1395, 3812, 1741, 3105, 775, 1151];
  const output = [140, 181, 226, 170, 298, 863, 206];
  const cached = [3328, 3328, 4352, 7680, 8960, 11776, 12288];
  const answer = ai.fauxAssistantMessage("Hello");
  answer.usage = { ...answer.usage, input: 3642, output: 113, totalTokens: 3755 };
  const rounds = input.map((tokens, index) => {
    const message = ai.fauxAssistantMessage(index < 6 ? [ai.fauxToolCall("echo", {})] : "Fork answer", { stopReason: index < 6 ? "toolUse" : "stop" });
    message.usage = { ...message.usage, input: tokens, output: output[index]!, cacheRead: cached[index]!, totalTokens: tokens + output[index]! + cached[index]! };
    return message;
  });
  reportScriptedUsage(first.instance, [answer, ...rounds]);
  first.faux.setResponses([answer, ...rounds]);
  first.instance.requestId = "hello";
  const running = first.instance.prompt("Hello");
  t.after(async () => { first.lease.resolve(); await running; await first.instance.close(); });
  await until(() => first.snapshot()?.turns.some(turn => turn.status === "done"));
  const initial = first.snapshot().turns[0]!;
  const fork = await first.instance.control({ type: "fork", requestId: "fork", entryId: initial.answerId! });
  await until(() => first.snapshot().contexts.some(scope => scope.conversationId === fork.forkId));
  assert.deepEqual(first.snapshot().contexts.find(scope => scope.conversationId === fork.forkId)?.contextUsage, { used: 3755, total: 100_000, source: "provider" });
  await first.instance.control({ type: "submit", requestId: "fork-input", targetId: fork.forkId, prompt: "Inspect", mode: "followUp" });
  await until(() => first.snapshot().turns.some(turn => turn.requestId === "fork-input" && turn.status === "done"));
  const root = first.snapshot().turns.find(turn => turn.requestId === "hello")!;
  const child = first.snapshot().turns.find(turn => turn.requestId === "fork-input")!;
  assert.equal(root.usage?.totalTokens, 3755); assert.equal(root.usage?.calls, 1);
  assert.equal(child.usage?.totalTokens, 66216); assert.equal(child.usage?.calls, 7);
  assert.equal(child.usage?.cachedInputTokens, 51712);
  assert.equal(root.usage!.totalTokens + child.usage!.totalTokens, 69971);
  assert.deepEqual(first.snapshot().contexts.find(scope => scope.conversationId === 1)?.contextUsage, { used: 3755, total: 100_000, source: "provider" });
  assert.deepEqual(first.snapshot().contexts.find(scope => scope.conversationId === fork.forkId)?.contextUsage, { used: 13645, total: 100_000, source: "provider" });
  first.lease.resolve(); await running; await first.instance.close();
  const reopened = session({ compaction: { enabled: false } }, database);
  reopened.instance.requestId = "hello"; reopened.lease.resolve();
  t.after(() => reopened.instance.close());
  await reopened.instance.prompt("Hello");
  assert.equal(reopened.faux.state.callCount, 0);
  assert.deepEqual(reopened.snapshot().turns.map(turn => turn.usage), first.snapshot().turns.map(turn => turn.usage));
  assert.deepEqual(reopened.snapshot().contexts.map(scope => scope.contextUsage), first.snapshot().contexts.map(scope => scope.contextUsage));
});

test("session context updates after follow-up, compaction and reset without using summary billing", async t => {
  const { instance, faux, lease, snapshot } = session({ compaction: { enabled: false, keepRecentTokens: 1 } });
  const response = (text: string, tokens: number) => {
    const message = ai.fauxAssistantMessage(text);
    message.usage = { ...message.usage, input: tokens - 100, output: 100, reasoning: 65, totalTokens: tokens }; return message;
  };
  const responses = [response("First answer", 3755), response("Follow-up answer", 8000), response("Short summary", 6000)];
  reportScriptedUsage(instance, responses); faux.setResponses(responses);
  instance.requestId = "first"; const run = instance.prompt("Hello");
  t.after(async () => { lease.resolve(); await run; await instance.close(); });
  await until(() => snapshot()?.turns.some(turn => turn.status === "done"));
  await instance.control({ type: "submit", requestId: "follow", prompt: "Continue", mode: "followUp" });
  await until(() => snapshot().turns.some(turn => turn.requestId === "follow" && turn.status === "done"));
  assert.deepEqual(snapshot().contexts[0]?.contextUsage, { used: 8000, total: 100_000, source: "provider" });
  assert.equal(snapshot().turns.find(turn => turn.requestId === "first")?.usage?.totalTokens, 3755);
  await instance.control({ type: "compact", requestId: "compact" });
  await until(() => !snapshot().tasks.length && snapshot().records.some(record => record.kind === "pi.compaction"));
  const compacted = snapshot().contexts[0]!.contextUsage!;
  assert.equal(compacted.source, "estimate");
  assert.ok(compacted.used > 0 && compacted.used < 3755, "the summary request's 6000 billed tokens do not calibrate the compacted history");
  assert.equal(snapshot().turns.find(turn => turn.requestId === "follow")?.usage?.totalTokens, 8000);
  assert.ok(snapshot().records.some(record => record.kind === "project.compaction-usage"));
  await instance.control({ type: "reset", requestId: "reset" });
  await until(() => snapshot().contexts[0]?.contextUsage?.used === 0);
  assert.deepEqual(snapshot().contexts[0]?.contextUsage, { used: 0, total: 100_000, source: "estimate" });
  assert.equal(snapshot().turns[0]?.usage?.totalTokens, 3755);
});

test("turn billing includes failed model responses and its own compaction but never copied history", () => {
  const message = ai.fauxAssistantMessage("Failed", { stopReason: "error" });
  message.usage = { ...message.usage, input: 100, output: 20, cacheRead: 30, cacheWrite: 40, reasoning: 10, totalTokens: 0 };
  const entries = [
    { kind: "project.context", model: [message] },
    { kind: "pi.assistant", model: [message] },
    { kind: "project.compaction-usage", data: { requestId: "this-turn", usage: message.usage } },
    { kind: "project.compaction-usage", data: { requestId: "other-turn", usage: message.usage } },
  ] as unknown as Parameters<typeof projectSessionUsage>[0];
  assert.deepEqual(projectSessionUsage(entries, "this-turn"), { inputTokens: 200, outputTokens: 40, totalTokens: 380,
    cachedInputTokens: 60, cacheCreationTokens: 80, reasoningTokens: 20, calls: 2 });
});

test("an observer failure settles running tools, queued inputs and independent forks before reporting failure", { timeout: 15_000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-session-failure-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = path.join(directory, "session.sqlite");
  const first = session({}, database);
  let entered = 0, aborted = 0;
  first.instance.state.tools = [{ name: "wait", label: "Wait", description: "Wait for cancellation", replay: "safe", parameters: ai.Type.Object({ fail: ai.Type.Boolean() }),
    execute: async (_id, args, signal, update) => {
      entered++;
      if ((args as { fail: boolean }).fail) update?.({ content: [ai.fauxText("Working")], details: {} });
      await new Promise<void>(resolve => {
        const stop = () => { aborted++; resolve(); };
        if (signal?.aborted) stop(); else signal?.addEventListener("abort", stop, { once: true });
      });
      return { content: [ai.fauxText("Stopped")], details: {} };
    } }];
  let failedProjection = 0;
  first.instance.subscribe(event => {
    if ((event as { type: string }).type === "project_session" && entered === 2 && failedProjection < 4) {
      failedProjection++; throw new Error("projection unavailable");
    }
  });
  first.faux.setResponses([ai.fauxAssistantMessage("First answer"),
    ai.fauxAssistantMessage([ai.fauxToolCall("wait", { fail: false })], { stopReason: "toolUse" }),
    ai.fauxAssistantMessage([ai.fauxToolCall("wait", { fail: true })], { stopReason: "toolUse" }),
    ai.fauxAssistantMessage("Must not continue"),
  ]);
  first.instance.requestId = "first";
  const run = first.instance.prompt("Hello");
  const failed = assert.rejects(run, error => {
    assert.ok(!(error instanceof AggregateError), error instanceof AggregateError ? String(error.errors) : undefined);
    assert.match(String(error), /projection unavailable/); return true;
  });
  t.after(async () => { first.lease.resolve(); await run.catch(() => undefined); await first.instance.close(); });
  await until(() => first.snapshot()?.turns.some(turn => turn.status === "done"));
  const fork = await first.instance.control({ type: "fork", requestId: "fork", entryId: first.snapshot().turns[0]!.answerId! });
  await first.instance.control({ type: "submit", requestId: "fork-run", targetId: fork.forkId, prompt: "Wait", mode: "followUp" });
  await until(() => entered === 1);
  await first.instance.control({ type: "submit", requestId: "fork-queued", targetId: fork.forkId, prompt: "Must not run", mode: "followUp" });
  await first.instance.control({ type: "submit", requestId: "root-run", prompt: "Fail", mode: "followUp" });
  await failed;
  assert.equal(entered, 2); assert.equal(aborted, 2); assert.equal(first.faux.state.callCount, 3);
  assert.deepEqual(first.snapshot().tasks, []);
  assert.equal(first.snapshot().foreground, false); assert.equal(first.snapshot().backgroundCount, 0);
  assert.ok(first.snapshot().turns.filter(turn => turn.requestId !== "first").every(turn => turn.status === "unanswered"));
  assert.ok(first.snapshot().history.every(task => task.stopping === false));
  await first.instance.close();
  const reopened = session({}, database);
  t.after(() => reopened.instance.close());
  reopened.lease.resolve(); reopened.instance.requestId = "first";
  await reopened.instance.prompt("Hello");
  assert.equal(reopened.faux.state.callCount, 0);
  assert.equal(reopened.instance.state.errorMessage, "projection unavailable");
  assert.deepEqual(reopened.snapshot().tasks, []);
});

test("session commands persist plans, isolate forks and context resets, and reject conflicting request identities", async t => {
  const { instance, faux, lease, snapshot } = session();
  faux.setResponses([ai.fauxAssistantMessage("First"), ai.fauxAssistantMessage("Fork answer"), ai.fauxAssistantMessage("New context")]);
  instance.requestId = "first";
  const run = instance.prompt("Hello");
  t.after(async () => { lease.resolve(); await run; await instance.close(); });
  await until(() => snapshot()?.turns.some(turn => turn.status === "done"));
  const initial = snapshot().turns[0]!;
  const plan = { type: "plan" as const, requestId: "plan", expectedVersion: 0, items: [{ id: "one", text: "Review", status: "in_progress" as const }] };
  await instance.control(plan);
  await instance.control(plan);
  await until(() => snapshot().plan.version === 1);
  assert.equal(snapshot().plan.version, 1);
  await assert.rejects(() => instance.control({ ...plan, items: [] }), /already used/);
  const command = { type: "fork" as const, requestId: "fork", entryId: initial.answerId! };
  const fork = await instance.control(command);
  assert.equal((await instance.control(command)).forkId, fork.forkId);
  await until(() => snapshot().conversations.length === 2);
  assert.equal(snapshot().conversations.length, 2);
  assert.equal(snapshot().contexts.find(context => context.conversationId === fork.forkId)?.plan.version, 0);
  await instance.control({ type: "submit", requestId: "fork-input", targetId: fork.forkId, prompt: "Fork", mode: "followUp" });
  await until(() => snapshot().turns.some(turn => turn.requestId === "fork-input" && turn.status === "done"));
  await instance.control({ type: "reset", requestId: "reset", handoff: "Start fresh" });
  await instance.control({ type: "submit", requestId: "fresh", prompt: "New", mode: "followUp" });
  await until(() => snapshot().turns.some(turn => turn.requestId === "fresh" && turn.status === "done"));
  assert.equal(snapshot().epoch, 1);
  assert.equal(snapshot().turns.find(turn => turn.requestId === "first")?.items.filter(item => item.contentType === "markdown").map(item => item.content).join(""), "First");
  assert.equal(faux.state.callCount, 3);
});

test("an idle steer starts a new turn and owns subsequent compaction without duplicating it on the prior reply", async t => {
  const { instance, faux, lease, snapshot } = session({ compaction: { keepRecentTokens: 1 } });
  faux.setResponses([ai.fauxAssistantMessage("First"), ai.fauxAssistantMessage("Second"), ai.fauxAssistantMessage("Summary")]);
  instance.requestId = "first"; const run = instance.prompt("First input");
  t.after(async () => { lease.resolve(); await run; await instance.close(); });
  await until(() => snapshot()?.turns.some(turn => turn.status === "done"));
  await instance.control({ type: "submit", requestId: "idle-steer", prompt: "Second input", mode: "steer" });
  await until(() => snapshot().turns.some(turn => turn.requestId === "idle-steer" && turn.status === "done"));
  const second = snapshot().turns.find(turn => turn.requestId === "idle-steer")!;
  assert.equal(second.mode, "followUp");
  assert.equal(second.items.map(item => item.content).join(""), "Second");
  await instance.control({ type: "compact", requestId: "later-compact" });
  await until(() => snapshot().records.some(record => record.kind === "pi.compaction"));
  assert.deepEqual(snapshot().turns.filter(turn => turn.items.some(item => item.metadata?.partType === "compaction"))
    .map(turn => turn.requestId), ["idle-steer"]);
  assert.equal(snapshot().turns[0]?.items.map(item => item.content).join(""), "First");
});

test("Temporary repository reopens configuration, plans and command receipts without replaying completed work", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-session-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = path.join(directory, "session.sqlite"), first = session({}, database);
  first.faux.setResponses([ai.fauxAssistantMessage("Persisted")]); first.instance.requestId = "persisted";
  const initial = first.instance.prompt("Hello");
  await until(() => first.snapshot()?.turns.some(turn => turn.status === "done"));
  const timing = { startedAt: first.snapshot().turns[0]!.startedAt, endedAt: first.snapshot().turns[0]!.endedAt };
  assert.ok(typeof timing.startedAt === "number" && typeof timing.endedAt === "number" && timing.endedAt >= timing.startedAt);
  const itemTiming = first.snapshot().turns[0]!.items[0]!.metadata!;
  assert.ok(typeof itemTiming.startedAt === "number" && typeof itemTiming.endedAt === "number" && itemTiming.endedAt >= itemTiming.startedAt);
  await first.instance.control({ type: "configure", requestId: "config", expectedVersion: 0, effort: "high" });
  const plan = { type: "plan" as const, requestId: "plan", expectedVersion: 0, items: [{ id: "a", text: "Keep this", status: "completed" as const }] };
  await first.instance.control(plan);
  const forkCommand = { type: "fork" as const, requestId: "fork", entryId: first.snapshot().turns[0]!.answerId! };
  const fork = await first.instance.control(forkCommand);
  const owner = first.snapshot().ownerId;
  first.lease.resolve(); await initial; await first.instance.close();
  const second = session({}, database); second.instance.requestId = "persisted";
  const reopened = second.instance.prompt("Hello");
  t.after(async () => { second.lease.resolve(); await reopened; await second.instance.close(); });
  await until(() => second.snapshot()?.turns.some(turn => turn.status === "done"));
  assert.notEqual(second.snapshot().ownerId, owner);
  assert.equal(second.snapshot().configuration.effort, "high");
  assert.deepEqual(second.snapshot().plan.items, plan.items);
  assert.deepEqual(await second.instance.control(forkCommand), fork);
  assert.equal(second.faux.state.callCount, 0);
  assert.deepEqual({ startedAt: second.snapshot().turns[0]!.startedAt, endedAt: second.snapshot().turns[0]!.endedAt }, timing);
  assert.deepEqual(second.snapshot().turns[0]!.items[0]!.metadata, itemTiming);
  assert.ok(second.snapshot().receipts.some(receipt => receipt.requestId === "config"));
  const remove = { type: "delete" as const, requestId: "delete", targetId: fork.forkId };
  await second.instance.control(remove); await second.instance.control(remove);
  await until(() => second.snapshot().conversations.length === 1);
  assert.equal(second.snapshot().conversations.length, 1);
  await assert.rejects(() => second.instance.control({ type: "submit", targetId: fork.forkId, requestId: "deleted-input", prompt: "No", mode: "followUp" }), /deleted/);
});

test("foreground cancellation leaves a background subagent alive and cancelling its owner prevents reporting", async t => {
  const { instance, faux, lease, snapshot } = session({ subagents: { tools: ["wait"], maxAgents: 1 } });
  let childEntered = false;
  instance.state.tools = [{ name: "wait", label: "Wait", description: "Wait for cancellation", replay: "safe", parameters: ai.Type.Object({}),
    execute: async (_id, _args, signal) => {
      childEntered = true;
      await new Promise<void>(resolve => { if (signal?.aborted) resolve(); else signal?.addEventListener("abort", () => resolve(), { once: true }); });
      return { content: [{ type: "text", text: "Cancelled" }], details: {} };
    } }];
  const reply = (request: ai.TranscriptContext) => {
    if (request.messages.some(message => message.role === "user" && message.content === "Child wait")) return ai.fauxAssistantMessage([ai.fauxToolCall("wait", {})], { stopReason: "toolUse" });
    if (!request.messages.some(message => message.role === "toolResult")) return ai.fauxAssistantMessage([ai.fauxToolCall("subagent", { task: "Child wait", background: true })], { stopReason: "toolUse" });
    return ai.fauxAssistantMessage("Parent finished");
  };
  faux.setResponses([reply, reply, reply, reply]);
  instance.requestId = "parent"; const run = instance.prompt("Delegate");
  t.after(async () => { lease.resolve(); await instance.control({ type: "cancel", requestId: "cleanup", scope: "all" }); await run; await instance.close(); });
  await until(() => childEntered && snapshot()?.turns.some(turn => turn.requestId === "parent" && turn.status === "done"));
  const child = snapshot().conversations.find(conversation => conversation.parentId === snapshot().conversationId)!;
  await assert.rejects(() => instance.control({ type: "configure", requestId: "escape-model", targetId: child.id, expectedVersion: 0,
    model: { provider: "faux", modelId: "other" } }), /not allowed/);
  await instance.control({ type: "configure", requestId: "child-effort", targetId: child.id, expectedVersion: 0, effort: "low" });
  await instance.control({ type: "cancel", requestId: "foreground", scope: "foreground" });
  assert.ok(snapshot().tasks.some(task => task.toolName === "wait"));
  const delegation = snapshot().tasks.find(task => task.kind === "project.delegation")!;
  await instance.control({ type: "cancel", requestId: "stop-child", scope: "task", taskId: delegation.id });
  await until(() => snapshot().tasks.length === 0);
  const stopped = snapshot().turns.find(turn => turn.conversationId === child.id)!;
  assert.equal(stopped.status, "unanswered"); assert.equal(stopped.reason, "aborted");
  assert.ok(typeof stopped.startedAt === "number" && typeof stopped.endedAt === "number" && stopped.endedAt >= stopped.startedAt);
  assert.equal(snapshot().tasks.length, 0);
  assert.equal(snapshot().turns.filter(turn => turn.requestId.startsWith("report:")).length, 0);
});

for (const sqlite of [false, true]) test(`cancelled tasks stop showing stopping after settling in ${sqlite ? "temporary repository" : "memory"}`, async t => {
  const directory = sqlite ? await mkdtemp(path.join(tmpdir(), "agent-cancel-")) : undefined;
  if (directory) t.after(() => rm(directory, { recursive: true, force: true }));
  const database = directory && path.join(directory, "session.sqlite");
  const first = session({}, database), cleanup = latch();
  let entered = false;
  first.instance.state.tools = [{ name: "wait", label: "Wait", description: "Wait for cancellation", replay: "safe", parameters: ai.Type.Object({}),
    execute: async (_id, _args, signal) => {
      entered = true;
      await new Promise<void>(resolve => { if (signal?.aborted) resolve(); else signal?.addEventListener("abort", () => resolve(), { once: true }); });
      await cleanup.promise;
      return { content: [{ type: "text", text: "Stopped" }], details: {} };
    } }];
  first.faux.setResponses([ai.fauxAssistantMessage([ai.fauxToolCall("wait", {})], { stopReason: "toolUse" })]);
  first.instance.requestId = "cancelled";
  const run = first.instance.prompt("Start");
  t.after(async () => { cleanup.resolve(); first.lease.resolve(); await run; await first.instance.close(); });
  await until(() => entered && first.snapshot()?.tasks.some(task => task.toolName === "wait"));
  const taskId = first.snapshot().tasks.find(task => task.toolName === "wait")!.id;
  const stopped = first.instance.control({ type: "cancel", requestId: "stop", scope: "foreground" });
  await until(() => first.snapshot().tasks.some(task => task.id === taskId && task.stopping));
  cleanup.resolve(); await stopped;
  await until(() => first.snapshot().tasks.length === 0);
  assert.equal(first.snapshot().tasks.length, 0);
  assert.equal(first.snapshot().history.find(task => task.id === taskId)?.status, "aborted");
  assert.ok(first.snapshot().history.every(task => !task.stopping));
  if (database) {
    first.lease.resolve(); await run; await first.instance.close();
    const second = session({}, database); second.instance.requestId = "cancelled";
    const reopened = second.instance.prompt("Start");
    t.after(async () => { second.lease.resolve(); await reopened; await second.instance.close(); });
    await until(() => second.snapshot()?.history.some(task => task.id === taskId));
    assert.equal(second.snapshot().tasks.length, 0);
    assert.equal(second.snapshot().history.find(task => task.id === taskId)?.status, "aborted");
    assert.ok(second.snapshot().history.every(task => !task.stopping));
    assert.equal(second.faux.state.callCount, 0);
  }
});

test("nested native tools preserve caller restrictions, task ownership and approval checks", async t => {
  let executions = 0;
  const { instance, faux, lease, snapshot } = session({ nativeTools: [
    { name: "hidden", callers: ["tools"], description: "Restricted nested tool", parameters: ai.Type.Object({}), replay: "safe",
      execute: async () => { executions++; return { output: [{ type: "text", text: "Hidden" }] }; } },
    { name: "outer", callers: ["model"], description: "Calls the restricted tool", parameters: ai.Type.Object({}), replay: "safe",
      execute: async (_args, api, context) => {
        const result = await api.executeTool("hidden", {}, context, { key: "read" });
        return { output: [{ type: "text", text: JSON.stringify(result.structuredOutput ?? result.diagnostics) }], isError: result.isError };
      } },
  ] });
  const checked: string[] = [];
  instance.beforeToolCall = async ({ toolCall }) => { checked.push(toolCall.name); return toolCall.name === "hidden" ? { block: true, reason: "Approval denied" } : undefined; };
  faux.setResponses([request => {
    const offered = request.messages.flatMap(message => message.role === "system" ? message.toolsAdded?.map(tool => tool.name) ?? [] : []);
    assert.ok(offered.includes("outer")); assert.ok(!offered.includes("hidden"));
    return ai.fauxAssistantMessage([ai.fauxToolCall("outer", {})], { stopReason: "toolUse" });
  }, ai.fauxAssistantMessage("Done")]);
  instance.requestId = "nested"; const run = instance.prompt("Nested");
  t.after(async () => { lease.resolve(); await run; await instance.close(); });
  await until(() => snapshot()?.turns.some(turn => turn.status === "done"));
  assert.equal(executions, 0);
  assert.deepEqual(checked, ["outer", "hidden"]);
  const nested = snapshot().history.find(task => task.toolName === "hidden")!;
  assert.ok(nested.parentId);
  assert.deepEqual(nested.arguments, {});
  assert.equal(snapshot().history.find(task => task.id === nested.parentId)?.toolName, "outer");
});

for (const used of [899_999, 900_000, 901_000]) test(`durable turns show automatic compaction at the million-token window boundary (${used})`, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "session-compaction-"));
  const database = path.join(directory, "agent.sqlite");
  const { instance, faux, lease, snapshot } = session({}, database);
  const summary = latch();
  let summaries = 0;
  instance.state.contextWindow = 1_000_000;
  instance.state.messages = [{ role: "user", content: "Old history " + "x".repeat(50_000), timestamp: 1 },
    ai.fauxAssistantMessage("Earlier work")];
  instance.state.tools = [{ name: "inspect", label: "Inspect", description: "Inspect", parameters: ai.Type.Object({}),
    execute: async () => ({ content: [ai.fauxText("ok")], details: {} }) }];
  instance.models.completeSimple = async () => {
    summaries++;
    await summary.promise;
    return ai.fauxAssistantMessage("Finished inspecting the project.");
  };
  const inspect = ai.fauxAssistantMessage([ai.fauxToolCall("inspect", {})], { stopReason: "toolUse" });
  // The pending "[tool result] ok" contributes another four tokens to the Core check.
  inspect.usage = { ...inspect.usage, input: 200, cacheRead: used - 304, output: 100, totalTokens: used - 4 };
  const answer = ai.fauxAssistantMessage("Done");
  answer.usage = { ...answer.usage, input: 600, output: 10, totalTokens: 610 };
  reportScriptedUsage(instance, [inspect, answer]);
  const expected = used >= 900_000;
  faux.setResponses([inspect, request => {
    assert.equal(JSON.stringify(request.messages).includes("Finished inspecting the project."), expected);
    return answer;
  }]);
  instance.requestId = "inspect";
  const run = instance.prompt("Inspect the project");
  t.after(async () => {
    summary.resolve(); lease.resolve(); await run; await instance.close();
    await rm(directory, { recursive: true, force: true });
  });
  const rows = (state?: AgentSessionSnapshot) => state?.turns.find(turn => turn.requestId === "inspect")?.items
    .filter(item => item.metadata?.partType === "compaction") ?? [];
  let liveId: string | undefined;
  if (expected) {
    await until(() => rows(snapshot()).some(item => item.metadata?.status === "running"));
    liveId = rows(snapshot())[0]!.id;
    assert.equal(rows(snapshot())[0]!.metadata?.reason, "threshold");
  }
  summary.resolve();
  await until(() => snapshot()?.turns.some(turn => turn.status === "done"));
  assert.equal(summaries, Number(expected));
  assert.equal(faux.state.callCount, 2);
  const completed = rows(snapshot());
  assert.equal(completed.length, Number(expected));
  if (expected) {
    assert.equal(completed[0]?.id, liveId);
    assert.deepEqual(completed[0]?.content, { type: "compaction", status: "success", auto: true, summary: "Finished inspecting the project." });
    assert.deepEqual(snapshot().turns[0]?.items.map(item => item.metadata?.partType), ["tool", "compaction", "text"]);
    assert.deepEqual(snapshot().contexts[0]?.contextUsage, { used: 610, total: 1_000_000, source: "provider" });
  }
  lease.resolve(); await run; await instance.close();
  const reopened = session({}, database);
  reopened.instance.requestId = "inspect"; reopened.lease.resolve();
  t.after(() => reopened.instance.close());
  await reopened.instance.prompt("Inspect the project");
  assert.equal(reopened.faux.state.callCount, 0);
  assert.deepEqual(rows(reopened.snapshot()), completed);
});

for (const outcome of ["failed", "aborted", "no cut"] as const) test(`durable compaction never reports an uncommitted summary as successful (${outcome})`, async t => {
  const { instance, faux, lease, snapshot } = session({ compaction: { enabled: false, keepRecentTokens: outcome === "no cut" ? 50_000 : 1 } });
  faux.setResponses([ai.fauxAssistantMessage("Original answer")]);
  const release = latch();
  instance.models.completeSimple = async (_model, _context, options) => {
    if (outcome === "aborted") {
      options?.signal?.addEventListener("abort", release.resolve, { once: true });
      if (!options?.signal?.aborted) await release.promise;
    }
    return ai.fauxAssistantMessage("Incomplete summary", { stopReason: "length" });
  };
  instance.requestId = "first";
  const run = instance.prompt("Read the previous task");
  t.after(async () => { release.resolve(); lease.resolve(); await run; await instance.close(); });
  await until(() => snapshot()?.turns.some(turn => turn.status === "done"));
  const before = snapshot().contexts[0]?.contextUsage;
  const { taskId } = await instance.control({ type: "compact", requestId: "compact" });
  if (outcome === "aborted") {
    await until(() => snapshot().turns[0]?.items.some(item => item.metadata?.partType === "compaction" && item.metadata.status === "running"));
    await instance.control({ type: "cancel", requestId: "stop", scope: "task", taskId });
  }
  await until(() => snapshot().history.some(task => task.id === taskId));
  const rows = snapshot().turns[0]!.items.filter(item => item.metadata?.partType === "compaction");
  assert.deepEqual(rows.map(item => item.metadata?.status), outcome === "no cut" ? [] : [outcome]);
  assert.ok(!JSON.stringify(rows).includes("Incomplete summary"));
  if (outcome === "failed") assert.match(String((rows[0]?.content as { error?: string }).error), /token limit/);
  assert.deepEqual(snapshot().contexts[0]?.contextUsage, before);
  assert.ok(!snapshot().records.some(record => record.kind === "pi.compaction"));
});

test("manual durable compaction is a deduplicated background task and preserves visible answers", async t => {
  const { instance, faux, lease, snapshot } = session({ compaction: { keepRecentTokens: 10, reserveTokens: 100, backgroundTokens: 0 } });
  const longAnswer = "Historical answer. ".repeat(100);
  faux.setResponses([ai.fauxAssistantMessage(longAnswer), ai.fauxAssistantMessage("Recent answer"), ai.fauxAssistantMessage("Historical summary")]);
  instance.requestId = "first"; const run = instance.prompt("First question");
  t.after(async () => { lease.resolve(); await run; await instance.close(); });
  await until(() => snapshot()?.turns.some(turn => turn.status === "done"));
  await instance.control({ type: "submit", requestId: "second", prompt: "Recent question", mode: "followUp" });
  await until(() => snapshot().turns.some(turn => turn.requestId === "second" && turn.status === "done"));
  const command = { type: "compact" as const, requestId: "compact" };
  const receipt = await instance.control(command);
  assert.deepEqual(await instance.control(command), receipt);
  await until(() => snapshot().history.some(task => task.id === receipt.taskId && task.status === "completed"));
  assert.ok(snapshot().records.some(record => record.kind === "pi.compaction"));
  assert.equal(snapshot().turns[0]?.items.map(item => item.content).join(""), longAnswer);
  const second = snapshot().turns.find(turn => turn.requestId === "second")!;
  assert.deepEqual(second.items.map(item => item.content), ["Recent answer",
    { type: "compaction", status: "success", auto: false, summary: "Historical summary" }]);
  assert.equal(second.usage?.calls, 1);
  assert.equal(faux.state.callCount, 3);
  assert.ok(JSON.stringify(instance.state.messages).includes("Historical summary"));
});

test("tool history resolves reused call ids against each task's committed assistant entry", async t => {
  const { instance, faux, lease, snapshot } = session({ nativeTools: ["first_read", "second_read"].map(name => ({
    name, description: name, parameters: ai.Type.Object({ path: ai.Type.String() }), replay: "safe" as const,
    execute: async args => ({ output: [{ type: "text" as const, text: String((args as { path: string }).path) }] }),
  })) });
  faux.setResponses([
    ai.fauxAssistantMessage([ai.fauxToolCall("first_read", { path: "first.txt" }, { id: "reused" })], { stopReason: "toolUse" }),
    ai.fauxAssistantMessage([ai.fauxToolCall("second_read", { path: "second.txt" }, { id: "reused" })], { stopReason: "toolUse" }),
    ai.fauxAssistantMessage("Done"),
  ]);
  const starts: { id: string; tool: string; args: unknown }[] = [], ends: string[] = [];
  instance.subscribe(event => {
    if (event.type === "tool_execution_start") starts.push({ id: event.toolCallId, tool: event.toolName, args: event.args });
    if (event.type === "tool_execution_end") ends.push(event.toolCallId);
  });
  instance.requestId = "history"; const run = instance.prompt("Inspect both files");
  t.after(async () => { lease.resolve(); await run; await instance.close(); });
  await until(() => snapshot()?.turns.some(turn => turn.status === "done"));
  assert.deepEqual(snapshot().history.filter(task => task.kind === "pi.tool").map(task => ({ name: task.toolName, arguments: task.arguments })), [
    { name: "first_read", arguments: { path: "first.txt" } },
    { name: "second_read", arguments: { path: "second.txt" } },
  ]);
  assert.deepEqual(starts.map(({ tool, args }) => ({ tool, args })), [
    { tool: "first_read", args: { path: "first.txt" } }, { tool: "second_read", args: { path: "second.txt" } },
  ]);
  assert.equal(new Set(starts.map(call => call.id)).size, 2);
  assert.deepEqual(ends, starts.map(call => call.id));
});

test("the durable inbox steers at a tool boundary, withdraws follow ups and never answers a queued input twice", async t => {
  const { instance, faux, lease, snapshot } = session();
  const tool = latch(); let entered = false;
  instance.state.tools = [{ name: "gate", label: "Gate", description: "Barrier", replay: "safe", parameters: ai.Type.Object({}),
    execute: async () => { entered = true; await tool.promise; return { content: [{ type: "text", text: "Ready" }], details: {} }; } }];
  let seen = "";
  faux.setResponses([ai.fauxAssistantMessage([ai.fauxToolCall("gate", {})], { stopReason: "toolUse" }), request => {
    seen = JSON.stringify(request.messages); return ai.fauxAssistantMessage("Steered");
  }, ai.fauxAssistantMessage("Next")]);
  instance.requestId = "first"; const run = instance.prompt("Start");
  t.after(async () => { tool.resolve(); lease.resolve(); await run; await instance.close(); });
  await until(() => entered);
  await assert.rejects(() => instance.control({ type: "submit", requestId: "rejected", prompt: "Reject", mode: "reject" }), /busy/i);
  await instance.control({ type: "submit", requestId: "steer", prompt: "Use detail", mode: "steer" });
  await instance.control({ type: "submit", requestId: "withdraw-me", prompt: "Skip", mode: "followUp" });
  const withdrawn = await instance.control({ type: "withdraw", requestId: "withdraw", inputId: "withdraw-me" });
  assert.equal(withdrawn.status, "aborted");
  const next = { type: "submit" as const, requestId: "next", prompt: "Next", mode: "followUp" as const };
  await instance.control(next); await instance.control(next);
  await until(() => snapshot().turns.some(turn => turn.requestId === "next"));
  const queued = snapshot().turns.find(turn => turn.requestId === "next")!;
  assert.equal(queued.status, "queued"); assert.equal(queued.startedAt, undefined); assert.equal(queued.endedAt, undefined);
  tool.resolve();
  await until(() => snapshot().turns.some(turn => turn.requestId === "next" && turn.status === "done"));
  assert.match(seen, /Use detail/); assert.doesNotMatch(seen, /Skip/);
  assert.equal(snapshot().turns.filter(turn => turn.requestId === "next").length, 1);
  assert.equal(faux.state.callCount, 3);
});

for (const sqlite of [false, true]) test(`queued promotion preserves input identity and images in ${sqlite ? "temporary repository" : "memory"}`, async t => {
  const directory = sqlite ? await mkdtemp(path.join(tmpdir(), "agent-promote-")) : undefined;
  const database = directory && path.join(directory, "session.sqlite");
  let current = session({}, database);
  const { instance, faux, snapshot } = current;
  const gate = latch(); let entered = false, seen = "";
  instance.state.tools = [{ name: "gate", label: "Gate", description: "Barrier", replay: "safe", parameters: ai.Type.Object({}),
    execute: async () => { entered = true; await gate.promise; return { content: [{ type: "text", text: "Ready" }], details: {} }; } }];
  faux.setResponses([ai.fauxAssistantMessage([ai.fauxToolCall("gate", {})], { stopReason: "toolUse" }), request => {
    seen = JSON.stringify(request.messages); return ai.fauxAssistantMessage("Steered");
  }, ai.fauxAssistantMessage("Next answer")]);
  instance.requestId = "first"; let run = instance.prompt("Start");
  t.after(async () => {
    gate.resolve(); current.lease.resolve(); await run; await current.instance.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  await until(() => entered);
  await instance.control({ type: "submit", requestId: "next", prompt: "Next queued input", mode: "followUp" });
  await instance.control({ type: "submit", requestId: "urgent", prompt: "Urgent image", mode: "followUp", images: [{ data: "AA==", mimeType: "image/png" }] });
  const command = { type: "promote" as const, requestId: "send-now", inputId: "urgent" };
  const receipt = await instance.control(command);
  assert.equal(receipt.status, "accepted");
  assert.deepEqual(await instance.control(command), receipt);
  await until(() => snapshot().turns.find(turn => turn.requestId === "urgent")?.mode === "steer");
  assert.equal(snapshot().turns.find(turn => turn.requestId === "urgent")?.mode, "steer");
  assert.equal(snapshot().turns.find(turn => turn.requestId === "next")?.mode, "followUp");
  assert.equal((await instance.control({ type: "promote", requestId: "already-placed", inputId: "first" })).status, "already_placed");
  assert.equal(faux.state.callCount, 1);
  gate.resolve();
  await until(() => snapshot().turns.some(turn => turn.requestId === "next" && turn.status === "done"));
  assert.match(seen, /Urgent image/); assert.match(seen, /AA==/); assert.doesNotMatch(seen, /Next queued input/);
  assert.equal(snapshot().turns.filter(turn => turn.requestId === "urgent").length, 1);
  assert.equal(snapshot().turns.find(turn => turn.requestId === "urgent")?.mode, "steer");
  assert.equal((await instance.control({ type: "promote", requestId: "already-done", inputId: "urgent" })).status, "settled");
  assert.equal(faux.state.callCount, 3);
  if (database) {
    current.lease.resolve(); await run; await instance.close();
    current = session({}, database); current.instance.requestId = "first"; run = current.instance.prompt("Start");
    await until(() => current.snapshot()?.turns.some(turn => turn.requestId === "next" && turn.status === "done"));
    assert.deepEqual(await current.instance.control(command), receipt);
    assert.equal(current.snapshot().turns.find(turn => turn.requestId === "urgent")?.mode, "steer");
    assert.equal(current.faux.state.callCount, 0);
  }
});

test("subagent turn timing exists before a client opens it and remains fixed after tools finish", async t => {
  const f = session({ subagents: { tools: ["wait"], maxAgents: 1 }, compaction: { enabled: false } });
  const gate = latch(); let entered = false;
  f.instance.state.tools = [{ name: "wait", label: "Wait", description: "Wait", replay: "safe", parameters: ai.Type.Object({}),
    execute: async () => { entered = true; await gate.promise; return { content: [ai.fauxText("Finished waiting")], details: {} }; } }];
  const response = (request: ai.TranscriptContext) => {
    const child = request.messages.some(message => message.role === "user" && message.content === "Timed child");
    if (request.messages.some(message => message.role === "toolResult")) return ai.fauxAssistantMessage(child ? "Child finished" : "Parent finished");
    return child ? ai.fauxAssistantMessage([ai.fauxToolCall("wait", {})], { stopReason: "toolUse" })
      : ai.fauxAssistantMessage([ai.fauxToolCall("subagent", { task: "Timed child", background: true })], { stopReason: "toolUse" });
  };
  f.faux.setResponses([response, response, response, response, response]);
  const before = Date.now(), run = f.instance.prompt("Delegate");
  t.after(async () => { gate.resolve(); f.lease.resolve(); await run; await f.instance.close(); });
  const child = () => f.snapshot()?.turns.find(turn => turn.conversationId !== f.snapshot().conversationId);
  await until(() => entered && child()?.status === "placed");
  const startedAt = child()!.startedAt;
  assert.ok(typeof startedAt === "number" && startedAt >= before && startedAt <= Date.now());
  assert.equal(child()!.endedAt, undefined);
  await f.instance.control({ type: "snapshot", requestId: "read-running-time" });
  assert.equal(child()!.startedAt, startedAt);
  gate.resolve(); await until(() => child()?.status === "done" && typeof child()?.endedAt === "number");
  const endedAt = child()!.endedAt!;
  assert.ok(endedAt >= startedAt && endedAt <= Date.now());
  await f.instance.control({ type: "snapshot", requestId: "read-finished-time" });
  assert.equal(child()!.startedAt, startedAt); assert.equal(child()!.endedAt, endedAt);
});

test("background subagents have restricted tools and return exactly one durable parent input", async t => {
  const { instance, faux, lease, snapshot } = session({ subagents: { tools: ["read"], maxAgents: 1 } });
  let childTools: string[] = [];
  instance.state.tools = [{ name: "read", label: "Read", description: "Read", replay: "safe", parameters: ai.Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "Read" }], details: {} }) }];
  const response = (request: ai.TranscriptContext): ai.AssistantMessage => {
    const text = JSON.stringify(request.messages);
    if (request.messages.some(message => message.role === "user" && message.content === "Inspect child")) {
      childTools = request.messages.flatMap(message => message.role === "system" ? message.toolsAdded?.map(tool => tool.name) ?? [] : []);
      return ai.fauxAssistantMessage("Child result");
    }
    if (!text.includes('"role":"toolResult"')) return ai.fauxAssistantMessage([ai.fauxToolCall("subagent", { task: "Inspect child", background: true })], { stopReason: "toolUse" });
    return ai.fauxAssistantMessage("Parent answer");
  };
  faux.setResponses([response, response, response, response, response]);
  instance.requestId = "parent"; const run = instance.prompt("Delegate");
  t.after(async () => { lease.resolve(); await run; await instance.close(); });
  await until(() => snapshot()?.turns.some(turn => turn.requestId.startsWith("report:") && turn.status === "done"));
  assert.deepEqual(childTools, ["read"]);
  assert.equal(snapshot().turns.filter(turn => turn.requestId.startsWith("report:")).length, 1);
  assert.equal([...snapshot().tasks, ...snapshot().history].filter(task => task.kind === "project.subagents-idle").length, 0,
    "An individually delivered result already wakes its parent; an idle notice must not start another model turn");
  assert.equal(snapshot().conversations.length, 2);
  assert.equal(snapshot().usage.length, 2);
});

for (const override of [false, true]) test(`subagents advertise usable models and finish with inherited or allowed credentials (override=${override})`, async t => {
  const f = session({ subagents: { tools: ["read"], ...(override ? { models: [{ provider: "faux", modelId: "other" }, { provider: "missing", modelId: "unavailable" }] } : {}) } });
  const modelIds: string[] = [];
  const stream = f.instance.models.streamSimple.bind(f.instance.models);
  f.instance.models.streamSimple = (...args) => { modelIds.push(args[0].id); return stream(...args); };
  f.instance.state.tools = [{ name: "read", label: "Read", description: "Read", parameters: ai.Type.Object({}),
    execute: async () => ({ content: [ai.fauxText("Read")], details: {} }) }];
  const respond = (request: ai.TranscriptContext): ai.AssistantMessage => {
    if (request.messages.some(message => message.role === "user" && message.content === "Child task")) return ai.fauxAssistantMessage("Child finished");
    if (request.messages.some(message => message.role === "toolResult")) return ai.fauxAssistantMessage("Parent finished");
    const tool = request.messages.flatMap(message => message.role === "system" ? message.toolsAdded ?? [] : []).find(tool => tool.name === "subagent")!;
    assert.match(tool.description, /Omit model to inherit/);
    assert.match(tool.description, /read/);
    const properties = (tool.parameters as { properties: Record<string, unknown> }).properties;
    assert.equal("model" in properties, override);
    if (override) {
      assert.match(JSON.stringify(properties.model), /other/);
      assert.doesNotMatch(JSON.stringify(properties.model), /unavailable/);
    } else assert.match(tool.description, /Model overrides are disabled/);
    return ai.fauxAssistantMessage([ai.fauxToolCall("subagent", { task: "Child task", ...(override ? { model: { provider: "faux", modelId: "other" } } : {}) })], { stopReason: "toolUse" });
  };
  f.faux.setResponses(Array.from({ length: 5 }, () => respond));
  const run = f.instance.prompt("Delegate");
  t.after(async () => { f.lease.resolve(); await run; await f.instance.close(); });
  await until(() => f.snapshot()?.turns.some(turn => turn.status === "done" && !turn.requestId.startsWith("delegate:")));
  assert.equal(f.snapshot().conversations.length, 2);
  assert.deepEqual(modelIds, ["test", override ? "other" : "test", "test"]);
  assert.equal([...f.snapshot().tasks, ...f.snapshot().history].filter(task => task.kind === "project.subagents-idle").length, 0,
    "A foreground child's waiting tool round already continues its parent");
});

test("a rejected child model explains recovery and a corrected delegation completes in the same turn", async t => {
  const f = session({ subagents: { tools: [] } });
  f.faux.setResponses([
    ai.fauxAssistantMessage([ai.fauxToolCall("subagent", { task: "Child task", model: { provider: "faux", modelId: "other" } })], { stopReason: "toolUse" }),
    request => {
      const error = request.messages.find(message => message.role === "toolResult");
      assert.ok(error && error.isError);
      assert.match(JSON.stringify(error), /Omit model to inherit/);
      return ai.fauxAssistantMessage([ai.fauxToolCall("subagent", { task: "Child task" })], { stopReason: "toolUse" });
    },
    ai.fauxAssistantMessage("Child finished"),
    request => {
      assert.match(JSON.stringify(request.messages), /Child finished/);
      return ai.fauxAssistantMessage("Task completed");
    },
  ]);
  const run = f.instance.prompt("Delegate and recover");
  t.after(async () => { f.lease.resolve(); await run; await f.instance.close(); });
  await until(() => f.snapshot()?.turns.some(turn => turn.status === "done" && !turn.requestId.startsWith("delegate:")));
  assert.equal(f.snapshot().conversations.length, 2);
  assert.equal(f.faux.state.callCount, 4);
});

test("a padded background delegation is approved as one start, never as a result read", async t => {
  const f = session({ subagents: { tools: [] } });
  const approvals: unknown[] = [];
  f.instance.beforeToolCall = async ({ args }) => { approvals.push(args); return undefined; };
  const start = { task: "Check the guide", background: true };
  let children = 0;
  f.faux.setResponses([
    ai.fauxAssistantMessage([ai.fauxToolCall("subagent", { ...start, resultTaskId: 1, resultOffset: 0,
      resultLimit: 2800, resultHash: "0".repeat(64) })], { stopReason: "toolUse" }),
    ...Array.from({ length: 5 }, () => (request: ai.TranscriptContext) => {
      if (request.messages.some(message => message.role === "user" && message.content === start.task)) children++;
      return ai.fauxAssistantMessage("Done");
    }),
  ]);
  const run = f.instance.prompt("Delegate");
  t.after(async () => { f.lease.resolve(); await run; await f.instance.close(); });
  await until(() => f.snapshot()?.turns.some(turn => turn.mode === "report" && turn.status === "done"));
  assert.deepEqual(approvals, [start]);
  assert.equal(children, 1);
  assert.equal(f.snapshot().history.filter(task => task.kind === "project.delegation").length, 1);
});

test("ambiguous selectors, stale hashes and invalid continuations cannot start children", async t => {
  const f = session({ subagents: { tools: [] } });
  const mixed = { task: "Do not run", background: true, resultTaskId: 1, resultOffset: 0, resultLimit: 2800, resultHash: "0".repeat(64) };
  const calls = [{ ...mixed, resultHash: "a".repeat(64) }, { ...mixed, resultOffset: 1 }, { ...mixed, resultTaskId: 12345 },
    { ...mixed, task: "", background: false }, { task: "Do not run", resultLimit: 1 }];
  let errors: boolean[] = [];
  f.faux.setResponses([ai.fauxAssistantMessage(calls.map(args => ai.fauxToolCall("subagent", args)), { stopReason: "toolUse" }), request => {
    errors = request.messages.filter(message => message.role === "toolResult").map(message => message.isError);
    return ai.fauxAssistantMessage("Stopped");
  }]);
  const run = f.instance.prompt("Reject conflicts");
  t.after(async () => { f.lease.resolve(); await run; await f.instance.close(); });
  await until(() => f.snapshot()?.turns.some(turn => turn.status === "done"));
  assert.deepEqual(errors, calls.map(() => true));
  assert.equal(f.snapshot().conversations.length, 1);
});

test("long subagent results are fully pageable in the same turn without starting another child", async t => {
  const f = session({ subagents: { tools: [] }, compaction: { enabled: false } });
  const answer = `${'中文😀"\\\u0001'.repeat(8000)}END`;
  let recovered = "", reads = 0, childRequests = 0;
  const respond = (request: ai.TranscriptContext): ai.AssistantMessage => {
    if (request.messages.some(message => message.role === "user" && message.content === "Long child")) {
      childRequests++; return ai.fauxAssistantMessage(answer);
    }
    const result = request.messages.filter(message => message.role === "toolResult").at(-1);
    if (!result) return ai.fauxAssistantMessage([ai.fauxToolCall("subagent", { task: "Long child" })], { stopReason: "toolUse" });
    assert.notEqual(result.isError, true);
    const text = result.content.flatMap(block => block.type === "text" ? [block.text] : []).join("");
    const page = JSON.parse(text) as { taskId: number; content: string; resultHash: string; truncated: boolean; nextOffset?: number };
    assert.ok(Buffer.byteLength(text) <= 41_000);
    recovered += page.content; reads++;
    if (!page.truncated) {
      assert.equal((JSON.parse(recovered) as { answer: string }).answer, answer);
      return ai.fauxAssistantMessage("Read all child output");
    }
    return ai.fauxAssistantMessage([ai.fauxToolCall("subagent", {
      resultTaskId: page.taskId, resultOffset: page.nextOffset!, resultHash: page.resultHash,
      ...(reads === 1 && { task: "", background: false, resultLimit: 0 }),
    })], { stopReason: "toolUse" });
  };
  f.faux.setResponses(Array.from({ length: 25 }, () => respond));
  f.instance.requestId = "parent";
  const run = f.instance.prompt("Delegate and read all output");
  t.after(async () => { f.lease.resolve(); await run; await f.instance.close(); });
  await until(() => f.snapshot()?.turns.some(turn => turn.requestId === "parent" && turn.status === "done"));
  assert.equal(childRequests, 1); assert.ok(reads > 1);
  assert.equal(f.snapshot().conversations.length, 2);
  assert.equal(f.snapshot().history.filter(task => task.kind === "project.delegation").length, 1);
});

for (const background of [false, true]) test(`failed subagents report failure to the parent (background=${background})`, async t => {
  const f = session({ subagents: { tools: [] }, compaction: { enabled: false } });
  let failureSeen = false;
  const respond = (request: ai.TranscriptContext): ai.AssistantMessage => {
    if (request.messages.some(message => message.role === "user" && message.content === "Fail child")) {
      return ai.fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 Unauthorized" });
    }
    if (request.messages.some(message => message.role === "user" && typeof message.content === "string" && message.content.startsWith("Subagent failed"))) {
      failureSeen = true; return ai.fauxAssistantMessage("Child failure handled");
    }
    const result = request.messages.filter(message => message.role === "toolResult").at(-1);
    if (!result) return ai.fauxAssistantMessage([ai.fauxToolCall("subagent", { task: "Fail child", background })], { stopReason: "toolUse" });
    if (!background) {
      assert.equal(result.isError, true); assert.match(JSON.stringify(result), /failed|Unauthorized/);
      failureSeen = true;
    }
    return ai.fauxAssistantMessage("Parent continues");
  };
  f.faux.setResponses(Array.from({ length: 30 }, () => respond));
  const run = f.instance.prompt("Handle child failure");
  t.after(async () => { f.lease.resolve(); await run; await f.instance.close(); });
  await until(() => failureSeen && f.snapshot()?.history.some(task => task.kind === "project.delegation" && task.status === "failed"));
});

test("committed command receipts and subsequent controls do not wait for a slow snapshot observer", { timeout: 5000 }, async t => {
  const f = session(), gate = latch();
  f.faux.setResponses([ai.fauxAssistantMessage("First")]);
  f.instance.requestId = "slow-snapshot";
  const run = f.instance.prompt("Hello");
  t.after(async () => { gate.resolve(); f.lease.resolve(); await run; await f.instance.close(); });
  await until(() => f.snapshot()?.turns.some(turn => turn.status === "done"));
  let blocked = false;
  f.instance.subscribe(async event => {
    if ((event as { type: string }).type === "project_session") { blocked = true; await gate.promise; }
  });
  const command = { type: "plan" as const, requestId: "slow-plan", expectedVersion: 0, items: [] };
  const receipt = await f.instance.control(command);
  assert.equal(receipt.status, "accepted");
  await until(() => blocked);
  assert.deepEqual(await f.instance.control(command), receipt);
  const next = await f.instance.control({ ...command, requestId: "next-plan", expectedVersion: 1 });
  assert.equal(next.status, "accepted");
  gate.resolve();
  await until(() => f.snapshot().plan.version === 2);
  assert.equal(f.faux.state.callCount, 1);
});

test("a temporary session projection failure retries and keeps the Agent able to execute the next input", { timeout: 5000 }, async t => {
  const f = session();
  f.faux.setResponses([ai.fauxAssistantMessage("First"), ai.fauxAssistantMessage("Recovered")]);
  f.instance.requestId = "projection-retry";
  const run = f.instance.prompt("Hello");
  t.after(async () => { f.lease.resolve(); await run; await f.instance.close(); });
  await until(() => f.snapshot()?.turns.some(turn => turn.status === "done"));
  let failed = false, recovered = false;
  f.instance.subscribe(event => {
    if ((event as { type: string }).type !== "project_session") return;
    if (!failed) { failed = true; throw new Error("Temporary snapshot delivery failure"); }
    recovered = true;
  });
  const command = { type: "submit" as const, requestId: "after-projection-failure", prompt: "Continue", mode: "followUp" as const };
  assert.equal((await f.instance.control(command)).status, "accepted");
  await until(() => recovered && f.snapshot().turns.some(turn => turn.requestId === command.requestId && turn.status === "done"));
  assert.equal(f.faux.state.callCount, 2);
  assert.equal(f.snapshot().turns.filter(turn => turn.requestId === command.requestId).length, 1);
});

for (const adapter of ["agent", "native"] as const) for (const failure of ["throw", "result"] as const) {
  test(`${adapter} safe tool ${failure} failure retries the same invocation and automatically continues the model`, { timeout: 5000 }, async t => {
    let calls = 0; const ids: string[] = [];
    const execute = (id: string) => {
      ids.push(id);
      if (++calls === 1) {
        if (failure === "throw") throw new Error("Temporary read failure");
        return { content: [ai.fauxText("Temporary read failure")], isError: true };
      }
      return { content: [ai.fauxText("Recovered read")], isError: false };
    };
    const f = session(adapter === "native" ? { nativeTools: [{ name: "safe_read", replay: "safe", description: "Read", parameters: ai.Type.Object({}),
      execute: async (_args, api) => { const result = execute(String(api.callId)); return { output: result.content, isError: result.isError }; } }] } : {});
    if (adapter === "agent") f.instance.state.tools = [{ name: "safe_read", label: "Read", description: "Read", replay: "safe", parameters: ai.Type.Object({}),
      execute: async id => ({ ...execute(id), details: {} }) }];
    f.faux.setResponses([ai.fauxAssistantMessage([ai.fauxToolCall("safe_read", {})], { stopReason: "toolUse" }), request => {
      assert.match(JSON.stringify(request.messages), /Recovered read/); return ai.fauxAssistantMessage("Continued automatically");
    }]);
    f.instance.requestId = `tool-${adapter}-${failure}`; f.lease.resolve();
    t.after(() => f.instance.close());
    await f.instance.prompt("Read and continue");
    assert.equal(calls, 2); assert.equal(new Set(ids).size, 1); assert.equal(f.faux.state.callCount, 2);
    assert.equal(f.snapshot().turns.find(turn => turn.requestId === f.instance.requestId)?.status, "done");
  });
}

test("warm session stays reusable after cancelling a retrying first turn and settles snapshot on receipt", { timeout: 5000 }, async t => {
  const f = session({ compaction: { enabled: false } });
  let calls = 0;
  const streamSimple = f.instance.models.streamSimple.bind(f.instance.models);
  f.instance.models.streamSimple = (...args) => {
    calls++;
    if (calls === 1) {
      throw Object.assign(new Error("Too many requests"), { status: 429, headers: new Headers({ "Retry-After": "60" }) });
    }
    return streamSimple(...args);
  };
  f.faux.setResponses([ai.fauxAssistantMessage("Recovered cleanly")]);
  f.instance.requestId = "warm-cancel-retry";
  const run = f.instance.prompt("First attempt");
  t.after(async () => { f.lease.resolve(); await run; await f.instance.close(); });
  await until(() => !!f.snapshot()?.records.some(record => record.kind === "project.retry"));
  const started = Date.now();
  const receipt = await f.instance.control({ type: "cancel", scope: "all", requestId: "stop-during-retry" });
  const elapsed = Date.now() - started;
  assert.equal(receipt.status, "accepted");
  assert.ok(elapsed < 1000, `Expected cancel during retry to settle promptly, took ${elapsed}ms`);
  assert.equal(calls, 1);
  assert.equal(f.snapshot()?.foreground, false);
  assert.deepEqual(f.snapshot()?.tasks, []);
  const followUp = await f.instance.control({ type: "submit", requestId: "after-warm-cancel", prompt: "Second try", mode: "followUp" });
  assert.equal(followUp.status, "accepted");
  await until(() => f.snapshot()?.turns.some(turn => turn.requestId === "after-warm-cancel" && turn.status === "done"));
  assert.equal(f.snapshot().turns.find(turn => turn.requestId === "after-warm-cancel")?.items.map(item => item.content).join(""), "Recovered cleanly");
  assert.equal(f.instance.state.errorMessage, undefined);
  f.lease.resolve();
  await run;
  assert.equal(f.instance.state.errorMessage, undefined);
});
