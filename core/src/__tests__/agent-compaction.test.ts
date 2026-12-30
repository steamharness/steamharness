import assert from "node:assert/strict";
import test from "node:test";
import * as ai from "@earendil-works/pi-ai";
import { buildBaseOptions } from "@earendil-works/pi-ai/api/simple-options";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { DurableAgent } from "../agent/durable-agent";
import { createAgentRuntime } from "../agent/runtime";
import type { AgentSessionOptions, AgentSessionSnapshot } from "../agent/session-types";
import type { AgentContextUsage, AgentStreamEvent } from "../agent/types";
import { compactAgentMessages, DEFAULT_AGENT_COMPACTION_SETTINGS, estimateAgentTokens,
  serializeAgentMessages, shouldCompactAgent } from "../agent/compaction";
import { testAgentStorage } from "./runtime-test-storage";

function fixture(options: { session?: boolean | AgentSessionOptions; window?: number; enabled?: boolean; contextWindow?: number;
  contextUsage?: () => AgentContextUsage | undefined } = {}) {
  const faux = ai.fauxProvider({ models: [{ id: "compact", contextWindow: options.window ?? 100_000, maxTokens: 1_000 }] });
  const models = ai.createModels(); models.setProvider(faux.provider);
  const summaries: ai.Context[] = [];
  models.completeSimple = async (_model, source) => {
    summaries.push(source);
    return ai.fauxAssistantMessage("Earlier work is complete; continue the current task.");
  };
  const instance = new DurableAgent({ models, retryDelayMs: 0, contextUsage: options.contextUsage,
    ...(options.session ? { session: { ...(typeof options.session === "object" ? options.session : {}),
      compaction: { enabled: options.enabled ?? true } } } : {}),
    compaction: { ...DEFAULT_AGENT_COMPACTION_SETTINGS, enabled: options.enabled ?? true },
    initialState: { model: models.getModel("faux", "compact")!, systemPrompt: "Continue the user's task.",
      contextWindow: options.contextWindow, thinkingLevel: "off", tools: [],
      messages: [{ role: "user", content: "Earlier instructions: " + "a".repeat(160_000), timestamp: 1 },
        ai.fauxAssistantMessage("Earlier answer")] },
  });
  return { instance, faux, models, summaries };
}

for (const session of [false, true]) for (const { resultSize, compactions } of [
  { resultSize: 100, compactions: 1 }, { resultSize: 40_000, compactions: 2 },
]) {
  test(`request-time compaction retains the prepared prompt and callable tools (session=${session}, resultSize=${resultSize})`, async t => {
    let occupancy: AgentContextUsage | undefined;
    const { instance, faux, models, summaries } = fixture({ session, contextUsage: () => occupancy });
    t.after(() => instance.close());
    let snapshot: AgentSessionSnapshot | undefined;
    instance.subscribe(event => {
      if (event.type === "project_session" as string) snapshot = (event as unknown as { snapshot: AgentSessionSnapshot }).snapshot;
    });
    instance.state.messages[0] = { role: "user", content: "Earlier instructions: " + "a".repeat(40_000), timestamp: 1 };
    const complete = models.completeSimple.bind(models);
    models.completeSimple = async (...args) => { occupancy = undefined; return complete(...args); };
    let executions = 0;
    instance.state.tools = [{ name: "inspect", label: "Inspect", description: "Inspect workspace data", parameters: ai.Type.Object({}),
      execute: async () => {
        executions++;
        occupancy = { used: 90_000, total: 100_000 };
        return { content: [ai.fauxText("Recent workspace result: " + "x".repeat(resultSize))], details: {} };
      } }];
    const requests: { context: ai.TranscriptContext; summaries: number }[] = [];
    faux.setResponses(Array.from({ length: compactions + 1 }, (_, count) => (context: ai.TranscriptContext) => {
      requests.push({ context, summaries: summaries.length });
      return ai.fauxAssistantMessage(count < compactions ? [ai.fauxToolCall("inspect", {})] : "Finished",
        { stopReason: count < compactions ? "toolUse" : "stop" });
    }));
    await instance.prompt("Inspect and finish the workspace task");
    assert.equal(instance.state.errorMessage, undefined);
    assert.equal(executions, compactions);
    assert.equal(faux.state.callCount, compactions + 1);
    assert.equal(summaries.length, compactions);
    if (session) {
      const rows = snapshot?.turns.flatMap(turn => turn.items.filter(item => item.metadata?.partType === "compaction")) ?? [];
      assert.equal(rows.length, compactions);
      assert.equal(new Set(rows.map(item => item.id)).size, compactions);
      assert.ok(rows.every(item => item.metadata?.status === "success" && item.metadata.reason === "threshold"));
    }
    const prepared = ai.getCurrentTools(requests[0]!.context.messages);
    for (const [index, request] of requests.slice(1).entries()) {
      assert.equal(request.summaries, index + 1);
      assert.deepEqual(ai.getCurrentTools(request.context.messages), prepared);
      assert.equal(request.context.messages[0]?.role, "system");
      assert.ok(request.context.messages.some(message => message.role === "system" &&
        ai.getSystemMessageText(message).includes(instance.state.systemPrompt)));
      assert.match(JSON.stringify(request.context.messages), /Earlier work is complete/);
    }
  });
}

