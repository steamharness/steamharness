// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initI18n } from '@steamharness/i18n';
import { renderRequestError, RequestErrorAlert } from '../web/ui/request-error';
import { InputPrompt } from '../web/ui/input-prompt';
import type { ConversationMessage, Project } from '../web/workflow-types';

const host = vi.hoisted(() => ({ postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn() }));
vi.mock('../web/ui/host', () => ({ acquireProjectHost: () => host }));
vi.mock('../web/ui/conversation-tools', () => ({ ConversationTools: class { open = false; close() {} closeUsage() {} } }));
const listeners: { target: EventTarget; type: string; listener: EventListenerOrEventListenerObject; options?: boolean | AddEventListenerOptions }[] = [];
const page = '<html>\n<head><title>404 Not Found</title></head>\n<body><center><h1>404 Not Found</h1></center><hr><center>nginx</center></body>\n</html>';
const failure = `configured-example API error (404): 404 ${page}`;

beforeEach(() => { initI18n({ preference: 'en' }); });
afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  for (const { target, type, listener, options } of listeners.splice(0)) target.removeEventListener(type, listener, options);
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  document.body.replaceChildren();
});

it.each([
  ['en', 'Request failed (HTTP 404).', 'Check the API URL, API type and model name in your model settings.', 'Technical details'],
  ['zh-CN', '请求失败（HTTP 404）。', '请检查模型设置中的 API 地址、接口类型和模型名称。', '技术详情'],
] as const)('summarizes a proxy error page in %s and keeps its original text collapsed', (language, summary, hint, label) => {
  initI18n({ preference: language });
  const root = document.createElement('div'); document.body.append(root);
  renderRequestError(root, failure);
  expect(root.hidden).toBe(false);
  expect(root.querySelector('.request-error-summary')!.textContent).toBe(summary);
  expect(root.querySelector('.request-error-hint')!.textContent).toBe(hint);
  const details = root.querySelector('details')!;
  expect(details.open).toBe(false); expect(details.querySelector('summary')!.textContent).toBe(label);
  expect(details.querySelector('pre')!.textContent).toBe(failure);
  expect(root.querySelector('html, head, body, h1')).toBeNull();
});

it.each([
  [401, 'API key'], [403, 'API key'], [405, 'API URL'], [408, 'timed out'],
  [429, 'quota'], [500, 'temporarily unavailable'], [502, 'temporarily unavailable'],
  [503, 'temporarily unavailable'], [504, 'timed out'], [422, 'service URL'],
])('uses HTTP %i from the response prefix rather than status-looking text inside the page', (status, hint) => {
  const root = document.createElement('div');
  renderRequestError(root, `HTTP ${status}: ${page}`);
  expect(root.querySelector('.request-error-summary')!.textContent).toBe(`Request failed (HTTP ${status}).`);
  expect(root.querySelector('.request-error-hint')!.textContent).toContain(hint);
});

it('handles a bare error page and a page without an HTTP status without inventing a status', () => {
  const root = document.createElement('div');
  renderRequestError(root, page);
  expect(root.querySelector('.request-error-summary')!.textContent).toBe('Request failed (HTTP 404).');
  renderRequestError(root, '<!doctype html><html><body>Sign in to continue</body></html>');
  expect(root.querySelector('.request-error-summary')!.textContent).toBe('The service returned an unexpected page.');
  expect(root.querySelector('.request-error-hint')!.textContent).toContain('service URL');
});

it('keeps untrusted HTML inert and bounds diagnostic text from large gateway pages', () => {
  const root = document.createElement('div');
  const error = `API error (502): <html><body><script>window.injected = true</script><img src="https://example.invalid/track" onerror="alert(1)">${'x'.repeat(30_000)}</body></html>`;
  renderRequestError(root, error);
  expect(root.querySelector('script, img, iframe')).toBeNull();
  expect(root.querySelector('details')!.open).toBe(false);
  expect(root.querySelector('pre')!.textContent).toContain('<script>');
  expect(root.querySelector('pre')!.textContent!.length).toBeLessThan(16_100);
  expect(root.querySelector('pre')!.textContent).toContain('The response was shortened.');
});

