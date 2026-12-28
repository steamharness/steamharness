import assert from "node:assert/strict";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { Type } from "@earendil-works/pi-ai";
import { parseAgentEffort, formatAgentEffortLabel, toThinkingLevel } from "../agent/effort";
import { createPiRuntime } from "../agent/pi";
import { createAgentRuntime } from "../agent/runtime";
import { DurableAgent } from "../agent/durable-agent";
import { PersistentResponse, type PersistentTurn } from "../agent/persistent-reasoning";
import type { AgentSessionSnapshot } from "../agent/session-types";
import { HarnessError } from "../workflow/errors";
import { createAgentProjectParamResolver } from "../agent/system-llm";
import { createAgentProjectInput, createAgentProjectParams } from "../agent/project";
import { normalizeProjectParamDeclarations } from "../executor/param-definition";
import { withUserSettings } from "../user-settings";
import { testAgentStorage } from "./runtime-test-storage";

type Item = Record<string, any>;
const model = "gpt-6.3-astra";
const endpoint = { provider: "astra-test", model, apiKind: "openai-responses" as const, apiKey: "offline", baseUrl: "http://127.0.0.1:9/v1" };
const codex = { ...endpoint, modelAttributes: { thinkingLevelMap: { persistent: "codex" } } };
const input = (requestId: string) => ({ errCode: 0, errMessage: "", prompt: requestId, requestId });
const deadline = { type: "reasoning_deadline", id: "rd_original", deadline: "2030-03-17T12:00:00Z", reason: "activated" };
const native = [
  deadline,
  { type: "current_time_reminder", id: "tm_first", current_time: "2030-03-16T12:00:00Z" },
  { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" },
  { type: "clock_call", id: "clock_1", call_id: "call_clock_1" },
  { type: "clock_call_output", id: "clock_out_1", call_id: "call_clock_1", output: "2030-03-16T12:00:05Z" },
  { type: "message", id: "msg_1", role: "assistant", phase: "commentary", status: "completed",
    content: [{ type: "output_text", text: "Checking", annotations: [] }] },
  { type: "function_call", id: "fc_1", call_id: "call_1", name: "inspect_data", arguments: "{}", status: "completed" },
];
const answer = [{ type: "message", id: "msg_answer", role: "assistant", phase: "final_answer", status: "completed",
  content: [{ type: "output_text", text: "Ready", annotations: [] }] }];

function sse(output: Item[], reason?: string): string {
  const status = reason ? "incomplete" : "completed";
  const events = [
    { type: "response.created", response: { id: "resp_id", status: "in_progress" } },
    ...output.flatMap((item, output_index) => [
      { type: "response.output_item.added", output_index, item: { ...item, ...(item.type === "message" && { content: [] }) } },
      { type: "response.output_item.done", output_index, item },
    ]),
    { type: "response." + status, response: { id: "resp_id", status, output, ...(reason && { incomplete_details: { reason } }),
      usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 } } },
  ];
  return events.map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join("");
}

