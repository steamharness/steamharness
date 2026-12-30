import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, type Api, type Model } from "@earendil-works/pi-ai";
import { createAssistantErrorMessage, normalizeAssistantError } from "../agent/stream-error";
import { providerRetryDelay, retryAssistantResponse, waitBeforeRetry } from "../agent/provider-retry";
import { readRetryAfterMs } from "../provider/llm/retry-after";

const model = { api: "faux", provider: "faux", id: "test" } as Model<Api>;

test("empty 429s back off longer than ordinary transport errors without classifying arbitrary text as quota", () => {
  const failure = (errorMessage: string) => fauxAssistantMessage([], { stopReason: "error", errorMessage });
  const throttled = failure("example API error (429): 429 status code (no body)");
  for (const [attempt, max] of [[1, 2000], [4, 16000], [10, 60000]] as const) {
    const delay = providerRetryDelay(throttled, attempt);
    assert.ok(delay !== false && delay >= max * 0.75 && delay <= max);
  }
  assert.equal(providerRetryDelay(failure("503 upstream error 429"), 1), 0);
  assert.notEqual(providerRetryDelay(failure('429 {"message":"insufficient_quota"}'), 1), false);
  assert.equal(providerRetryDelay(failure('429 {"error":{"type":"billing_hard_limit_reached"}}'), 1), false);
});

test("connection failures extend the final waits without extending other errors or overriding cancellation", async () => {
  const failure = (errorMessage: string) => fauxAssistantMessage([], { stopReason: "error", errorMessage });
  for (const reason of ["503 upstream error 429", "example API error (502): unavailable", "fetch failed",
    "read ECONNRESET", "Upstream response stream was interrupted", "The model stream ended without a terminal event"]) {
    assert.equal(providerRetryDelay(failure(reason), 5), 0);
    const delay = providerRetryDelay(failure(reason), 10);
    assert.ok(delay !== false && delay >= 15_000 && delay <= 20_000);
    assert.equal(providerRetryDelay(failure(reason), 10, 0), 0);
    const controller = new AbortController();
    const pending = waitBeforeRetry(10, controller.signal, 500, delay);
    controller.abort();
    assert.equal(await pending, false);
  }
  assert.equal(providerRetryDelay(failure("400 invalid parameter"), 10), 0);
  assert.equal(providerRetryDelay(failure('502 {"code":"AI_GATEWAY_AUTH_REJECTED"}'), 10), false);
});

test("structured usage limits stop immediately while request throttles still retry", async () => {
  for (const detail of [
    { code: "USAGE_LIMIT_EXCEEDED", message: 'error: code=429 reason="DAILY_LIMIT_EXCEEDED" message="daily usage limit exceeded" metadata=map[]' },
    { type: "weekly_limit_exceeded" }, { code: "MONTHLY_LIMIT_EXCEEDED" }, { reason: "DAILY_LIMIT_EXCEEDED" },
    { code: "RATE_LIMIT_EXCEEDED", message: "DAILY_LIMIT_EXCEEDED" },
  ]) {
    let calls = 0;
    const result = await retryAssistantResponse(async () => ++calls === 1 ? fauxAssistantMessage([], {
      stopReason: "error", errorMessage: `provider API error (429): ${JSON.stringify({ error: detail })}`,
    }) : fauxAssistantMessage("Recovered"), undefined, 0);
    const transient = detail.code === "RATE_LIMIT_EXCEEDED";
    assert.equal(calls, transient ? 2 : 1);
    assert.equal(result.stopReason, transient ? "stop" : "error");
  }
});

test("only explicit project authorization decisions veto a forbidden request retry", () => {
  const failed = (detail: string) => fauxAssistantMessage([], { stopReason: "error", errorMessage: `provider API error (403): ${detail}` });
  for (const code of ["studio_project_access_cancelled", "studio_project_access_denied"]) {
    assert.equal(providerRetryDelay(failed(JSON.stringify({ code, type: "permission_error" })), 1), false);
    assert.equal(providerRetryDelay(failed(`403 ${JSON.stringify({ error: { code } })}`), 1), false);
    assert.notEqual(providerRetryDelay(failed(JSON.stringify({ message: code })), 1), false);
  }
  assert.notEqual(providerRetryDelay(failed("403 status code (no body)"), 1), false);
});