it('preserves expanded diagnostics through updates, clears them on retry, and keeps ordinary errors readable', () => {
  const root = document.createElement('div');
  renderRequestError(root, failure);
  const details = root.querySelector('details')!; details.open = true;
  renderRequestError(root, failure);
  expect(root.querySelector('details')).toBe(details); expect(details.open).toBe(true);
  renderRequestError(root);
  expect(root.hidden).toBe(true); expect(root.textContent).toBe('');
  renderRequestError(root, failure);
  expect(root.querySelector('details')!.open).toBe(false);
  for (const error of ['Run failure', 'Please enter <model>.', 'Expected an <html> element.', 'Saved 429 records', '404 files changed', 'HTTP 403: File access denied', 'Cannot parse JSON: {"code":"insufficient_quota"}']) {
    renderRequestError(root, error);
    expect(root.textContent).toBe(error); expect(root.querySelector('details')).toBeNull();
    expect(root.classList.contains('request-error')).toBe(false);
  }
});

it.each([
  ['workflow-system-example:9 API error (429): {"code":"insufficient_quota","reason":"DAILY_LIMIT_EXCEEDED"}', '今日', '重置'],
  ['429 {"error":{"type":"WEEKLY_LIMIT_EXCEEDED"}}', '本周', '重置'],
  ['429 {"error":{"code":"USAGE_LIMIT_EXCEEDED","message":"reason=\\"MONTHLY_LIMIT_EXCEEDED\\""}}', '本月', '重置'],
  ['API error (429): {"code":"insufficient_quota"}', '额度已用完', '余额'],
  ['API error (429): 429 status code (no body)', '请求受限', '额度'],
  ['API error (429): {"code":"rate_limit_exceeded"}', '请求受限', '稍后'],
  ['API error (429): 429 status code (no body) (Retry-After: 3600s exceeds the 120s automatic retry limit.)', '请求受限', '3600'],
  ['workflow-system-example:9 API error (401): 401 status code (no body)', '身份验证', '登录'],
  ['configured-demo API error (401): Invalid API key', '身份验证', 'API 密钥'],
  ['workflow-system-example:9 API error (403): 403 status code (no body)', '访问', '权限'],
  ['API error (403): {"code":"studio_project_access_cancelled"}', '已取消', '授权'],
  ['API error (403): {"code":"studio_project_access_denied"}', '已拒绝', '权限'],
  ['SteamHarness Server returned an invalid response (HTTP 403).', '响应异常', '登录'],
  ['Could not connect to the private AI service to load credentials: https://example.invalid', '系统 AI', '网络'],
  ['Could not connect to the private AI service to load credentials: http://127.0.0.1:54000', '系统 AI', 'Studio'],
  ['workflow-system-example:9 API error (409): 409 status code (no body)', '请求冲突', '运行'],
  ['API error (429): {"code":"AI_ADMISSION_BUSY"}', '队列繁忙', '本对话'],
  ['API error (502): {"code":"AI_GATEWAY_AUTH_REJECTED"}', '回复中断', '继续'],
  ['API error (400): {"code":"AI_MODEL_HISTORY_REJECTED"}', '回复中断', '继续'],
  ['The server AI credential expired and could not be refreshed.', '访问不可用', '登录'],
  ['The private AI service returned an invalid AI credential catalog.', '系统 AI', '服务端配置'],
  ['This system AI model is unavailable. Check your account and model settings.', '模型不可用', '套餐'],
  ['API error (400): {"error":{"code":"context_length_exceeded"}}', '上下文', '新对话'],
  ['API error (400): {"param":"tools[2].strict","message":"unsupported"}', '参数', 'tools[2].strict'],
  ['API error (413): 413 status code (no body)', '过大', '附件'],
  ['configured-demo API error (404): 404 status code (no body)', '找不到', '模型名称'],
  ['API error (503): {"message":"Private gateway failure"}', '暂时不可用', '稍后'],
  ['API error (504): timeout', '超时', '网络'],
  ['TypeError: fetch failed; cause: read ECONNRESET', '中断', '网络'],
  ['This run configuration is not available to this account.', '运行配置', '权限'],
])('provides a localized reason and next step for %s', (raw, title, hint) => {
  initI18n({ preference:'zh-CN' });
  const root = document.createElement('div');
  renderRequestError(root, raw);
  expect(root.querySelector('.request-error-summary')?.textContent).toContain(title);
  expect(root.querySelector('.request-error-hint')?.textContent).toContain(hint);
  expect(root.querySelector('details')?.open).toBe(false);
  expect(root.querySelector('pre')?.textContent).toBe(raw);
});