async function serve(t: TestContext, respond: (n: number) => string) {
  const calls: Item[] = [];
  const server = createServer(async (req, res) => {
    const blocks: Buffer[] = [];
    for await (const block of req) blocks.push(block);
    calls.push(JSON.parse(Buffer.concat(blocks).toString()));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(respond(calls.length));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { calls, baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
}

test("Persistent is a separate, opt-in Bot choice for Astra on Responses", async () => {
  assert.equal(parseAgentEffort(" Persistent "), "persistent");
  assert.equal(formatAgentEffortLabel("persistent"), "Persistent");
  assert.equal(toThinkingLevel("ultra"), "max");
  const field = normalizeProjectParamDeclarations(createAgentProjectParams()).params.find(field => field.name === "effort")!;
  assert.equal(field.defaultValue, "high");
  assert.equal(createAgentProjectInput(["--message", "Research", "--effort", "persistent"]).effort, "persistent");
  assert.ok(field.options?.some(option => option.value === "persistent"));
  const pi = await createPiRuntime({ provider: "openai", model });
  assert.deepEqual(pi.supportedThinkingLevels, ["low", "medium", "high", "xhigh", "max", "persistent"]);
  assert.equal(pi.clampThinkingLevel("persistent"), "persistent");
  assert.equal(pi.clampThinkingLevel("max"), "max");
  await assert.rejects(createPiRuntime({ ...endpoint, modelAttributes: { thinkingLevelMap: { max: "persistent" } } }), /mapping a fixed effort/);
  await assert.rejects(createPiRuntime({ ...endpoint, modelAttributes: { thinkingLevelMap: { max: "disabled" } } }), /mapping a fixed effort/);
  for (const options of [{ ...endpoint, apiKind: "anthropic-messages" as const }, { ...endpoint, apiKind: "openai-completions" as const },
    { ...endpoint, model: "gpt-6.2-astra" }, { ...endpoint, modelAttributes: { reasoning: false } },
    { ...endpoint, modelAttributes: { thinkingLevelMap: { persistent: null } } }]) {
    const disabled = await createPiRuntime(options);
    assert.ok(!disabled.supportedThinkingLevels.includes("persistent"));
    assert.throws(() => disabled.clampThinkingLevel("persistent"), /Persistent reasoning requires/);
    const agent = await createAgentRuntime({ ...options, effort: "persistent" });
    try { await assert.rejects(async () => { for await (const _ of agent.run(input("blocked"))) {} }, /Persistent reasoning requires/); }
    finally { await agent.close(); }
  }
});

test("the Bot resolver hides the mode on incompatible models and drops stale Persistent selections", async () => {
  const configured = { id: "astra", name: "Astra", source: "third-party" as const, model, apiKind: endpoint.apiKind,
    apiKey: endpoint.apiKey, baseUrl: endpoint.baseUrl };
  await withUserSettings({ agent: { permissionPolicy: "auto", models: [configured, { ...configured, id: "chat", apiKind: "openai-completions" },
    { ...configured, id: "disabled" }, { model, source: "system", id: "admin-disabled", name: "Built-in", credentialId: "plan" },
    { model, source: "system", id: "unknown", name: "Legacy", credentialId: "plan" },
    { model: "astra-alias", source: "system", id: "alias", name: "Gateway", credentialId: "plan" }], modelAttributes: {
      disabled: { thinkingLevelMap: { persistent: null } }, "admin-disabled": { thinkingLevelMap: { persistent: null } },
      alias: { thinkingLevelMap: { persistent: "persistent" } },
    } } }, async () => {
    const resolve = createAgentProjectParamResolver();
    assert.equal((await resolve({})).params?.effort?.options?.persistent?.visible, true);
    assert.equal((await resolve({ paramValues: { model: "alias" } })).params?.effort?.options?.persistent?.visible, true);
    for (const selected of ["disabled", "chat", "admin-disabled", "unknown"]) {
      const result = await resolve({ paramValues: { model: selected, effort: "persistent" } });
      assert.equal(result.params?.effort?.options?.persistent?.visible, false);
      assert.equal(result.params?.effort?.value, "high");
    }
  });
});

test("Codex Persistent is visible to the Bot only on a declared Responses route", async () => {
  const system = { model, source: "system" as const, id: "system", name: "Astra", credentialId: "plan" };
  await withUserSettings({ agent: { permissionPolicy: "auto", models: [system],
    modelAttributes: { system: codex.modelAttributes } } }, async () => {
    const result = await createAgentProjectParamResolver()({ paramValues: { effort: "persistent" } });
    assert.equal(result.params?.effort?.options?.persistent?.visible, true);
    assert.equal(result.params?.effort?.value, undefined);
  });
  const pi = await createPiRuntime(codex);
  assert.equal(pi.clampThinkingLevel("persistent"), "persistent");
  for (const apiKind of ["anthropic-messages", "openai-completions"] as const) {
    const other = await createPiRuntime({ ...codex, apiKind });
    assert.throws(() => other.clampThinkingLevel("persistent"), /Persistent reasoning requires/);
  }
});

function codexDeadline(body: Item) {
  const instructions = body.input.filter((entry: Item) => entry.role === "developer" &&
    JSON.stringify(entry.content).includes("Task deadline:"));
  assert.equal(instructions.length, 1);
  const text = instructions[0].content[0].text;
  return { now: Date.parse(text.match(/Current time: (\S+)\./)[1]), expires: Date.parse(text.match(/Task deadline: (\S+)\./)[1]) };
}

test("Codex Persistent keeps a single local deadline across tools, retries and recovery without a hosted clock", async t => {
  const tool = native.filter(entry => entry.type === "function_call" || entry.type === "reasoning");
  const { calls, baseUrl } = await serve(t, n => n === 1 ? sse(tool).split("event: response.completed")[0]! : sse(n === 2 ? tool : answer));
  let executed = 0;
  const open = async () => {
    const pi = await createPiRuntime({ ...codex, baseUrl, webSearch: true });
    const agent = new DurableAgent({ models: pi.models, storage: testAgentStorage(t.name), retryDelayMs: 0,
      initialState: { systemPrompt: "Inspect", model: pi.model, thinkingLevel: "persistent", messages: [],
        tools: [{ name: "inspect_data", label: "Inspect", description: "Inspect", parameters: Type.Object({}),
          async execute() { executed++; return { content: [{ type: "text" as const, text: "checked" }], details: {} }; } }] } });
    agent.requestId = "same-goal";
    return agent;
  };
  const first = await open();
  first.beforeToolCall = async () => ({ block: true, reason: "Waiting", pause: new HarnessError({ type: "user_input_required", message: "Approve?" }) });
  try { await first.prompt("Inspect"); } finally { await first.close(); }
  assert.equal(calls.length, 2);
  assert.equal(executed, 0);
  const next = await open();
  t.after(() => next.close());
  await next.prompt("Inspect");
  assert.equal(calls.length, 3);
  assert.equal(executed, 1);
  const original = codexDeadline(calls[0]!);
  assert.equal(original.expires - original.now, 86_400_000);
  for (const body of calls) {
    assert.deepEqual(body.reasoning, { effort: "disabled", summary: "auto" });
    assert.equal(body.store, false);
    assert.ok(body.include.includes("reasoning.encrypted_content"));
    assert.ok(body.tools.some((tool: Item) => tool.type === "web_search"));
    assert.ok(body.tools.some((tool: Item) => tool.name === "inspect_data"));
    assert.doesNotMatch(JSON.stringify(body), /"clock"|reasoning_deadline|codex_deadline/);
    assert.equal(codexDeadline(body).expires, original.expires);
  }
  assert.equal(calls[1]!.input.filter((i: Item) => i.type === "function_call").length, 0);
  assert.equal(calls[2]!.input.filter((i: Item) => i.type === "function_call").length, 1);
  assert.equal(calls[2]!.input.filter((i: Item) => i.type === "function_call_output").length, 1);
});

test("Codex deadlines survive compaction, expire without dispatch, and never become native input items", async () => {
  const pi = await createPiRuntime(codex);
  const saved: Item[] = [];
  const turn: PersistentTurn = { id: "task", async rememberDeadline(deadline) { saved.push(deadline); } };
  const context = { messages: [] };
  const a: Item = { input: [] }, b: Item = { input: [] };
  await new PersistentResponse(turn).apply(a, context, pi.model);
  await new PersistentResponse(turn).apply(b, context, pi.model);
  assert.equal(saved.length, 1);
  assert.equal(codexDeadline(a).expires, codexDeadline(b).expires);
  const nativeModel = (await createPiRuntime(endpoint)).model;
  const nativeBody: Item = { input: [] };
  await new PersistentResponse(turn).apply(nativeBody, context, nativeModel);
  assert.deepEqual(nativeBody.input, []);
  turn.deadline = { type: "codex_deadline", expires: Date.now() - 1 };
  await assert.rejects(new PersistentResponse(turn).apply({}, context, pi.model), /reasoning_deadline_exceeded/);
  assert.equal(saved.length, 1);
});

test("a fixed effort has no Codex instructions and switching back starts a fresh task", async t => {
  const { calls, baseUrl } = await serve(t, () => sse(answer));
  const runtime = await createAgentRuntime({ ...codex, baseUrl, effort: "persistent", retryDelayMs: 0 });
  t.after(() => runtime.close());
  for await (const _ of runtime.run(input("start"))) {}
  for await (const _ of runtime.run({ ...input("regular"), effort: "max" })) {}
  for await (const _ of runtime.run(input("new"))) {}
  assert.equal(calls[1]!.reasoning.effort, "max");
  assert.doesNotMatch(JSON.stringify(calls[1]), /Task deadline:|Persistent mode is active|disabled|experimental/);
  assert.ok(codexDeadline(calls[2]!).expires > codexDeadline(calls[0]!).expires);
});

test("a rejected or downgraded Codex effort never retries with a fixed effort or executes tools", async t => {
  let calls = 0;
  const tool = native.filter(entry => entry.type === "function_call");
  const downgraded = sse(tool).replace('"status":"in_progress"', '"status":"in_progress","reasoning":{"effort":"max"}');
  t.mock.method(globalThis, "fetch", async () => ++calls === 1
    ? Response.json({ error: { param: "reasoning.effort", message: "Invalid value: 'disabled'.", detail: "private" } }, { status: 400 })
    : new Response(downgraded, { headers: { "Content-Type": "text/event-stream" } }));
  for (const expected of [/does not support Persistent reasoning/, /endpoint returned a fixed effort/]) {
    const runtime = await createAgentRuntime({ ...codex, effort: "persistent", retryDelayMs: 0 });
    try {
      await assert.rejects(async () => { for await (const _ of runtime.run(input("declined"))) {} }, (error: Error) => {
        assert.match(error.message, expected);
        assert.doesNotMatch(error.message, /private|403/);
        return true;
      });
    } finally { await runtime.close(); }
  }
  assert.equal(calls, 2);
});

test("a durable tool continuation replays the original deadline and every native output exactly once", async t => {
  const { calls, baseUrl } = await serve(t, n => sse(n === 1 ? native : answer));
  let toolCalls = 0;
  const runtime = await createAgentRuntime({ ...endpoint, baseUrl, retryDelayMs: 0,
    effort: "persistent", webSearch: true, session: {}, storage: testAgentStorage(t.name),
    externalTools: [{ name: "inspect_data", label: "Inspect", description: "Read the fixture", parameters: Type.Object({}),
      async execute() { toolCalls++; return { content: [{ type: "text" as const, text: "local result" }], details: {} }; } }] });
  t.after(() => runtime.close());
  for await (const _ of runtime.run(input("goal"))) {}
  assert.equal(calls.length, 2);
  assert.equal(toolCalls, 1);
  for (const request of calls) {
    assert.equal(request.store, false);
    assert.deepEqual(request.reasoning.experimental.persistent, { deadline: "24h" });
    assert.equal("effort" in request.reasoning, false);
    assert.ok(request.include.includes("reasoning.encrypted_content"));
    assert.ok(request.include.includes("web_search_call.action.sources"));
    assert.equal(request.tools.filter((tool: Item) => tool.type === "clock").length, 1);
    assert.equal(request.tools.filter((tool: Item) => tool.type === "web_search").length, 1);
    assert.ok(request.tools.some((tool: Item) => tool.name === "inspect_data"));
  }
  const continuation = calls[1]!.input as Item[];
  const start = continuation.findIndex(entry => entry.type === "reasoning_deadline");
  assert.deepEqual(continuation.slice(start, start + native.length), native);
  assert.equal(continuation.filter(entry => entry.type === "reasoning_deadline").length, 1);
  assert.equal(continuation.filter(entry => entry.type === "function_call").length, 1);
  assert.ok(continuation.some(entry => entry.type === "function_call_output" && entry.call_id === "call_1" && entry.output === "local result"));
  for await (const _ of runtime.run(input("new goal"))) {}
  assert.equal(calls.length, 3);
  assert.ok(!calls[2]!.input.some((entry: Item) => entry.type === "reasoning_deadline" || entry.type === "clock_call"));
  for await (const _ of runtime.run({ ...input("regular"), effort: "max" })) {}
  assert.equal(calls[3]!.reasoning.effort, "max");
  assert.equal(calls[3]!.reasoning.experimental, undefined);
  assert.ok(!calls[3]!.tools.some((tool: Item) => tool.type === "clock"));
});

test("a lost connection after activation retains the deadline without promoting a failed tool call", async t => {
  const { calls, baseUrl } = await serve(t, n => n === 1 ? sse(native).split("event: response.completed")[0]! : sse(answer));
  const runtime = await createAgentRuntime({ ...endpoint, baseUrl, effort: "persistent", retryDelayMs: 0 });
  t.after(() => runtime.close());
  for await (const _ of runtime.run(input("reconnect"))) {}
  assert.equal(calls.length, 2);
  const retry = calls[1]!.input as Item[];
  assert.deepEqual(retry.filter(entry => entry.type === "reasoning_deadline"), [deadline]);
  assert.ok(!retry.some(entry => entry.type === "function_call"));
});

test("a parked approval resumes under the original deadline after the owner reopens", async t => {
  const { calls, baseUrl } = await serve(t, n => sse(n === 1 ? native : answer));
  let executed = 0;
  const open = async () => {
    const pi = await createPiRuntime({ ...endpoint, baseUrl });
    const agent = new DurableAgent({ models: pi.models, storage: testAgentStorage(t.name), retryDelayMs: 0,
      initialState: { systemPrompt: "Inspect", model: pi.model, thinkingLevel: "persistent", messages: [],
        tools: [{ name: "inspect_data", label: "Inspect", description: "Inspect", parameters: Type.Object({}),
          async execute() { executed++; return { content: [{ type: "text" as const, text: "checked" }], details: {} }; } }] } });
    agent.requestId = "same-goal";
    return agent;
  };
  const first = await open();
  first.beforeToolCall = async () => ({ block: true, reason: "Waiting", pause: new HarnessError({ type: "user_input_required", message: "Approve?" }) });
  try { await first.prompt("Inspect"); } finally { await first.close(); }
  assert.equal(calls.length, 1);
  assert.equal(executed, 0);
  const second = await open();
  t.after(() => second.close());
  await second.prompt("Inspect");
  assert.equal(calls.length, 2);
  assert.equal(executed, 1);
  assert.deepEqual(calls[1]!.input.filter((entry: Item) => entry.type === "reasoning_deadline"), [deadline]);
});

test("live configuration changes apply to the next input and compaction uses a fixed effort", { timeout: 15000 }, async t => {
  const { calls, baseUrl } = await serve(t, n => sse([{ ...answer[0]!, id: "msg_" + n,
    content: [{ type: "output_text", text: n === 1 ? "Historical answer. ".repeat(100) : "Ready", annotations: [] }] }]));
  const pi = await createPiRuntime({ ...endpoint, baseUrl });
  let release!: () => void;
  const lease = new Promise<void>(resolve => { release = resolve; });
  const instance = new DurableAgent({ models: pi.models, sessionLease: lease, retryDelayMs: 0,
    session: { compaction: { keepRecentTokens: 10, reserveTokens: 100, backgroundTokens: 0 } },
    initialState: { systemPrompt: "Inspect", model: pi.model, thinkingLevel: "high", messages: [], tools: [] } });
  let snapshot: AgentSessionSnapshot | undefined;
  instance.subscribe(event => {
    const value = event as unknown as { type: string; snapshot: AgentSessionSnapshot };
    if (value.type === "project_session") snapshot = value.snapshot;
  });
  const until = async (done: (state: AgentSessionSnapshot) => boolean) => {
    const timeout = Date.now() + 5000;
    while (!snapshot || !done(snapshot)) {
      if (Date.now() > timeout) throw new Error("Session did not settle");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  instance.requestId = "first";
  const run = instance.prompt("First");
  t.after(async () => { release(); await run; await instance.close(); });
  await until(state => state.turns.some(turn => turn.status === "done"));
  await instance.control({ type: "configure", requestId: "enable", expectedVersion: 0, effort: "persistent" });
  await instance.control({ type: "submit", requestId: "next", prompt: "Next", mode: "followUp" });
  await until(state => state.turns.some(turn => turn.requestId === "next" && turn.status === "done"));
  assert.equal(snapshot!.configuration.effort, "persistent");
  const receipt = await instance.control({ type: "compact", requestId: "compact" });
  await until(state => state.history.some(task => task.id === receipt.taskId && task.status === "completed"));
  assert.equal(calls.length, 3);
  assert.equal(calls[0]!.reasoning.effort, "high");
  assert.equal(calls[1]!.reasoning.experimental.persistent.deadline, "24h");
  assert.equal(calls[2]!.reasoning.effort, "medium");
  assert.doesNotMatch(JSON.stringify(calls[2]!), /"clock"|"persistent"/);
});

for (const status of [400, 403]) test("a gateway refusing Persistent is terminal (HTTP " + status + ")", async t => {
  let count = 0;
  t.mock.method(globalThis, "fetch", async () => {
    count++;
    return Response.json({ error: { message: "This gateway does not support the hosted clock" } }, { status });
  });
  const runtime = await createAgentRuntime({ ...endpoint, effort: "persistent", retryDelayMs: 0 });
  t.after(() => runtime.close());
  await assert.rejects(async () => { for await (const _ of runtime.run(input("unavailable"))) {} }, /hosted clock/);
  assert.equal(count, 1);
});

test("clock and mode rejections are actionable and never resubmitted as a different effort", async t => {
  const responses = [
    { status: 400, data: { error: { message: "Unsupported tool type: clock", type: "invalid_request_error", extra: "private" } }, expected: /hosted clock required by Persistent/ },
    { status: 400, data: { error: { code: "PERSISTENT_CLOCK_UNSUPPORTED", message: "private" } }, expected: /hosted clock required by Persistent/ },
    { status: 403, data: { errCode: 403, data: { code: "PERSISTENT_REASONING_UNSUPPORTED" } }, expected: /does not support Persistent reasoning/ },
    { status: 422, data: { error: { code: "unknown_parameter", param: "reasoning.experimental" } }, expected: /does not support Persistent reasoning/ },
  ];
  let active = responses[0]!;
  let count = 0;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    count++;
    assert.equal(JSON.parse(String(init?.body)).reasoning.experimental.persistent.deadline, "24h");
    return Response.json(active.data, { status: active.status });
  });
  for (const [index, response] of responses.entries()) {
    active = response;
    const runtime = await createAgentRuntime({ ...endpoint, effort: "persistent", retryDelayMs: 0 });
    try {
      await assert.rejects(async () => { for await (const _ of runtime.run(input("clock"))) {} }, (error: Error) => {
        assert.match(error.message, response.expected);
        assert.doesNotMatch(error.message, /private/);
        return true;
      });
      assert.equal(count, index + 1);
    } finally { await runtime.close(); }
  }
});

test("an expired deadline is terminal even when the provider returns a partial result", async t => {
  const { calls, baseUrl } = await serve(t, () => sse([deadline], "reasoning_deadline_exceeded"));
  const runtime = await createAgentRuntime({ ...endpoint, baseUrl, effort: "persistent", retryDelayMs: 0 });
  t.after(() => runtime.close());
  await assert.rejects(async () => { for await (const _ of runtime.run(input("expired"))) {} }, /reasoning_deadline_exceeded/);
  assert.equal(calls.length, 1);
});
