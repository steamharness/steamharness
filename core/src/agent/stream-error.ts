import type { Api, AssistantMessage, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { readRetryAfterMs } from "../provider/llm/retry-after";

type ThrottledMessage = AssistantMessage & { projectRetryAfterMs?: number };

const QUOTA_CODES = new Set([
  "INSUFFICIENT_QUOTA", "BILLING_HARD_LIMIT_REACHED", "USAGE_LIMIT_EXCEEDED",
  "DAILY_LIMIT_EXCEEDED", "WEEKLY_LIMIT_EXCEEDED", "MONTHLY_LIMIT_EXCEEDED",
]);

/** SDK adapters throw on 429 before calling onResponse. Capture only the delay,
 * scoped to one attempt, without replacing an embedding host's transport. */
export function observeProviderThrottle(api: Api, options?: SimpleStreamOptions) {
  const hint: { projectRetryAfterMs?: number } = {};
  if (!["steamharness-custom", "openai-responses", "openai-completions", "anthropic-messages"].includes(api)) {
    return { options, hint };
  }
  const request = options?.fetch ?? globalThis.fetch;
  const fetch: typeof request = async (input, init) => {
    const response = await request(input, init);
    if (response.status === 429) hint.projectRetryAfterMs = readRetryAfterMs(response.headers.get("retry-after"));
    return response;
  };
  return { options: { ...options, fetch }, hint };
}

function providerHttpError(message: AssistantMessage): { status: number; detail: string } | undefined {
  if (message.stopReason !== "error" || !message.errorMessage) return;
  const text = message.errorMessage;
  // Pi's adapters flatten SDK HTTP errors into a diagnostic string.
  const prefix = /^(?:[^\r\n]*?\bAPI error \(([45]\d{2})\):\s*|(?:HTTP )?([45]\d{2})(?=[:\s]|$)[:\s]*)/i.exec(text);
  if (prefix) return { status: Number(prefix[1] ?? prefix[2]), detail: text.slice(prefix[0].length) };
  const status = /; HTTP ([45]\d{2})(?=;|$)/.exec(text);
  if (status) return { status: Number(status[1]), detail: text };
}

export function providerParameterError(message: AssistantMessage): { param: string; message: string } | undefined {
  const error = providerHttpError(message);
  if (error?.status !== 400) return;
  try {
    // Responses-compatible endpoints return either a top-level error or an error envelope.
    const body = JSON.parse(error.detail.replace(/^400\s+/, ""));
    const detail = body?.error ?? body;
    if (typeof detail?.param === "string" && detail.param.trim() && typeof detail.message === "string") {
      return { param: detail.param, message: detail.message };
    }
  } catch { /* An unclassified provider failure still uses the retry budget. */ }
}

export function isInvalidModelRequest(message: AssistantMessage): boolean {
  // Let Durable handle context overflow with its existing compaction path.
  return !!providerParameterError(message) && !isContextOverflow(message);
}

export function providerThrottle(message: ThrottledMessage): { retryAfterMs: number; exhausted: boolean } | undefined {
  if (message.stopReason !== "error") return;
  const error = providerHttpError(message);
  if (error?.status !== 429 && message.projectRetryAfterMs === undefined) return;
  let exhausted = false;
  if (error) {
    try {
      const body = JSON.parse(error.detail.replace(/^429\s+/, ""));
      const detail = body?.error ?? body;
      exhausted = [detail?.code, detail?.type, detail?.reason].some(code => typeof code === "string" && QUOTA_CODES.has(code.toUpperCase()));
    } catch { /* Old relays can return a 429 with no body. */ }
  }
  return { retryAfterMs: message.projectRetryAfterMs ?? 0, exhausted };
}

/** Preserve provider diagnostics and distinguish caller cancellation from provider aborts. */
export function normalizeAssistantError(message: AssistantMessage, signal?: AbortSignal): AssistantMessage {
  if (signal?.aborted) return message.stopReason === "aborted" ? message : { ...message, stopReason: "aborted" };
  // A provider's abort is cancellation only when the caller cancelled this request.
  if (message.stopReason === "aborted") return { ...message, stopReason: "error",
    errorMessage: `Model connection lost without a cancellation request (provider reported aborted).${message.errorMessage ? ` ${message.errorMessage}` : ""}` };
  return message;
}

/** Convert only errors caught at a provider boundary, retaining billed partials. */
export function createAssistantErrorMessage(
  model: Model<Api>, cause: unknown, signal?: AbortSignal, partial?: AssistantMessage,
): AssistantMessage {
  const error = cause as { status?: unknown; statusCode?: unknown; headers?: unknown } | null;
  const throttled = (error?.status ?? error?.statusCode) === 429;
  return normalizeAssistantError({
    ...(partial ?? { role: "assistant", content: [], api: model.api, provider: model.provider,
      model: model.id, timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
        totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }),
    stopReason: signal?.aborted || cause instanceof Error && cause.name === "AbortError" ? "aborted" : "error",
    errorMessage: describeProviderError(cause),
    ...(throttled && error?.headers instanceof Headers && { projectRetryAfterMs: readRetryAfterMs(error.headers.get("retry-after")) }),
  }, signal);
}

/** Never serialize request/response objects, headers, credentials or stacks. */
function describeProviderError(cause: unknown, seen = new Set<unknown>()): string {
  if (cause === null || typeof cause !== "object") return String(cause);
  if (seen.has(cause) || seen.size >= 5) return "";
  seen.add(cause);
  const value = cause as Record<string, unknown>;
  const parts: string[] = [];
  const name = typeof value.name === "string" && value.name !== "Error" ? value.name : undefined;
  if (typeof value.message === "string") parts.push(name ? `${name}: ${value.message}` : value.message);
  else if (name) parts.push(name);
  if (typeof value.code === "string" || typeof value.code === "number") parts.push(`code: ${value.code}`);
  for (const key of ["status", "statusCode"] as const) {
    if (typeof value[key] === "number" || typeof value[key] === "string" && /^[45]\d{2}$/.test(value[key])) {
      parts.push(`HTTP ${value[key]}`);
    }
  }
  if (value.cause !== undefined) {
    const nested = describeProviderError(value.cause, seen);
    if (nested) parts.push(`cause: ${nested}`);
  }
  return parts.join("; ") || "Model request failed";
}