test("request-time compaction preserves loaded catalog tools without loading other tools", async t => {
  let occupancy: AgentContextUsage | undefined, executions = 0;
  const loaded = { name: "inspect_workspace", label: "Inspect workspace", description: "Inspect workspace files", parameters: ai.Type.Object({}),
    execute: async () => { executions++; occupancy = { used: 90_000, total: 100_000 };
      return { content: [ai.fauxText("Workspace files inspected")], details: {} }; } };
  const unloaded = { ...loaded, name: "other_catalog_tool", description: "Perform an unrelated service action" };
  const { instance, faux, models, summaries } = fixture({ contextUsage: () => occupancy, session: {
    toolSearch: { catalogs: [{ id: "workspace", tools: [loaded, unloaded], open: async () => ({ tools: [loaded, unloaded] }) }] },
  } });
  t.after(() => instance.close());
  instance.state.messages[0] = { role: "user", content: "Earlier instructions: " + "a".repeat(40_000), timestamp: 1 };
  const complete = models.completeSimple.bind(models);
  models.completeSimple = async (...args) => { occupancy = undefined; return complete(...args); };
  const requests: ai.TranscriptContext[] = [];
  faux.setResponses([
    ai.fauxAssistantMessage([ai.fauxToolCall("tool_search", { query: loaded.name, limit: 1 })], { stopReason: "toolUse" }),
    context => { requests.push(context); return ai.fauxAssistantMessage([ai.fauxToolCall(loaded.name, {})], { stopReason: "toolUse" }); },
    context => { requests.push(context); return ai.fauxAssistantMessage("Finished"); },
  ]);
  await instance.prompt("Inspect the workspace with its catalog tool");
  assert.equal(instance.state.errorMessage, undefined);
  assert.equal(executions, 1);
  assert.equal(summaries.length, 1);
  const prepared = ai.getCurrentTools(requests[0]!.messages);
  assert.ok(prepared.some(tool => tool.name === loaded.name));
  assert.ok(!prepared.some(tool => tool.name === unloaded.name));
  assert.deepEqual(ai.getCurrentTools(requests[1]!.messages), prepared);
  assert.equal(requests[1]!.messages[0]?.role, "system");
});

test("automatic compaction includes exactly 90% and leaves lower occupancy alone", () => {
  assert.equal(DEFAULT_AGENT_COMPACTION_SETTINGS.threshold, 0.9);
  for (const used of [0, 89_999]) assert.equal(shouldCompactAgent({ used, total: 100_000 }), false);
  for (const used of [90_000, 90_001, 103_000]) assert.equal(shouldCompactAgent({ used, total: 100_000 }), true);
  assert.equal(shouldCompactAgent({ used: 103_000, total: 100_000 }, { ...DEFAULT_AGENT_COMPACTION_SETTINGS, enabled: false }), false);
});