it.each(['en', 'zh-CN'] as const)('keeps model lookup timeouts distinct from sign-in failures in %s', language => {
  initI18n({preference:language});
  const root = document.createElement('div');
  for (const error of ['System AI credential lookup timed out.', 'Model service connection timed out.',
    'API error (504): {"code":"AI_CREDENTIAL_LOOKUP_FAILED","message":"credential lookup timed out"}']) {
    renderRequestError(root, error);
    expect(root.textContent).toContain(language === 'zh-CN' ? '继续' : 'continue');
    expect(root.textContent).not.toMatch(/凭据|凭证|credential|登录|sign in/i);
    expect(root.querySelector('pre')?.textContent).toContain('AI_CATALOG_TIMEOUT');
  }
  renderRequestError(root,'API error (401): {"code":"AI_CREDENTIAL_LOOKUP_FAILED"}');
  expect(root.textContent).toContain(language === 'zh-CN' ? '登录' : 'Sign in');
  expect(root.querySelector('pre')?.textContent).toBe('HTTP 401 · AI_CATALOG_DENIED');
});

it.each(['en', 'zh-CN'] as const)('keeps only safe diagnostics for interrupted replies in %s, including saved errors', language => {
  initI18n({ preference: language });
  const root = document.createElement('div');
  const prefix = 'workflow-system-example:9 API error (502): ';
  const code = 'AI_GATEWAY_AUTH_REJECTED';
  const error = {code, message:'临时凭据 / request credential'};
  for (const body of [error, {error}]) {
    const message = prefix + JSON.stringify(body);
    for (const raw of [message, `The model request failed 2 times in a row (${message}).`]) {
      renderRequestError(root, raw);
      expect(root.querySelector('.request-error-summary')?.textContent).toBe(language === 'en' ? 'Model reply interrupted' : '模型回复中断');
      expect(root.querySelector('.request-error-hint')?.textContent).toContain(language === 'en' ? 'continue' : '继续');
      expect(root.querySelector('pre')?.textContent).toBe(raw.replace(JSON.stringify(body), JSON.stringify({code})));
      expect(root.textContent).not.toMatch(/凭据|credential|管理员|administrator/i);
    }
  }
  for (const raw of ['Saved ' + JSON.stringify(error), prefix + JSON.stringify({message:code}), 'API error (400): ' + JSON.stringify(error)]) {
    renderRequestError(root, raw);
    expect(root.textContent).toContain(raw);
  }
});

it('describes the last failure separately from the total number of attempts and redacts diagnostics', () => {
  const root = document.createElement('div');
  const raw = 'The model request failed 11 times in a row (workflow-system-example:9 API error (429): {"code":"insufficient_quota","reason":"DAILY_LIMIT_EXCEEDED","message":"Authorization: Bearer private-value","api_key":"secret-value"}).';
  renderRequestError(root,raw);
  expect(root.querySelector('.request-error-summary')?.textContent).toMatch(/daily/i);
  expect(root.querySelector('.request-error-hint')?.textContent).toMatch(/reset/);
  expect(root.querySelector('.request-error-attempts')?.textContent).toContain('11');
  expect(root.textContent).not.toMatch(/private-value|secret-value/);
  initI18n({preference:'zh-CN'});renderRequestError(root,raw);
  expect(root.querySelector('.request-error-summary')?.textContent).toContain('今日');
  expect(root.querySelector('.request-error-attempts')?.textContent).toContain('11');
  renderRequestError(root,'API error (429): {"message":"daily_limit_exceeded"}');
  expect(root.querySelector('.request-error-summary')?.textContent).not.toContain('今日');
  expect(root.querySelector('.request-error-attempts')).toBeNull();
});

