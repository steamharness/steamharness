import assert from "node:assert/strict";
import test from "node:test";
import { createPiRuntime } from "../agent/pi";
import { createLLMProvider, LLM_PROVIDER_TYPES, type LLMChatInput } from "../provider/llm/index";
import { PiAiLLMProvider } from "../provider/llm/pi-ai";
import { llmSSE } from "./fixtures/llm-sse";

const input: LLMChatInput = { system: "System instructions", messages: [
  { role: "user", content: "Last question" }, { role: "assistant", content: "Last answer" },
  { role: "user", content: "Next question" },
], maxOutputTokens: 128 };

for (const type of LLM_PROVIDER_TYPES) {
  test(`${type} buffers or streams one request with history and usage`, async () => {
    const requests: string[] = [];
    const gemini = type === "google-generative-ai";
    const base = `https://model.example.test/proxy/${gemini ? 'v1beta' : 'v1'}`;
    const provider = createLLMProvider({ type, model: "test-model", apiKey: "fixture-key", baseURL: `${base}/`,
      async fetch(url, init) {
        const endpoint = gemini ? "models/test-model:streamGenerateContent?alt=sse" :
          type === "anthropic" ? "messages" : type === "openai-responses" ? "responses" : "chat/completions";
        const actual = new URL(String(url));
        assert.equal(actual.origin + actual.pathname + (gemini ? actual.search : ''), `${base}/${endpoint}`);
        assert.equal(new Headers(init?.headers).get(gemini ? "x-goog-api-key" : type === "anthropic" ? "x-api-key" : "authorization"),
          gemini || type === "anthropic" ? "fixture-key" : "Bearer fixture-key");
        const body = await new Response(init?.body).text();
        requests.push(body);
        const data = JSON.parse(body);
        if (gemini) {
          assert.equal(data.model, undefined);
          assert.equal(data.generationConfig.maxOutputTokens, 128);
          assert.equal(data.contents.length, 3);
        } else {
          assert.equal(data.model, "test-model");
          assert.equal(data.stream, true);
        }
        assert.ok(data.tools === undefined || data.tools.length === 0);
        return llmSSE(type, "返事");
      },
    });
    const result = await provider.chat(input);
    assert.equal(requests.length, 1);
    assert.match(requests[0]!, /Last question.*Last answer.*Next question/);
    assert.match(requests[0]!, /System instructions/);
    assert.equal(result.text, "返事"); assert.equal(result.finishReason, "stop");
    assert.equal(result.usage?.totalTokens, 14);
    assert.equal(result.usage.inputTokens, 10);
    assert.equal(result.usage.inputTokenDetails.cacheReadTokens, 2);
    const chunks = [];
    for await (const chunk of provider.stream(input)) chunks.push(chunk);
    assert.equal(requests.length, 2);
    assert.equal(chunks.flatMap(chunk => chunk.type === "text-delta" ? [chunk.text] : []).join(""), "返事");
    assert.deepEqual(chunks.at(-1), { type: "finish", finishReason: "stop", usage: result.usage });
  });

  test(`${type} rejects partial EOF and does not retry`, async () => {
    let calls = 0;
    const provider = createLLMProvider({ type, apiKey: "fixture", async fetch() { calls++; return llmSSE(type, "partial", false); } });
    const seen: string[] = [];
    await assert.rejects(async () => {
      for await (const chunk of provider.stream(input)) seen.push(chunk.type);
    }, /stream did not complete/);
    assert.equal(calls, 1);
    assert.ok(seen.includes("text-delta"));
    assert.ok(!seen.includes("finish"));
  });
}

test("Claude 5.6 supports adaptive effort in LLM Bot turns and direct Anthropic Agent selection", async () => {
  for (const model of ["claude-sonnet-5-6", "claude-opus-5-6"]) {
    const agent = await createPiRuntime({ provider: "anthropic", model });
    assert.equal(agent.model.contextWindow, 1_000_000);
    assert.equal(agent.model.maxTokens, 128_000);
    assert.equal(agent.clampThinkingLevel("off"), "low");
    const provider = new PiAiLLMProvider({ type: "anthropic", model, apiKey: "fixture",
      async fetch(_url, init) {
        const payload = JSON.parse(String(init?.body));
        assert.equal(payload.model, model);
        assert.equal(payload.thinking.type, "adaptive");
        assert.equal(payload.thinking.budget_tokens, undefined);
        assert.equal(payload.output_config.effort, "xhigh");
        assert.equal(payload.max_tokens, 128);
        return llmSSE("anthropic");
      },
    });
    const chunks = [];
    for await (const chunk of provider.streamTurn(input, { effort: "xhigh", tools: [], transcript: [] })) chunks.push(chunk);
    assert.equal(chunks.at(-1)?.type, "finish");
  }
  await assert.rejects(createPiRuntime({ provider: "anthropic", model: "claude-opus-5-60" }), /unknown/);
  const other = createLLMProvider({ type: "anthropic", model: "test-model", apiKey: "fixture",
    async fetch(_url, init) {
      const payload = JSON.parse(String(init?.body));
      assert.equal(payload.temperature, 0.2);
      assert.equal(payload.top_p, 0.5);
      return llmSSE("anthropic");
    },
  });
  assert.equal((await other.chat({ ...input, temperature: 0.2, topP: 0.5 })).text, "hello");
});

test("native search is explicit and remains server-side", async () => {
  for (const type of ["openai-responses", "anthropic"] as const) {
    const provider = createLLMProvider({ type, apiKey: "fixture", webSearch: true, async fetch(_url, init) {
      const { tools } = JSON.parse(String(init?.body));
      assert.deepEqual(tools, [type === "anthropic" ? { type: "web_search_20250305", name: "web_search", max_uses: 5 }
        : { type: "web_search", search_context_size: "medium" }]);
      return llmSSE(type);
    } });
    assert.equal((await provider.chat(input)).text, "hello");
  }
});

test("JSON-only endpoints fail, and upstream authentication details are not exposed", async () => {
  let calls = 0;
  const provider = createLLMProvider({ type: "openai-responses", apiKey: "fixture", async fetch() {
    return ++calls === 1 ? Response.json({ status: "completed" }) : Response.json({ error: { message: "sensitive upstream details" } }, { status: 401 });
  } });
  await assert.rejects(() => provider.chat(input), /supports streaming/);
  await assert.rejects(() => provider.chat(input), (error: Error) => /authentication failed \(HTTP 401\)/.test(error.message) && !error.message.includes("sensitive"));
  assert.equal(calls, 2);
});