for (const window of [4_096, 100_000]) {
  test(`summary chunks fit the provider's output budget (window=${window})`, async () => {
    const { models } = fixture({ window });
    const model = models.getModel("faux", "compact")!;
    const messages = [{ role: "user" as const, content: "start " + "detail ".repeat(window) + " end", timestamp: 1 }];
    const requested = Math.min(model.maxTokens, Math.floor(window / 5));
    const sentLimits: (number | undefined)[] = [];
    models.completeSimple = async (_model, source, options) => {
      sentLimits.push(buildBaseOptions(model, normalizeContext(source), options).maxTokens);
      return ai.fauxAssistantMessage("Saved summary");
    };
    await compactAgentMessages({ models, model, messages, force: true });
    assert.ok(sentLimits.length > 1);
    assert.ok(sentLimits.every(limit => limit === requested), `Expected ${requested}, got ${sentLimits.join(", ")}`);
  });
}

for (const session of [false, true]) {
  test(`a tool result crossing 90% compacts before the next model request (session=${session})`, async t => {
    const { instance, faux, summaries } = fixture({ session });
    t.after(() => instance.close());
    const result = "tool output " + "x".repeat(40_000);
    let toolCalls = 0;
    instance.state.tools = [{ name: "inspect", label: "Inspect", description: "Inspect data", parameters: ai.Type.Object({}),
      execute: async () => { toolCalls++; return { content: [ai.fauxText(result)], details: {} }; } }];
    faux.setResponses([
      ai.fauxAssistantMessage([ai.fauxToolCall("inspect", {})], { stopReason: "toolUse" }),
      request => {
        assert.equal(summaries.length, 1);
        assert.match(JSON.stringify(request.messages), /Earlier work is complete/);
        assert.doesNotMatch(JSON.stringify(request.messages), /Earlier instructions/);
        const call = request.messages.find(message => message.role === "assistant" && message.content.some(block => block.type === "toolCall"));
        const output = request.messages.find(message => message.role === "toolResult");
        assert.ok(call && output, "the requesting assistant and tool result survive together");
        assert.equal(serializeAgentMessages([output] as AgentMessage[]).includes(result), true);
        return ai.fauxAssistantMessage("Finished");
      },
    ]);
    await instance.prompt("Inspect and finish");
    assert.equal(instance.state.errorMessage, undefined);
    assert.equal(toolCalls, 1);
    assert.equal(faux.state.callCount, 2);
    assert.equal(summaries.length, 1);
  });
}

test("tool continuations below 90% retain their context without summarizing", async t => {
  const { instance, faux, summaries } = fixture(); t.after(() => instance.close());
  instance.state.tools = [{ name: "inspect", label: "Inspect", description: "Inspect", parameters: ai.Type.Object({}),
    execute: async () => ({ content: [ai.fauxText("small result")], details: {} }) }];
  faux.setResponses([ai.fauxAssistantMessage([ai.fauxToolCall("inspect", {})], { stopReason: "toolUse" }),
    request => { assert.match(JSON.stringify(request.messages), /Earlier instructions/); return ai.fauxAssistantMessage("Finished"); }]);
  await instance.prompt("Inspect");
  assert.equal(instance.state.errorMessage, undefined);
  assert.equal(summaries.length, 0);
});

test("automatic compaction retries an unknown upstream failure before continuing the turn", async t => {
  const { instance, faux, models } = fixture(); t.after(() => instance.close());
  instance.state.messages[0] = { role: "user", content: "x".repeat(320_000), timestamp: 1 };
  let summaries = 0;
  models.completeSimple = async () => ++summaries === 1
    ? ai.fauxAssistantMessage([], { stopReason: "error", errorMessage: "供应商摘要失败" })
    : ai.fauxAssistantMessage("Earlier work is complete.");
  faux.setResponses([ai.fauxAssistantMessage("Finished")]);
  await instance.prompt("Continue");
  assert.equal(instance.state.errorMessage, undefined);
  assert.equal(summaries, 2);
  assert.equal(faux.state.callCount, 1);
});

