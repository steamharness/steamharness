import type { Api, AssistantMessage, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { persistentRejection } from "@steamharness/project-configuration";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { readRetryAfterMs } from "../provider/llm/retry-after";

type ThrottledMessage = AssistantMessage & { projectRetryAfterMs?: number };

const QUOTA_CODES = new Set([
  "INSUFFICIENT_QUOTA", "BILLING_HARD_LIMIT_REACHED", "USAGE_LIMIT_EXCEEDED",
  "DAILY_LIMIT_EXCEEDED", "WEEKLY_LIMIT_EXCEEDED", "MONTHLY_LIMIT_EXCEEDED",
]);
const ACCESS_DECISIONS = new Set(["STUDIO_PROJECT_ACCESS_CANCELLED", "STUDIO_PROJECT_ACCESS_DENIED"]);

// These responses already exhausted a separate queue or credential budget,
// or a gateway explicitly rejected a single-use grant. Replaying an identical
// model request would multiply that budget and obscure the original failure.
export function systemModelFailure(message: AssistantMessage) {
  const error = providerHttpError(message);
  if (!error) return;
  const code = providerErrorDetail(error)?.code;
  if ((error.status === 400 && code === "AI_MODEL_HISTORY_REJECTED") ||
    (error.status === 429 && code === "AI_ADMISSION_BUSY") ||
    (error.status === 502 && code === "AI_GATEWAY_AUTH_REJECTED") ||
    ([401, 403, 503, 504].includes(error.status) && code === "AI_CREDENTIAL_LOOKUP_FAILED")) {
    return { status: error.status, code };
  }
}

function terminalCode(status: number, detail: unknown): string | undefined {
  if (!detail || typeof detail !== "object") return;
  const { code, type, reason } = detail as Record<string, unknown>;
  const allowed = status === 403 ? ACCESS_DECISIONS : status === 429 ? QUOTA_CODES : undefined;
  return [code, type, reason].find((value): value is string => typeof value === "string" && !!allowed?.has(value.toUpperCase()));
}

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
  if (message.api === "google-generative-ai") {
    // The Google SDK can leave only the JSON error message. Preserve the
    // terminal quota and admission decisions returned by the system AI relay.
    try {
      const body = JSON.parse(text);
      const code = body?.error?.code;
      const numeric = typeof code === "number" ? code : body?.errCode;
      if (Number.isInteger(numeric) && numeric >= 400 && numeric <= 599) return { status: numeric, detail: text };
      if (typeof code === "string" && (QUOTA_CODES.has(code.toUpperCase()) || code === "AI_ADMISSION_BUSY")) {
        return { status: 429, detail: text };
      }
      if (code === "AI_GATEWAY_AUTH_REJECTED") return { status: 502, detail: text };
    } catch { /* Preserve the adapter's normal classification for non-JSON errors. */ }
  }
}

function providerErrorDetail(error: { status: number; detail: string }): Record<string, unknown> | undefined {
  try {
    const body = JSON.parse(error.detail.replace(/^[45]\d\d\s+/, ""));
    return body?.error ?? (body?.errCode === error.status ? body.data : undefined) ?? body;
  } catch { /* Opaque gateway responses retain the normal retry policy. */ }
}

/** Use a longer cooldown only for connection failures and temporary upstream errors. */
export function providerConnectionFailure(message: AssistantMessage): boolean {
  const error = providerHttpError(message);
  if (error) return [408, 500, 502, 503, 504].includes(error.status);
  return message.stopReason === "error" &&
    /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_[A-Z_]+|TimeoutError|fetch failed|socket hang up|connection (?:error|lost|reset)|request timed out|stream (?:was interrupted|ended without))\b|^terminated$/i.test(message.errorMessage ?? "");
}

export function persistentRequestError(message: AssistantMessage) {
  const error = providerHttpError(message);
  if (!error) return;
  const code = persistentRejection(error.status, providerErrorDetail(error));
  return code && { code, status: error.status };
}

export function providerParameterError(message: AssistantMessage): { param: string; message: string } | undefined {
  const error = providerHttpError(message);
  if (error?.status !== 400) return;
  const detail = providerErrorDetail(error);
  if (typeof detail?.param === "string" && detail.param.trim() && typeof detail.message === "string") {
    return { param: detail.param, message: detail.message };
  }
}

export function isTerminalModelRequest(message: AssistantMessage): boolean {
  if (systemModelFailure(message)) return true;
  if ("projectPersistent" in message && message.errorMessage?.startsWith("Persistent reasoning unavailable:")) return true;
  if (message.rawStopReason === "incomplete.reasoning_deadline_exceeded" ||
    message.errorMessage?.includes("reasoning_deadline_exceeded")) return true;
  const error = providerHttpError(message);
  // An older host suppresses the response body. Repeating the same System AI
  // request cannot fix a rejected payload. Keep provider-specific recovery.
  if (error?.status === 400 && /^workflow-system-/i.test(message.errorMessage ?? "") &&
    !isContextOverflow(message)) return true;
  // A gateway that rejects the experimental mode or clock will not accept
  // ten identical retries. Do not silently lower the requested effort.
  if ("projectPersistent" in message && (error?.status === 400 || error?.status === 403 || error?.status === 422) && !isContextOverflow(message)) return true;
  if (error?.status === 403) return !!terminalCode(403, providerErrorDetail(error));
  // Let Durable handle context overflow with its existing compaction path.
  return error?.status === 400 && !!providerParameterError(message) && !isContextOverflow(message);
}

export function providerThrottle(message: ThrottledMessage): { retryAfterMs: number; exhausted: boolean } | undefined {
  if (message.stopReason !== "error") return;
  const error = providerHttpError(message);
  if (error?.status !== 429 && message.projectRetryAfterMs === undefined) return;
  const exhausted = !!error && !!terminalCode(429, providerErrorDetail(error));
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
  const error = cause as { status?: unknown; statusCode?: unknown; headers?: unknown; error?: unknown } | null;
  const rawStatus = error?.status ?? error?.statusCode;
  const status = typeof rawStatus === "string" && /^\d{3}$/.test(rawStatus) ? Number(rawStatus) : rawStatus;
  // Keep allowlisted decisions in the same envelope as Pi's HTTP adapters.
  // Arbitrary SDK error objects may contain credentials and must not be copied.
  const code = status === 403 || status === 429 ? terminalCode(status, error?.error) ?? terminalCode(status, error) : undefined;
  const diagnostic = describeProviderError(cause);
  return normalizeAssistantError({
    ...(partial ?? { role: "assistant", content: [], api: model.api, provider: model.provider,
      model: model.id, timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
        totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }),
    stopReason: signal?.aborted || cause instanceof Error && cause.name === "AbortError" ? "aborted" : "error",
    errorMessage: code ? `HTTP ${status}: ${JSON.stringify({ code, message: diagnostic })}` : diagnostic,
    ...(status === 429 && error?.headers instanceof Headers && { projectRetryAfterMs: readRetryAfterMs(error.headers.get("retry-after")) }),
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
