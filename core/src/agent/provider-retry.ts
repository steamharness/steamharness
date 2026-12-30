import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isTerminalModelRequest, normalizeAssistantError, providerConnectionFailure, providerThrottle } from "./stream-error";
import { ProjectConfigurationError } from "../configuration";

/** One initial model request plus at most ten fallback requests. */
export const AGENT_PROVIDER_MAX_RETRIES = 10;

/** Minimum wait for a transient or throttled request. Never shorten a server deadline
 * to fit the automatic retry window or retry a known billing rejection. */
export function providerRetryDelay(message: AssistantMessage, attempt: number, baseDelayMs = 500): number | false {
  if (isTerminalModelRequest(message)) return false;
  const throttle = providerThrottle(message);
  if (!throttle) {
    // Keep the initial fast retries. Longer outages need more time for the
    // connection to recover, without increasing the number of model calls.
    const backoff = baseDelayMs * 2 ** (attempt - 1);
    if (backoff <= 8_000 || !providerConnectionFailure(message)) return 0;
    return Math.ceil(Math.min(backoff, 20_000) * (1 - Math.random() * 0.25));
  }
  if (throttle.exhausted) return false;
  if (throttle.retryAfterMs > 120_000) {
    message.errorMessage = `${message.errorMessage} (Retry-After: ${Math.ceil(throttle.retryAfterMs / 1000)}s exceeds the 120s automatic retry limit.)`;
    return false;
  }
  if (throttle.retryAfterMs > 0) return throttle.retryAfterMs;
  return Math.ceil(Math.min(baseDelayMs * 4 * 2 ** Math.max(0, attempt - 1), 60_000) * (1 - Math.random() * 0.25));
}

/** Revalidate the same frozen configuration before allowing a model or tool request. */
export async function retryAgentConfigurationAccess(check: () => Promise<void>, options: {
  signal?: AbortSignal; delayMs?: number; onRetry?: (attempt: number, error: Error) => Promise<void>;
} = {}): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted();
    try { await check(); options.signal?.throwIfAborted(); return; }
    catch (error) {
      options.signal?.throwIfAborted();
      if (!(error instanceof ProjectConfigurationError) || error.code !== "CONFIGURATION_FORBIDDEN"
        || attempt >= AGENT_PROVIDER_MAX_RETRIES) throw error;
      await options.onRetry?.(attempt + 1, error);
      await waitBeforeRetry(attempt + 1, options.signal, options.delayMs);
      options.signal?.throwIfAborted();
    }
  }
}

/** Apply the same request budget and cooldown to non-streaming calls. */
export async function retryAssistantResponse(
  produce: () => Promise<AssistantMessage>, signal?: AbortSignal, baseDelayMs = 500,
): Promise<AssistantMessage> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    // The caller catches only provider errors inside produce. Host callbacks
    // (usage accounting, storage and observers) must still reject immediately.
    const message = normalizeAssistantError(await produce(), signal);
    if (message.stopReason !== "error" || attempt >= AGENT_PROVIDER_MAX_RETRIES) return message;
    const delay = providerRetryDelay(message, attempt + 1, baseDelayMs);
    if (delay === false) return message;
    if (!await waitBeforeRetry(attempt + 1, signal, baseDelayMs, delay)) return { ...message, stopReason: "aborted" };
  }
}

/** An abort interrupts the bounded exponential backoff immediately. */
export function waitBeforeRetry(attempt: number, signal?: AbortSignal, baseDelayMs = 500, minimumMs = 0): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  const backoff = Math.min(baseDelayMs * 2 ** Math.max(0, attempt - 1), 8_000) * (1 - Math.random() * 0.25);
  const delayMs = Math.max(minimumMs, backoff);
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(false); };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
