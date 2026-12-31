import { maskDiagnostic } from '../diagnostic-mask';
import { t } from '../localization';
import { persistentRejection } from '@steamharness/project-configuration';

export interface ModelNotice { summary: string; hint: string; attempts?: number; projectAccess?: 'cancelled' | 'denied' }

const quotaCodes = ['USAGE_LIMIT_EXCEEDED', 'INSUFFICIENT_QUOTA', 'BILLING_HARD_LIMIT_REACHED'];
const windowCodes = ['DAILY_LIMIT_EXCEEDED', 'WEEKLY_LIMIT_EXCEEDED', 'MONTHLY_LIMIT_EXCEEDED'];

// Older conversations contain only the provider's formatted diagnostic. Parse
// the envelope, not status-like numbers or instructions inside arbitrary text.
function failureEnvelope(raw: string) {
  const message = raw.slice(0, 16_000).trim();
  const failed = /^The model request failed (\d{1,3}) times in a row \(/.exec(message);
  const text = failed ? message.slice(failed[0].length).replace(/\)\.$/, '') : message;
  const server = /^(?:SteamHarness Server (?:returned an invalid response|request failed|返回了无效响应|请求失败)|The private AI service credential request failed|内部 AI 服务凭据请求失败)\s*[(（](?:HTTP )?(\d{3})[)）]/i.exec(text);
  const api = /^(?:(?:[^\r\n]{1,180} )?API error \(([45]\d\d)\):\s*|(?:HTTP )?([45]\d\d)(?=[:\s]|$)[:\s]*)/i.exec(text);
  const status = Number(server?.[1] ?? api?.[1] ?? api?.[2] ?? /; HTTP ([45]\d\d)(?:;|$)/.exec(text)?.[1]);
  const system = !!server || /^workflow-system-/i.test(text);
  const detail = api ? text.slice(api[0].length).replace(/^[45]\d\d\s+/, '') : text;
  let error: Record<string, unknown> | undefined;
  if (detail.startsWith('{')) {
    try {
      const body = JSON.parse(detail);
      error = body?.error ?? body;
    } catch { /* A truncated or non-JSON response still has a status. */ }
  }
  const codes = [error?.code, error?.type, error?.reason].filter((v): v is string => typeof v === 'string').map(v => v.toUpperCase());
  const has = (...values: string[]) => values.some(value => codes.includes(value));
  const interrupted = !!api && status === 502 && has('AI_GATEWAY_AUTH_REJECTED');
  return { failed, text, server, api, status, system, detail, error, has, interrupted };
}