for (const chunked of [false, true]) test(`rejected compaction requests retry without losing history or successful usage (chunked=${chunked})`, async t => {
  const { instance, faux, models } = fixture(); t.after(() => instance.close());
  instance.state.messages[0] = { role: "user", content: "旧".repeat(chunked ? 103_000 : 90_000), timestamp: 1 };
  let calls = 0, billed = 0;
  models.completeSimple = async () => {
    calls++;
    if (calls === (chunked ? 2 : 1)) throw new Error("Summary request failed", { cause: { statusCode: 501 } });
    return ai.fauxAssistantMessage("A concise checkpoint.");
  };
  instance.subscribe(event => {
    if (event.type === "project_usage" as string && (event as unknown as { recordId: string }).recordId.startsWith("compaction:")) billed++;
  });
  faux.setResponses([ai.fauxAssistantMessage("Finished")]);
  await instance.prompt("Continue");
  assert.equal(instance.state.errorMessage, undefined);
  assert.ok(calls > (chunked ? 2 : 1));
  assert.equal(billed, calls, "even a rejected request settles one usage record, without dropping prior chunks");
  assert.equal(faux.state.callCount, 1);
});

for (const thrown of [false, true]) test(`manual compaction retries unknown failures and bills every attempt (thrown=${thrown})`, async () => {
  const { models } = fixture(); let calls = 0, billed = 0;
  models.completeSimple = async (_model, _source, options) => {
    assert.equal(options?.maxRetries, 0);
    if (++calls === 1) {
      if (thrown) throw new Error("Summary failed", { cause: { status: 422 } });
      return ai.fauxAssistantMessage([], { stopReason: "error", errorMessage: "供应商未知错误" });
    }
    return ai.fauxAssistantMessage("Recovered summary");
  };
  const result = await compactAgentMessages({ models, model: models.getModel("faux", "compact")!,
    messages: [{ role: "user", content: "Earlier work", timestamp: 1 }], force: true, retryDelayMs: 0, onUsage: () => { billed++; } });
  assert.equal(result.summary, "Recovered summary"); assert.equal(calls, 2); assert.equal(billed, 2);
});

for (const cancelled of [false, true]) test(`manual summary rejection is bounded and retains its original history (cancelled=${cancelled})`, async () => {
  const { models } = fixture(); let calls = 0, billed = 0;
  const controller = new AbortController(), messages: AgentMessage[] = [{ role: "user", content: "Original history", timestamp: 1 }];
  const original = structuredClone(messages);
  models.completeSimple = async () => {
    calls++;
    if (cancelled) controller.abort(new Error("Summary cancelled"));
    throw new Error("Request failed", { cause: { code: "ECONNREFUSED" } });
  };
  await assert.rejects(compactAgentMessages({ models, model: models.getModel("faux", "compact")!, messages,
    force: true, signal: controller.signal, retryDelayMs: 0, onUsage: () => { billed++; } }), cancelled ? /Summary cancelled/ : /ECONNREFUSED/);
  assert.equal(calls, cancelled ? 1 : 11); assert.equal(billed, calls);
  assert.deepEqual(messages, original);
});

for (const status of [401, 501]) test(`automatic summary rejections retain history after HTTP ${status}`, async t => {
  const { instance, models, faux } = fixture(); t.after(() => instance.close());
  instance.state.messages[0] = { role: "user", content: "x".repeat(360_000), timestamp: 1 };
  let calls = 0;
  models.completeSimple = async () => { calls++; throw Object.assign(new Error("Summary rejected"), { status }); };
  await instance.prompt("Continue");
  assert.equal(calls, 11);
  assert.equal(faux.state.callCount, 0);
  assert.match(instance.state.errorMessage ?? "", new RegExp(String(status)));
  assert.match(serializeAgentMessages(instance.state.messages), /x{360000}/);
});

for (const durable of [false, true]) test(`summary accounting failures remain fatal even after a retryable response (durable=${durable})`, async t => {
  const { instance, models } = fixture(); t.after(() => instance.close());
  let calls = 0;
  models.completeSimple = async () => { calls++; return ai.fauxAssistantMessage([], { stopReason: "error", errorMessage: "upstream_error" }); };
  const fail = () => { throw new Error("Connection error from accounting observer"); };
  if (durable) {
    instance.state.messages[0] = { role: "user", content: "x".repeat(360_000), timestamp: 1 };
    instance.subscribe(event => { if (event.type === "project_usage" as string) fail(); });
    await instance.prompt("Continue");
    assert.match(instance.state.errorMessage ?? "", /accounting observer/);
  } else {
    await assert.rejects(compactAgentMessages({ models, model: models.getModel("faux", "compact")!, messages: instance.state.messages,
      force: true, retryDelayMs: 0, onUsage: fail }), /accounting observer/);
  }
  assert.equal(calls, 1);
});