it.each(['en', 'zh-CN'] as const)('explains a rejected hosted clock without blaming attachments in %s', language => {
  initI18n({ preference: language });
  const root = document.createElement('div');
  for (const detail of [{ message: 'Unsupported tool type: clock', type: 'invalid_request_error' },
    { code: 'PERSISTENT_CLOCK_UNSUPPORTED' }]) {
    renderRequestError(root, 'workflow-system-example:9 API error (400): ' + JSON.stringify(detail));
    expect(root.querySelector('.request-error-summary')?.textContent).toBe(language === 'en' ? 'Persistent reasoning unavailable' : '持续推理（Persistent）不可用');
    expect(root.querySelector('.request-error-hint')?.textContent).toMatch(/clock.*Max/);
  }
  for (const failure of ['API error (400): {"code":"PERSISTENT_REASONING_UNSUPPORTED"}',
    'Persistent reasoning unavailable: the endpoint returned a fixed effort.',
    'API error (400): {"param":"reasoning.effort","message":"Invalid value: disabled."}',
    'Persistent reasoning requires GPT-6.3 Astra on an OpenAI Responses endpoint that supports the hosted clock.',
    'workflow-system-example:9 API error (403): {"code":"PERSISTENT_REASONING_UNSUPPORTED"}']) {
    renderRequestError(root, failure);
    expect(root.querySelector('.request-error-hint')?.textContent).toContain('OpenAI Responses');
  }
  renderRequestError(root, 'workflow-system-example:9 API error (400): 400 status code (no body)');
  expect(root.querySelector('.request-error-summary')?.textContent).not.toContain('Persistent');
});

it('does not leak credentials through unclassified text, URLs or nested diagnostics', () => {
  const root = document.createElement('div');
  for (const raw of [
    'Lookup failed: https://example:secret-url@host.invalid/path?refresh_token=secret-refresh',
    'API error (503): {"error":{"message":"Cookie: first=secret-one; second=secret-two","apiKey":"secret-utf8 phrase","refreshToken":"secret-refresh"}}',
    'API error (401): ' + JSON.stringify({ message: JSON.stringify({ access_token:'secret-embedded' }) }),
    'API error (400): {"param":"sk-secret-secret-secret","message":"invalid"}',
    'Upload failed: Authorization: Bearer secret-auth',
  ]) {
    renderRequestError(root,raw);
    expect(root.textContent).not.toContain('secret-');
    expect(root.textContent).toContain('[redacted]');
  }
});

it('also redacts errors shown beside pending input', () => {
  const prompt = new InputPrompt({ requestId:'id', nodeName:'input', title:'Confirm', params:[] }, {submit(){},stop(){}});
  prompt.credentialFailed('Request failed: Bearer private-token');
  expect(prompt.root.querySelector('[role=alert]')?.textContent).toBe('Request failed: Bearer [redacted]');
});

it('prefers structured errors over HTML in an error field and keeps attempt counts on error pages', () => {
  const root = document.createElement('div');
  renderRequestError(root,`API error (429): ${JSON.stringify({code:'insufficient_quota',reason:'DAILY_LIMIT_EXCEEDED',message:page})}`);
  expect(root.querySelector('.request-error-summary')?.textContent).toBe('Daily model quota exhausted');
  renderRequestError(root,`The model request failed 11 times in a row (workflow-system-demo API error (403): ${page}).`);
  expect(root.querySelector('.request-error-attempts')?.textContent).toContain('11');
  expect(root.querySelector('.request-error-hint')?.textContent).not.toContain('API key');
  expect(root.querySelector('html,head,body,h1')).toBeNull();
});