export function modelNotice(raw: string, options?: { failed?: boolean }): ModelNotice | undefined {
  const { failed, text, server, api, status, system, detail, error, has, interrupted } = failureEnvelope(raw);
  const notice = (summary: string, hint: string): ModelNotice => ({summary, hint, ...(failed && {attempts: Number(failed[1])})});
  if (api && status === 429 && has('AI_ADMISSION_BUSY')) return notice(t('Model request queue busy'),
    t('Wait for a running request to finish, then retry in this conversation.'));
  if (interrupted) return notice(t('Model reply interrupted'),
    t('Review any changes already made, then send “continue” in this conversation.'));
  if (status === 409 && system) return notice(t('Conflicting model requests'),
    t('Wait for a running request to finish, then retry in this conversation.'));
  if (text === 'System AI credential lookup timed out.' || text === 'Model service connection timed out.' ||
    api && status === 504 && has('AI_CREDENTIAL_LOOKUP_FAILED')) {
    return notice(t('Model service connection timed out'), t('Send “continue” in this conversation. If the problem persists, check the connection between Studio and the server.'));
  }
  if (api && status === 400 && has('AI_MODEL_HISTORY_REJECTED')) return notice(t('Model reply interrupted'),
    t('Review any changes already made, then send “continue” in this conversation.'));
  if (api && status === 503 && has('AI_CREDENTIAL_LOOKUP_FAILED') ||
    /^(?:Could not connect to the private AI service to load credentials|无法连接内部 AI 服务获取凭据).*https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?$/i.test(text)) {
    return notice(t('Cannot load System AI models'), t('Send “continue” in this conversation. If the problem persists, check the connection between Studio and the server.'));
  }
  if (api && [401, 403].includes(status) && has('AI_CREDENTIAL_LOOKUP_FAILED')) {
    return notice(t('System AI access unavailable'), t('Sign in to SteamHarness again, then refresh the model list.'));
  }
  const persistent = api ? persistentRejection(status, error) : undefined;
  if (persistent === 'PERSISTENT_CLOCK_UNSUPPORTED') {
    return notice(t('Persistent reasoning unavailable'), t('This endpoint rejected the hosted clock tool. Choose a fixed effort such as Max, or select a compatible endpoint.'));
  }
  if (persistent || text.startsWith('Persistent reasoning unavailable:') ||
    text.startsWith('Persistent reasoning requires GPT-6.3 Astra on an OpenAI Responses endpoint')) {
    return notice(t('Persistent reasoning unavailable'), t('Choose a fixed effort or switch to an OpenAI Responses endpoint that supports Persistent.'));
  }
  if (status === 403 && has('STUDIO_PROJECT_ACCESS_CANCELLED')) return { ...notice(t('Model authorization cancelled'), t('Send the message again and allow model access when prompted.')), projectAccess:'cancelled' };
  if (status === 403 && has('STUDIO_PROJECT_ACCESS_DENIED')) return { ...notice(t('Project access denied'), t('Review model access in project permissions before retrying.')), projectAccess:'denied' };
  if (has('STUDIO_PROJECT_ACCESS_STORAGE')) return notice(t('Cannot read project permissions'), t('Check that Studio can access its data folder.'));
  if (text === 'This run configuration is not available to this account.') return notice(t('Run configuration unavailable'), t('Check account permissions or select an accessible configuration.'));
  if (/^(?:Session settings changed while starting the agent\. Retry sending the message\.|启动智能体期间会话设置已更新，请重试发送消息。)$/.test(text)) {
    return notice(t('Session settings updated while sending'), t('Retry sending the message to use the latest model and session settings.'));
  }
  if (/^(?:The session closed before the request started\. Retry after reconnecting\.|请求开始前会话已关闭，请重新连接后重试。)$/.test(text)) {
    return notice(t('Session closed before sending'), t('Reconnect or reload this view, then retry sending the message.'));
  }
  if (options?.failed && /^(?:Stopped|已停止)$/.test(text)) {
    return notice(t('Request interrupted before completion'), t('The session was reset or stopped before the model responded. Click Retry to send the message again.'));
  }
  if (/^(?:The agent owner disconnected\.|The agent session disconnected before confirming the request\. Retry sending the message\.|智能体会话在确认请求前意外断开，请重试发送消息。|The workflow ended without an active agent session\.|Workflow runtime exited \([^)]+\)\.)$/.test(text)) {
    return notice(t('Agent process disconnected'), t('The local agent process exited before confirming the request. Retry sending the message, or check Studio logs if this keeps happening.'));
  }
  if (/^(?:The agent session is not ready\.|Agent command confirmation could not be recovered\. Retry to check the same request\.|未能恢复智能体命令确认，请重试以检查同一请求。)$/.test(text)) {
    return notice(t('Agent session did not respond in time'), t('Retry to check or resend the message. If this keeps happening, reload the conversation or restart Studio.'));
  }
  if (/^(?:This system AI model is unavailable\.|This account has no available server AI credentials\.|当前账户没有可用的服务器 AI 凭据|当前账户没有可供智能体使用的系统 AI 配置)/.test(text)) {
    return notice(t('System AI model unavailable'), t('Check your account and plan, then refresh the model list.'));
  }
  if (/^(?:The selected AI model is no longer configured\.|Add a model in (?:user settings|Project configurations) before running this project\.)/.test(text)) {
    return notice(t('No model selected'), t('Add a model in settings or select an available model.'));
  }
  if (/^This project only allows system AI\./.test(text)) return notice(t('This project requires System AI'), t('Select a system model instead of a custom model.'));
  if (/^(?:Could not connect to the private AI service to load credentials|无法连接内部 AI 服务获取凭据)/.test(text)) {
    return notice(t('Cannot load System AI models'), t('Check your network and sign in to SteamHarness again if needed.'));
  }
  if (/^(?:The selected server AI credential is no longer valid|The server AI credential expired|System AI requires a Server connection|所选服务器 AI 凭据已失效|服务器 AI 凭据已过期)/.test(text)) {
    return notice(t('System AI access unavailable'), t('Sign in to SteamHarness again, then refresh the model list.'));
  }
  if (/^(?:The private AI service returned an invalid AI credential catalog|内部 AI 服务返回了无效的 AI 凭据目录)/.test(text)) {
    return notice(t('Cannot load System AI models'), t('Refresh the model list. If the problem persists, check the server configuration.'));
  }
  if (server && /invalid response|无效响应/.test(text)) return notice(t('Unexpected server response'), t('Check your network and sign in to SteamHarness again if needed.'));
  // The same alert also reports attachment, file and workspace operations.
  // A status on its own cannot identify the operation as a model request.
  const provider = !!(failed || server || api?.[1] || /^\d{3} status code \(no body\)/i.test(text));
  const modelCode = has(...quotaCodes, ...windowCodes, 'INSUFFICIENT_BALANCE', 'RATE_LIMIT_EXCEEDED', 'INVALID_API_KEY',
    'AUTHENTICATION_ERROR', 'MODEL_NOT_FOUND', 'CONTEXT_LENGTH_EXCEEDED', 'CONTEXT_WINDOW_EXCEEDED');
  if (status && !provider && !modelCode && !error?.param) return;
  if (status === 429 || status === 402) {
    const reset = t('Wait for the quota to reset or choose a model with a separate quota.');
    const quota = has(...quotaCodes);
    // Before the relay supplied a reason field it returned one of these fixed messages.
    const legacy = quota && typeof error?.message === 'string' ? error.message : '';
    if (has('DAILY_LIMIT_EXCEEDED') || /reason="DAILY_LIMIT_EXCEEDED"|^Daily model quota exhausted\.|^今日模型额度已用完/.test(legacy)) return notice(t('Daily model quota exhausted'), reset);
    if (has('WEEKLY_LIMIT_EXCEEDED') || /reason="WEEKLY_LIMIT_EXCEEDED"|^Weekly model quota exhausted\.|^本周模型额度已用完/.test(legacy)) return notice(t('Weekly model quota exhausted'), reset);
    if (has('MONTHLY_LIMIT_EXCEEDED') || /reason="MONTHLY_LIMIT_EXCEEDED"|^Monthly model quota exhausted\.|^本月模型额度已用完/.test(legacy)) return notice(t('Monthly model quota exhausted'), reset);
    if (quota) return notice(t('Model quota exhausted'), t('Check your plan or balance. Models on the same plan may share this quota.'));
    if (status === 402 || has('INSUFFICIENT_BALANCE')) return notice(t('Model billing issue'),t('Check your plan or balance. Models on the same plan may share this quota.'));
    const delay = /\(Retry-After: (\d{1,10})s exceeds the \d+s automatic retry limit\.\)$/.exec(text)?.[1];
    return notice(t('Model requests limited'), delay ? t('The service requested a wait of {0} seconds. Try again after that interval.', delay)
      : t('Try again later. If this continues, check the request limits and remaining quota.'));
  }
  if (status === 401 || has('INVALID_API_KEY', 'AUTHENTICATION_ERROR')) return notice(t('Model authentication failed'),
    system ? t('Sign in to SteamHarness again, then refresh the model list.') : t('Check the API key in model settings and replace it if it has expired.'));
  if (status === 403) return notice(t('Model access denied'), system ? t('Check your plan and whether this account has permission to use the model.') : t('Check the API key and whether it has access to this model.'));
  if (status === 404 || status === 405 || has('MODEL_NOT_FOUND')) return notice(t('Model or endpoint not found'),
    system ? t('Check your account and plan, then refresh the model list.') : t('Check the API URL, API type and model name in your model settings.'));
  if (has('CONTEXT_LENGTH_EXCEEDED','CONTEXT_WINDOW_EXCEEDED') || /^(?:context (?:window|length) exceeded|prompt is too long)/i.test(detail)) {
    return notice(t('Model context limit reached'), t('Shorten the input, remove large attachments, or start a new conversation.'));
  }
  if (status === 413) return notice(t('Model request too large'), t('Reduce attachment sizes or send the content in smaller parts.'));
  if (status === 400 || status === 422) {
    const param = typeof error?.param === 'string' && /^[\w.[\]-]{1,100}$/.test(error.param) ? diagnosticText(error.param) : undefined;
    return param ? notice(t('Model parameter rejected'), t('Check whether this model supports the parameter {0}.',param))
      : notice(t('Model rejected the request'), t('Check the model’s input format, attachments and supported features.'));
  }
  // Network codes can also come from git, attachments or project operations.
  // Only recognize a provider envelope or a standalone transport diagnostic.
  const transport = provider || /^(?:(?:the )?(?:model )?request timed out|(?:TypeError: )?fetch failed|connection error)\b/i.test(text)
    || /^(?:Error: )?(?:(?:read|write|connect|getaddrinfo) )?(?:E[A-Z_]{3,}|UND_ERR_[A-Z_]+|TimeoutError|socket hang up)\b/.test(text);
  if (status === 408 || status === 504 || transport && /\b(?:ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|TimeoutError|request timed out)\b/i.test(text)) {
    return notice(t('Model request timed out'), t('Check your network and try again later.'));
  }
  if (status >= 500) return notice(t('Model service temporarily unavailable'), t('Try again later or select a different model service.'));
  if (transport && /\b(?:ECONNRESET|EPIPE|UND_ERR_SOCKET|socket hang up)\b/i.test(text)
    || /^(?:terminated$|Model connection lost|Upstream response stream was interrupted|(?:The )?model stream ended without)/i.test(text)) {
    return notice(t('Model connection interrupted'), t('Check your network. Review completed tool actions before retrying.'));
  }
  if (transport && /\b(?:ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ENETUNREACH)\b|^(?:TypeError: )?fetch failed\b|^Connection error\.?$/i.test(text)) {
    return notice(t('Cannot connect to the model service'), t('Check the network, proxy and service address.'));
  }
  if (failed || api?.[1]) return notice(t('Model request failed'), t('Open the technical details to check the cause before retrying.'));
}