test("the configured window overrides catalogue metadata for automatic compaction", async t => {
  const { instance, faux, summaries } = fixture({ window: 1_000_000, contextWindow: 100_000 });
  t.after(() => instance.close());
  instance.state.messages[0] = { role: "user", content: "x".repeat(320_000), timestamp: 1 };
  faux.setResponses([() => { assert.equal(summaries.length, 1); return ai.fauxAssistantMessage("Finished"); }]);
  await instance.prompt("Continue");
  assert.equal(instance.state.errorMessage, undefined);
  assert.equal(summaries.length, 1);
});

for (const scenario of ["existing model", "rebound endpoint", "short visible history", "restored history"] as const) {
  test(`300K in a 1M context compacts before a request at 272K (${scenario})`, async t => {
    const { models, summaries } = fixture({ window: 272_000 });
    const requests: { window: number; summaries: number; context: ai.Context }[] = [];
    models.streamSimple = (model, context) => {
      const first = requests.length === 0;
      requests.push({ window: model.contextWindow, summaries: summaries.length, context });
      const message = ai.fauxAssistantMessage(first ? "Earlier reply" : "Continued");
      if (first) message.usage = { ...message.usage, input: 280_000, cacheRead: 10_000, output: 10_000, totalTokens: 300_000 };
      const stream = ai.createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
      return stream;
    };
    const options = {
      models, provider: "faux", model: "compact",
      ...(scenario === "restored history" && { storage: testAgentStorage("context-window-reduction") }),
    };
    let runtime = await createAgentRuntime(options);
    t.after(() => runtime.close());
    const connection = scenario === "rebound endpoint" ? {
      provider: "custom", model: "compact", baseUrl: "http://127.0.0.1:1/v1",
      apiKind: "openai-completions" as const, modelAttributes: { contextWindow: 272_000, maxTokens: 1_000 },
    } : {};
    const prompt = scenario === "short visible history" ? "Remember the earlier task" : "earlier task ".repeat(12_000);
    for await (const _event of runtime.run({ ...connection, prompt, contextWindow: 1_000_000, errCode: 0, errMessage: "" })) {}
    assert.deepEqual(runtime.getContextUsage(), { used: 300_000, total: 1_000_000, source: "provider" });
    assert.equal(requests[0]?.window, 1_000_000);
    assert.equal(summaries.length, 0);
    if (scenario === "restored history") {
      await runtime.close();
      runtime = await createAgentRuntime(options);
    }

    const events: AgentStreamEvent[] = [];
    // Selecting the model's default 272K window clears the explicit override.
    for await (const event of runtime.run({ ...connection, prompt: "Continue the task", errCode: 0, errMessage: "" })) events.push(event);
    assert.deepEqual(events.find(event => event.type === "context_usage"), {
      type: "context_usage", usage: { used: 300_000, total: 272_000, source: "provider" },
    });
    assert.deepEqual(events.filter(event => event.type === "compaction").map(event => event.phase), ["start", "end"]);
    assert.equal(requests.length, 2);
    assert.equal(requests[1]?.window, 272_000);
    assert.equal(requests[1]?.summaries, 1);
    assert.match(JSON.stringify(requests[1]?.context.messages), /Earlier work is complete/);
    assert.match(JSON.stringify(requests[1]?.context.messages), /Continue the task/);
  });
}

test("legacy 300K history uses a larger advertised tier when no previous window was saved", async t => {
  const { models, faux, summaries } = fixture({ window: 272_000 });
  const runtime = await createAgentRuntime({
    models, provider: "faux", model: "compact",
    modelAttributes: { contextWindow: 272_000, contextWindowOptions: [272_000, 1_000_000] },
  });
  t.after(() => runtime.close());
  const reply = ai.fauxAssistantMessage("Earlier reply", { timestamp: 2 });
  reply.usage = { ...reply.usage, input: 300_000, totalTokens: 300_000 };
  runtime.restoreTranscript?.([{ role: "user", content: "Earlier task", timestamp: 1 }, reply]);
  faux.setResponses([request => {
    assert.equal(summaries.length, 1);
    assert.match(JSON.stringify(request.messages), /Earlier work is complete/);
    return ai.fauxAssistantMessage("Continued");
  }]);
  for await (const _event of runtime.run({ prompt: "Continue the task", errCode: 0, errMessage: "" })) {}
  assert.equal(faux.state.callCount, 1);
});