it('does not turn unrelated HTTP and network failures into model or key problems', () => {
  const root = document.createElement('div');
  for (const raw of ['HTTP 403: {"code":"storage_denied"}', 'File sync failed: ECONNRESET', 'Git fetch: request timed out', 'HTTP 429: {"type":"upload_rate_limit"}']) {
    renderRequestError(root,raw);
    expect(root.textContent).toBe(raw);
  }
});

it.each([['en', 'Dismiss error'], ['zh-CN', '关闭错误提示']] as const)('dismisses %s alerts without clearing their validation result or diagnostics', (language, label) => {
  initI18n({ preference: language });
  const root = document.createElement('div'), alert = new RequestErrorAlert(root);
  alert.show(failure);
  const close = root.querySelector('button')!, details = root.querySelector('details')!;
  expect(close.type).toBe('button'); expect(close.ariaLabel).toBe(label);
  details.open = true; close.click();
  expect(root.hidden).toBe(true); expect(alert.hasError).toBe(true);
  alert.show(failure);
  expect(root.hidden).toBe(false); expect(root.querySelector('details')).toBe(details); expect(details.open).toBe(true);
  alert.show();
  expect(root.hidden).toBe(true); expect(alert.hasError).toBe(false);
  alert.show('Please select a model.');
  expect(root.querySelector('.request-error-content')?.textContent).toBe('Please select a model.');
  expect(root.querySelectorAll('button')).toHaveLength(1);
});

