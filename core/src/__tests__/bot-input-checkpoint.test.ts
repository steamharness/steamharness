import assert from "node:assert/strict";
import test from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { defineBot } from "../agent/bot";
import type { AgentSessionSnapshot } from "../agent/session-types";
import { createProjectConversationContext } from "../conversation/index";
import { createMemoryRuntimePersistence } from "../runtime-storage/index";
import { createDisabledProjectTokenUsageContext } from "../token-usage/index";
import type { RunContext } from "../types/index";
import { withUserSettings } from "../user-settings";
import { withPlatformConnections } from "../platform-connections";
import { createTestResources } from "./entry-test-resources";
import { llmSSE } from "./fixtures/llm-sse";
import { testConversationStorage } from "./runtime-test-storage";

const input = (requestId: string, prompt: string) => ({ errCode: 0, errMessage: "", prompt, requestId });
const system = { id: "unavailable", name: "AI", source: "system" as const, model: "fixture", credentialId: "model:fixture" };
const connection = { ai: { serverUrl: "https://service.example.invalid", accessToken: "never-copy-this" } };

function fixture() {
  const state = {}, resources = createTestResources(), runtimePersistence = createMemoryRuntimePersistence();
  const snapshots: AgentSessionSnapshot[] = [];
  function open(): RunContext {
    return { ...resources, config: {}, providers: {}, metadata: { runtimePersistence },
      conversation: createProjectConversationContext({ enabled: true, conversationId: "chat", projectName: "bot", storage: testConversationStorage(state) }),
      tokenUsage: createDisabledProjectTokenUsageContext(),
      nodeHooks: { onNodeChunk(event) {
        const { item } = event.chunk as { item?: { metadata?: { kind?: string }; content: AgentSessionSnapshot } };
        if (item?.metadata?.kind === "agent-session") snapshots.push(item.content);
      } },
    };
  }
  return { open, snapshots };
}

test("a fresh worker admits unanswered Bot inputs as history before the next turn, without scheduling them", async t => {
  const { open, snapshots } = fixture();
  const prepared: string[] = [], completed: string[] = [], requests: string[] = [];
  const run = open();
  const image = { mimeType: "image/png", data: "aGVsbG8=" };
  const first = defineBot({ engine: "agent", prepareInput(value) {
    prepared.push(value.requestId!);
    return { ...value, prompt: `prepared ${value.prompt}`, systemPrompt: "do not copy system settings" };
  } });
  const mock = t.mock.method(globalThis, "fetch", async () => {
    const pending = JSON.stringify((await run.conversation.getValue()).values);
    assert.match(pending, /prepared original-task/);
    assert.doesNotMatch(pending, /never-copy-this/);
    return Response.json({ errCode: 401, errMessage: "Credential lookup failed" }, { status: 401 });
  });
  await withPlatformConnections(connection, () => withUserSettings({ agent: { permissionPolicy: "auto", models: [system] } }, async () => {
    for (const [id, text] of [["a", "original-task"], ["b", "more-details"]] as const) {
      await assert.rejects(async () => first.workflow.run({ ...input(id, text), ...(id === "a" && { images: [image] }) }, run),
        /Credential lookup failed/);
    }
  }));
  mock.mock.restore();
  const stale = Object.entries((await run.conversation.getValue()).values).find(([key]) => key.startsWith("steamharness.bot.pending:"))!;
  assert.doesNotMatch(JSON.stringify(stale), /do not copy system settings|never-copy-this/);
  const faux = fauxProvider({ models: [{ id: "fixture", name: "test", contextWindow: 8192, maxTokens: 512, reasoning: true, input: ["text", "image"] }] });
  const models = createModels(); models.setProvider(faux.provider);
  faux.setResponses([1, 2].map(() => request => {
    requests.push(JSON.stringify(request.messages));
    return fauxAssistantMessage("Done");
  }));
  const recovered = defineBot({ engine: "agent", agent: { models, resolvedModel: models.getModel("faux", "fixture")!, tools: [] },
    prepareInput(value) { prepared.push(value.requestId!); return value; },
    onCompleted({requestId}) { completed.push(requestId); },
  });
  await recovered.workflow.run(input("c", "continue-now"), open());
  assert.equal(requests.length, 1);
  assert.match(requests[0]!, /prepared original-task.*aGVsbG8=.*prepared more-details.*continue-now/);
  assert.doesNotMatch(requests[0]!, /Credential lookup failed|do not copy system settings/);
  assert.deepEqual(snapshots.at(-1)?.turns.map(turn => [turn.requestId, turn.status]), [
    ["a", "unanswered"], ["b", "unanswered"], ["c", "done"],
  ]);
  assert.deepEqual(completed, ["c"]);
  // Simulate a crash after the Durable commit but before cleaning up the pending copy.
  const restarted = open();
  await restarted.conversation.setValue(stale[0], stale[1]);
  await recovered.workflow.run(input("d", "next-step"), restarted);
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.split("original-task").length, 2);
  assert.equal(requests[1]!.split("more-details").length, 2);
  assert.deepEqual(prepared, ["a", "b", "c", "d"]);
  assert.deepEqual(completed, ["c", "d"]);
  assert.deepEqual((await open().conversation.getValue()).values[stale[0]], []);
});

test("LLM Bot carries failed user input through recovery, without partial assistant output or duplicate retries", async t => {
  const { open } = fixture();
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    requests.push(String(init?.body));
    return requests.length === 1 ? llmSSE("openai-responses", "partial-discard", false) : llmSSE("openai-responses", "Done");
  });
  const bot = defineBot({ engine: "llm", llm: {} });
  const model = { id: "custom", name: "Custom", source: "third-party" as const, model: "fixture",
    apiKind: "openai-responses" as const, baseUrl: "https://provider.example.invalid/v1", apiKey: "never-copy-this" };
  await withUserSettings({ agent: { permissionPolicy: "auto", models: [model] } }, async () => {
    await assert.rejects(async () => bot.workflow.run(input("first", "saved-work"), open()), /stream did not complete/);
    await bot.workflow.run(input("next", "continue-now"), open());
    await bot.workflow.run(input("later", "follow-up"), open());
  });
  assert.equal(requests.length, 3);
  for (const request of requests.slice(1)) {
    assert.match(request, /saved-work.*continue-now/);
    assert.doesNotMatch(request, /partial-discard|never-copy-this/);
    assert.equal(request.split("saved-work").length, 2);
  }
});