export function diagnosticText(raw: string): string {
  const limit = 16_000;
  let value = raw.slice(0, limit);
  if (value.trim() === 'System AI credential lookup timed out.' || value.trim() === 'Model service connection timed out.') {
    return 'AI_CATALOG_TIMEOUT';
  }
  if (/AI_CREDENTIAL_LOOKUP_FAILED/i.test(value)) {
    const { api, status, has } = failureEnvelope(value);
    if (api && [401, 403, 503, 504].includes(status) && has('AI_CREDENTIAL_LOOKUP_FAILED')) {
      return `HTTP ${status} · AI_CATALOG_${status === 504 ? 'TIMEOUT' : status === 503 ? 'UNAVAILABLE' : 'DENIED'}`;
    }
  }
  // Saved failures can contain implementation details from older relays.
  // Keep the provider, status and code without rewriting the stored message.
  if (/AI_GATEWAY_AUTH_REJECTED/i.test(value)) {
    const { failed, text, detail, interrupted } = failureEnvelope(value);
    if (interrupted) {
      const prefix = text.slice(0, -detail.length);
      value = (failed?.[0] ?? '') + prefix + '{"code":"AI_GATEWAY_AUTH_REJECTED"}' + (failed ? ').' : '');
    }
  }
  const text = maskDiagnostic(value);
  return raw.length > limit ? `${text}\n${t('The response was shortened.')}` : text;
}