test("CJK occupancy triggers compaction even when Pi's latin estimate is below 90%", async t => {
  const { instance, faux, summaries } = fixture(); t.after(() => instance.close());
  instance.state.messages[0] = { role: "user", content: "压".repeat(90_000), timestamp: 1 };
  faux.setResponses([() => { assert.equal(summaries.length, 1); return ai.fauxAssistantMessage("Finished"); }]);
  await instance.prompt("Continue");
  assert.equal(instance.state.errorMessage, undefined);
  assert.equal(summaries.length, 1);
});

for (const reportedWindow of [100_000, 1_000_000]) {
  test(`external occupancy uses the configured window and resets after compaction (reported=${reportedWindow})`, async t => {
    const { models, faux, summaries } = fixture();
    const runtime = await createAgentRuntime({ models, resolvedModel: models.getModel("faux", "compact")!,
      provider: "faux", model: "compact" });
    t.after(() => runtime.close());
    runtime.restoreTranscript?.([{ role: "user", content: "x".repeat(40_000), timestamp: 1 }, ai.fauxAssistantMessage("Earlier answer")]);
    runtime.updateContextUsage({ used: 90_000, total: reportedWindow });
    faux.setResponses([() => { assert.equal(summaries.length, 1); return ai.fauxAssistantMessage("Finished"); }]);
    const events: AgentStreamEvent[] = [];
    for await (const event of runtime.run({ prompt: "Continue", errCode: 0, errMessage: "" })) events.push(event);
    assert.deepEqual(events.filter(event => event.type === "compaction").map(event => event.phase), ["start", "end"]);
    assert.ok(events.findIndex(event => event.type === "compaction") < events.findIndex(event => event.type === "text_delta"));
    assert.ok(runtime.getContextUsage()!.used < 90_000);
  });
}

test("automatic compaction can resume a history already larger than the window", async t => {
  const { instance, faux, models } = fixture(); t.after(() => instance.close());
  instance.state.messages[0] = { role: "user", content: "旧".repeat(103_000), timestamp: 1 };
  let summaries = 0, billed = 0;
  models.completeSimple = async (model, source, options) => {
    summaries++;
    assert.ok(estimateAgentTokens(source.systemPrompt ?? "") + estimateAgentTokens(serializeAgentMessages(source.messages as AgentMessage[])) + options!.maxTokens! < model.contextWindow);
    return ai.fauxAssistantMessage("A concise checkpoint preserving prior work.");
  };
  instance.subscribe(event => {
    const usage = event as unknown as { type: string; recordId?: string };
    if (usage.type === "project_usage" && usage.recordId?.startsWith("compaction:")) billed++;
  });
  faux.setResponses([() => { assert.ok(summaries > 1); return ai.fauxAssistantMessage("Recovered"); }]);
  await instance.prompt("Continue");
  assert.equal(instance.state.errorMessage, undefined);
  assert.equal(billed, summaries);
  assert.ok(serializeAgentMessages(instance.state.messages).length < 10_000);
});