it('formats saved Conversation failures, retry errors and request alerts without changing history', async () => {
  vi.resetModules(); vi.useFakeTimers(); host.postMessage.mockReset();
  for (const target of [window, document]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => {
      if (listener) listeners.push({ target, type, listener, options });
      add(type, listener, options);
    });
  }
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  const matches = Element.prototype.matches;
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector) {
    return selector === ':popover-open' ? false : matches.call(this, selector);
  });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  document.documentElement.lang = 'en'; document.body.innerHTML = '<div id="app"></div>';
  await import('../web/ui/main');
  const project: Project = { id: 'errors', uri: 'file:///errors', folderPath: '/errors', name: 'Errors', projectType: 'bot',
    entryId: 'main', aggregateName: 'Errors', defaultEntry: 'main', entryRoot: '/errors',
    entries: [{ entryId: 'main', name: 'Main', type: 'bot', root: '.', entry: 'index.ts' }], fields: [], entrypoints: [] };
  const answer: ConversationMessage = { id: 'answer', role: 'assistant', content: '', status: 'failed', error: failure, model: 'My model' };
  const emit = (data: object) => window.dispatchEvent(new MessageEvent('message', { data }));
  const render = async (status = answer.status) => {
    emit({ type: 'state', project, sessions: [{ id: 'session', title: 'Error', messages: [{ ...answer, status }] }], activeId: 'session', running: status === 'running' });
    await vi.advanceTimersByTimeAsync(1);
  };
  await render();
  const error = document.querySelector<HTMLElement>('.message-error')!;
  expect(error.querySelector('.request-error-summary')!.textContent).toBe('Request failed (HTTP 404).');
  expect(document.querySelector('.message-metadata')!.textContent).toContain('My model');
  const details = error.querySelector('details')!; details.open = true;
  await render(); expect(error.querySelector('details')).toBe(details); expect(details.open).toBe(true);
  await render('running'); expect(error.hidden).toBe(true); expect(error.textContent).toBe('');
  await render(); expect(error.querySelector('details')!.open).toBe(false);
  const gatewayError = `API error (502): ${page}`;
  emit({ type: 'error', requestType: 'retry', sessionId: 'session', messageId: 'answer', message: gatewayError });
  expect(error.querySelector('.request-error-summary')!.textContent).toBe('Request failed (HTTP 502).');
  emit({ type: 'error', requestType: 'attach', message: gatewayError });
  const alert = document.querySelector<HTMLElement>('#error')!;
  expect(alert.nextElementSibling).toBe(document.querySelector('.composer-area #parameters > .composer-with-folder-selection'));
  expect(alert.hidden).toBe(false); expect(alert.querySelector('.request-error-summary')!.textContent).toBe('Request failed (HTTP 502).');
  alert.querySelector('button')!.click();
  await render('running'); expect(alert.hidden).toBe(true);
  // Execution notifications can arrive after the successful state or without a request type on older hosts.
  for (const notification of [{ errorSource: 'execution', requestType: 'run' }, {}, { runId: 'run' }]) {
    emit({ type: 'error', sessionId: 'session', messageId: 'answer', message: gatewayError, ...notification });
    expect(alert.hidden).toBe(true);
  }
  // A user operation during execution must still be visible and independently dismissible.
  emit({ type: 'error', requestType: 'attach', message: gatewayError });
  expect(alert.hidden).toBe(false);
  alert.querySelector('button')!.click();
  await render('success'); expect(alert.hidden).toBe(true);
  emit({ type: 'error', errorSource: 'execution', sessionId: 'session', messageId: 'answer', message: gatewayError });
  expect(alert.hidden).toBe(true);
  emit({ type: 'error', errorSource: 'request', requestType: 'resource', sessionId: 'session', messageId: 'answer', message: 'Resource unavailable' });
  expect(alert.hidden).toBe(false); expect(alert.textContent).toContain('Resource unavailable');
  alert.querySelector('button')!.click();
  for (const scope of [{ sessionId: 'different' }, { projectUri: 'file:///other' }]) {
    emit({ type: 'error', requestType: 'attach', message: 'Late error', ...scope });
    expect(alert.hidden).toBe(true);
  }
  emit({ type: 'error', requestType: 'attach', message: gatewayError });
  expect(alert.hidden).toBe(false);
  expect(answer.error).toBe(failure);

  // A failed message carrying a bare Stopped error renders a friendly notice,
  // while an aborted message with Stopped hides the redundant error block.
  emit({ type: 'state', project, sessions: [{ id: 'session', title: 'Error', messages: [{ ...answer, status: 'failed', error: 'Stopped' }] }], activeId: 'session', running: false });
  await vi.advanceTimersByTimeAsync(1);
  expect(error.hidden).toBe(false);
  expect(error.querySelector('.request-error-summary')!.textContent).toBe('Request interrupted before completion');
  expect(error.querySelector('.request-error-hint')!.textContent).toContain('Retry');
  expect(error.querySelector('details pre')!.textContent).toBe('Stopped');

  emit({ type: 'state', project, sessions: [{ id: 'session', title: 'Error', messages: [{ ...answer, status: 'aborted', error: 'Stopped' }] }], activeId: 'session', running: false });
  await vi.advanceTimersByTimeAsync(1);
  expect(error.hidden).toBe(true);
});

it.each([
  ['Session settings changed while starting the agent. Retry sending the message.', '发送期间会话设置已更新', '重试'],
  ['The session closed before the request started. Retry after reconnecting.', '发送前会话已关闭', '刷新'],
  ['The agent owner disconnected.', '运行进程已中断', '重试'],
  ['The agent session disconnected before confirming the request. Retry sending the message.', '运行进程已中断', '日志'],
  ['The workflow ended without an active agent session.', '运行进程已中断', '重试'],
  ['Workflow runtime exited (SIGTERM).', '运行进程已中断', '重试'],
  ['The agent session is not ready.', '未及时响应', '重试'],
  ['Agent command confirmation could not be recovered. Retry to check the same request.', '未及时响应', '刷新'],
])('formats session and runtime error "%s" with a friendly localized summary and hint', (raw, summary, hint) => {
  initI18n({ preference: 'zh-CN' });
  const root = document.createElement('div');
  renderRequestError(root, raw);
  expect(root.querySelector('.request-error-summary')?.textContent).toContain(summary);
  expect(root.querySelector('.request-error-hint')?.textContent).toContain(hint);
  expect(root.querySelector('details')?.open).toBe(false);
});