test("SDK exceptions keep an explicit quota code without copying the error body or headers", () => {
  for (const cause of [
    { status: 429, code: "DAILY_LIMIT_EXCEEDED", message: "No quota" },
    { statusCode: 429, error: { code: "insufficient_quota", message: "private-value" }, headers: { Authorization: "private-token" } },
  ]) {
    const message = createAssistantErrorMessage(model, cause);
    assert.equal(providerRetryDelay(message, 1), false);
    assert.match(message.errorMessage!, /daily_limit_exceeded|insufficient_quota/i);
    assert.doesNotMatch(JSON.stringify(message), /private-/);
  }
});

test("Retry-After accepts seconds and HTTP dates but ignores invalid and expired dates", () => {
  const now = Date.UTC(2026, 0, 1);
  assert.equal(readRetryAfterMs("30", now), 30_000);
  assert.equal(readRetryAfterMs(new Date(now + 60_000).toUTCString(), now), 60_000);
  for (const value of [null, "-1", "30 seconds", "1.5", "not a date", new Date(now - 10_000).toUTCString()]) {
    assert.equal(readRetryAfterMs(value, now), 0);
  }
});

for (const errorMessage of ["Upstream response stream was interrupted", "未知供应商错误", "", undefined,
  "401 invalid API key", "422 invalid argument", "insufficient_quota", "context_length_exceeded", "read ECONNRESET"]) {
  test(`fallback retries model errors independently of their diagnostics: ${String(errorMessage)}`, async () => {
    const source = fauxAssistantMessage("Partial", { stopReason: "error", errorMessage });
    assert.equal(normalizeAssistantError(source), source);
    let calls = 0;
    const result = await retryAssistantResponse(async () => ++calls === 1 ? source : fauxAssistantMessage("Recovered"), undefined, 0);
    assert.equal(calls, 2); assert.equal(result.stopReason, "stop");
    assert.equal(source.errorMessage, errorMessage);
    assert.equal(source.content[0]?.type, "text");
  });
}

test("unknown errors exhaust ten retries and preserve the final diagnostic", async () => {
  let calls = 0;
  const result = await retryAssistantResponse(async () => fauxAssistantMessage([], {
    stopReason: "error", errorMessage: `未知错误 ${++calls}`,
  }), undefined, 0);
  assert.equal(calls, 11); assert.equal(result.stopReason, "error"); assert.equal(result.errorMessage, "未知错误 11");
});

test("caller cancellation stays terminal, including a late success and aborting during backoff", async () => {
  const controller = new AbortController(); controller.abort();
  const source = fauxAssistantMessage([], { stopReason: "aborted" });
  assert.equal(normalizeAssistantError(source, controller.signal), source);
  assert.equal(normalizeAssistantError(fauxAssistantMessage("Late success"), controller.signal).stopReason, "aborted");
  const waiting = new AbortController();
  const wait = waitBeforeRetry(10, waiting.signal); waiting.abort();
  assert.equal(await wait, false);
  let calls = 0;
  await assert.rejects(retryAssistantResponse(async () => { calls++; return source; }, controller.signal, 0), { name: "AbortError" });
  assert.equal(calls, 0);
  const active = new AbortController();
  const result = await retryAssistantResponse(async () => { calls++; active.abort(); return source; }, active.signal, 0);
  assert.equal(calls, 1); assert.equal(result.stopReason, "aborted");
});

test("structured provider failures retain safe diagnostics and billed partials with bounded cyclic causes", () => {
  const cause = { code: "ECONNREFUSED", statusCode: 501, cause: undefined as unknown,
    headers: { authorization: "secret-header" }, request: { apiKey: "secret-key" }, response: { body: "secret-body" } };
  cause.cause = cause;
  const partial = fauxAssistantMessage("Retained");
  const message = createAssistantErrorMessage(model, new Error("Transport failed", { cause }), undefined, partial);
  assert.match(message.errorMessage ?? "", /Transport failed.*ECONNREFUSED.*501/);
  assert.doesNotMatch(message.errorMessage ?? "", /secret|authorization|apiKey|\[object Object\]/);
  assert.equal(message.content, partial.content); assert.equal(message.usage, partial.usage);
});

test("a provider AbortError is an error unless the caller cancelled", () => {
  const cause = new DOMException("The operation was aborted", "AbortError");
  assert.equal(createAssistantErrorMessage(model, cause).stopReason, "error");
  assert.equal(normalizeAssistantError(fauxAssistantMessage([], { stopReason: "aborted" })).stopReason, "error");
  const controller = new AbortController(); controller.abort();
  assert.equal(createAssistantErrorMessage(model, cause, controller.signal).stopReason, "aborted");
});