for (const outcome of ["failure", "cancelled"] as const) {
  test(`automatic compaction retains history on ${outcome}`, async t => {
    const { instance, models, faux } = fixture(); t.after(() => instance.close());
    instance.state.messages[0] = { role: "user", content: "x".repeat(360_000), timestamp: 1 };
    models.completeSimple = async (_model, _source, options) => {
      if (outcome === "cancelled") {
        instance.abort();
        if (!options?.signal?.aborted) await new Promise<void>(resolve => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
      }
      return ai.fauxAssistantMessage("Late summary", { stopReason: outcome === "failure" ? "error" : "stop", errorMessage: "invalid api key" });
    };
    await instance.prompt("Continue");
    assert.equal(faux.state.callCount, 0, "no normal request is sent after a failed or cancelled summary");
    assert.ok(serializeAgentMessages(instance.state.messages).includes("x".repeat(360_000)));
    assert.doesNotMatch(serializeAgentMessages(instance.state.messages), /Late summary/);
  });
}

for (const repeats of [false, true]) {
  test(`a provider context overflow compacts once and shares the fallback budget (repeated=${repeats})`, async t => {
    const { instance, faux, summaries } = fixture(); t.after(() => instance.close());
    const overflow = () => ai.fauxAssistantMessage([], { stopReason: "error", errorMessage: "context_length_exceeded: maximum context length exceeded" });
    faux.setResponses(repeats ? Array.from({ length: 11 }, () => overflow) : [overflow, () => ai.fauxAssistantMessage("Recovered")]);
    await instance.prompt("Continue");
    assert.equal(summaries.length, 1);
    assert.equal(faux.state.callCount, repeats ? 11 : 2);
    if (repeats) assert.match(instance.state.errorMessage ?? "", /context_length_exceeded/);
    else assert.equal(instance.state.errorMessage, undefined);
  });
}

test("disabling compaction still retains the fallback for every model error", async t => {
  const { instance, faux, summaries } = fixture({ enabled: false }); t.after(() => instance.close());
  faux.setResponses(Array.from({ length: 11 }, () => ai.fauxAssistantMessage([], { stopReason: "error", errorMessage: "context_length_exceeded" })));
  await instance.prompt("Continue");
  assert.equal(summaries.length, 0);
  assert.equal(faux.state.callCount, 11);
  assert.match(instance.state.errorMessage ?? "", /context_length_exceeded/);
});

test("over-limit history is summarized in bounded chunks, preserving the entire source and billing every call", async () => {
  const { models } = fixture({ window: 2_000 });
  const model = models.getModel("faux", "compact")!;
  const messages = [{ role: "user", content: "START " + "历史".repeat(3_000) + " END", timestamp: 1 }] as AgentMessage[];
  const original = structuredClone(messages);
  const requests: string[] = [], usages: ai.Usage[] = [];
  models.completeSimple = async (_model, source, options) => {
    const text = serializeAgentMessages(source.messages as AgentMessage[]);
    requests.push(text);
    assert.ok(estimateAgentTokens(source.systemPrompt ?? "") + estimateAgentTokens(text) + options!.maxTokens! < model.contextWindow);
    return ai.fauxAssistantMessage(`Checkpoint ${requests.length}: preserve START and END`);
  };
  const result = await compactAgentMessages({ models, model, messages, force: true, onUsage: usage => { usages.push(usage); } });
  assert.ok(requests.length > 3);
  assert.match(requests[0]!, /START/);
  assert.ok(requests.some(request => request.includes("END")));
  assert.equal(usages.length, requests.length);
  assert.deepEqual(messages, original);
  assert.equal(result.removed, 1);
  assert.equal(result.messages.length, 1);
});

for (const outcome of ["failure", "cancelled"] as const) {
  test(`a chunked summary preserves original history on ${outcome}`, async () => {
    const { models } = fixture({ window: 2_000 });
    const model = models.getModel("faux", "compact")!;
    const messages = [{ role: "user", content: "历史".repeat(3_000), timestamp: 1 }] as AgentMessage[];
    const original = structuredClone(messages), controller = new AbortController();
    let calls = 0, billed = 0;
    models.completeSimple = async () => {
      calls++;
      if (calls === 2 && outcome === "cancelled") controller.abort(new Error("Summary cancelled"));
      return ai.fauxAssistantMessage("Checkpoint", { stopReason: calls >= 2 && outcome === "failure" ? "error" : "stop",
        errorMessage: calls >= 2 ? "Summary failed" : undefined });
    };
    await assert.rejects(compactAgentMessages({ models, model, messages, force: true, signal: controller.signal,
      retryDelayMs: 0, onUsage: () => { billed++; } }), outcome === "failure" ? /Summary failed/ : /Summary cancelled/);
    assert.equal(billed, outcome === "failure" ? 12 : 2);
    assert.deepEqual(messages, original);
  });
}
