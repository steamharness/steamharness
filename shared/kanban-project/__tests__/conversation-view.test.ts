import { describe, expect, it, vi } from 'vitest';
import { assertConversationUi, createKanbanBridgeScript, parseKanbanBridgeCall, type KanbanBrowserApi } from '../index';

describe('embedded Conversation bridge', () => {
  it('accepts message-bound data cards and rejects scripts, duplicate IDs and unbounded content', () => {
    const card = { id: 'delivery', requestId: 'parent-turn', title: '发送给执行员', text: '你好', icon: 'bot', iconColor: '#b86a14', status: { label: '已发送', tone: 'success' } };
    expect(() => assertConversationUi({ messageCards: [card] })).not.toThrow();
    expect(() => assertConversationUi({ messageCards: [{ ...card, action: { label: '查看对话' } }] })).not.toThrow();
    for (const cards of [[card, card], Array(101).fill(card), [{ ...card, requestId: '' }], [{ ...card, text: 'x'.repeat(4001) }],
      [{ ...card, html: '<script>' }], [{ ...card, href: 'javascript:run()' }], [{ ...card, icon: '<svg>' }], [{ ...card, iconColor: 'url(secret)' }],
      [{ ...card, status: { label: '已发送', tone: 'unknown' } }], [{ ...card, status: { label: '已发送', action: 'run' } }],
      [{ ...card, action: { label: '' } }],
      [{ ...card, action: { label: '查看', href: 'javascript:run()' } }]])
      expect(() => assertConversationUi({ messageCards: cards })).toThrow();
  });
  it('accepts declarative project references and rejects reserved or unbounded UI data', () => {
    const ui = { presentation: 'composer', mentions: [{ kind: 'bot', label: 'Bot', items: [{ value: 'researcher', label: '研究员' }] }] };
    expect(() => assertConversationUi(ui)).not.toThrow();
    expect(() => assertConversationUi({ mentions: [{ ...ui.mentions[0], items: [{ value: 'retired', label: '历史 Bot', suggest: false }] }] })).not.toThrow();
    for (const bad of [{ ...ui, html: '<script>' }, { mentions: [{ ...ui.mentions[0], kind: 'file' }] },
      { mentions: [ui.mentions[0], ui.mentions[0]] }, { mentions: [{ ...ui.mentions[0], items: Array(201).fill(ui.mentions[0]!.items[0]) }] },
      { presentation: 'unknown' }, { presentation: ['conversation'] }, { mentions: [{ ...ui.mentions[0], items: [{ value: 'x', label: 'X', action: 'run' }] }] },
      { mentions: [{ ...ui.mentions[0], items: [{ value: 'x', label: 'X', suggest: 'yes' }] }] }])
      expect(() => assertConversationUi(bad)).toThrow();
  });
  it('validates bounded target data and rejects caller-selected identities', () => {
    const parse = (operation: string, input: object) => parseKanbanBridgeCall({ requestId: 'request', operation, input });
    const target = { viewId: 'view-1', entryId: 'agent', conversationId: 'private', locale: 'zh-CN' };
    expect(parse('entries.list', {}).operation).toBe('entries.list');
    expect(parse('conversations.openView', target).input).toEqual(target);
    for (const input of [{ ...target, userId: 'forged' }, { ...target, projectId: 'other' }, { ...target, entryId: '../other' },
      { ...target, viewId: '<script>' }, { ...target, locale: 'unknown' }, { ...target, draft: 'x'.repeat(100_001) },
      { ...target, submit: { entryId: 'api', entrypointId: 'send', payload: {}, sourceEntryId: 'forged' } }])
      expect(() => parse('conversations.openView', input)).toThrow();
    expect(() => parse('conversations.viewMessage', { viewId: 'view-1', message: 'bad' })).toThrow();
  });

  it('mounts a sandboxed native frame, pins its source, and cleans up its host view', async () => {
    const listeners = new Map<string, Set<(event: any) => void>>();
    const posted: any[] = [], parent = { postMessage: (message: any) => posted.push(message) };
    const pageWindow = {
      parent, setTimeout, clearTimeout, dispatchEvent: vi.fn(),
      addEventListener(type: string, listener: (event: any) => void) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type)!.add(listener); },
      removeEventListener(type: string, listener: (event: any) => void) { listeners.get(type)?.delete(listener); },
    } as unknown as Window & { steamHarnessKanban: KanbanBrowserApi };
    const send = (source: unknown, data: object) => { for (const listener of [...listeners.get('message') ?? []]) listener({ source, data }); };
    const reply = (call: any, value: unknown) => send(parent, { type: 'steamharness:kanban-bridge-response', nonce: 'nonce', requestId: call.requestId, ok: true, value });
    const script = createKanbanBridgeScript({ id: 'workspace', name: 'Workspace', params: {} }, 'nonce').replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '');
    new Function('window', 'document', script)(pageWindow, document);
    const container = document.createElement('div'); document.body.append(container);
    try {
      const transcript = document.createElement('div'), submitted = vi.fn(), submission = vi.fn(), cardAction = vi.fn();
      const card = { id: 'delivery', requestId: 'turn', title: 'Bot', text: '你好', action: { label: '查看对话' } };
      const opening = pageWindow.steamHarnessKanban.entries.bot('agent').open({ conversationId: 'private' });
      const opened = posted.at(-1);
      expect(opened).toMatchObject({ operation: 'conversations.openView', input: { entryId: 'agent', conversationId: 'private', documentId: expect.any(String) } });
      reply(opened, { messages: [{ type: 'bot-state', value: { entryId: 'agent', conversationId: 'private', revision: 1 } }] });
      const client = await opening;
      expect(container.children).toHaveLength(0);
      const mounting = client.mount(container, { ui: { presentation: 'composer', messageCards: [card] },
        slots: { transcript }, onSubmitted: submitted, onSubmission: submission, onMessageCardAction: cardAction });
      reply(posted.at(-1), [{ type: 'view-document', url: '/entries/main/kanban/view' }]);
      const dispose = await mounting;
      const frame = container.querySelector('iframe')!;
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
      const viewId = opened.input.viewId;
      send(frame.contentWindow, { type: 'steamharness:conversation-request', viewId, message: { type: 'view-ready' } });
      const action = { type: 'steamharness:conversation-request', viewId, message: { type: 'view-message-card-action', id: card.id, requestId: card.requestId } };
      const beforeAction = posted.length;
      send({}, action);
      send(frame.contentWindow, { ...action, message: { ...action.message, id: 'unknown' } });
      send(frame.contentWindow, { ...action, message: { ...action.message, requestId: 'another-turn' } });
      await Promise.resolve(); expect(cardAction).not.toHaveBeenCalled();
      send(frame.contentWindow, action);
      await vi.waitFor(() => expect(cardAction).toHaveBeenCalledWith({ id: 'delivery', requestId: 'turn' }));
      expect(posted).toHaveLength(beforeAction); // Project events never become execution requests.
      expect(container.querySelector('[data-conversation-slot=transcript]')).toBe(transcript);
      expect(container.querySelector('[data-conversation-shell]')?.getAttribute('data-presentation')).toBe('composer');
      const copyCount = posted.length;
      const copyMessage = { type: 'steamharness:conversation-request', viewId, message: { type: 'copy', requestId: 'native-copy', text: '正文\n引用' } };
      send({}, copyMessage); expect(posted).toHaveLength(copyCount);
      send(frame.contentWindow, copyMessage);
      const copied = posted.at(-1);
      expect(copied).toMatchObject({ type: 'steamharness:kanban-copy', version: 1, nonce: 'nonce', text: '正文\n引用' });
      const clipboardReply = vi.spyOn(frame.contentWindow!, 'postMessage');
      const log = client.logs('turn');
      reply(posted.at(-1), [{ type: 'preview', title: 'Logs', content: 'isolated' }]);
      await expect(log).resolves.toBe('isolated');
      expect(clipboardReply).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.objectContaining({ type: 'preview' }) }), '*');
      send(parent, { type: 'steamharness:kanban-copy-result', version: 1, nonce: 'nonce', requestId: copied.requestId, ok: true });
      await vi.waitFor(() => expect(clipboardReply).toHaveBeenCalledWith(expect.objectContaining({
        message: { type: 'conversation-copy-result', requestId: 'native-copy', ok: true },
      }), '*'));
      const submissionEnvelope = { type: 'steamharness:conversation-request', viewId, message: { type: 'send', requestId: 'submit-1', text: '@bot:researcher 内容' } };
      const beforeSend = posted.length;
      send({}, submissionEnvelope); expect(posted).toHaveLength(beforeSend);
      expect(submission).not.toHaveBeenCalled();
      send(frame.contentWindow, submissionEnvelope);
      await vi.waitFor(() => expect(submission).toHaveBeenCalledWith(expect.objectContaining({ phase: 'sending', requestId: 'submit-1', text: '@bot:researcher 内容' })));
      expect(submitted).not.toHaveBeenCalled();
      const receipts = [{ id: 'receipt', conversationId: 'another-bot', status: 'queued' }];
      reply(posted.at(-1), [{ type: 'sent', requestId: 'submit-1', receiptId: 'receipt', submissionResult: receipts }]);
      await vi.waitFor(() => expect(submission).toHaveBeenCalledWith(expect.objectContaining({ phase: 'accepted', receiptId: 'receipt', result: receipts })));
      expect(submitted).toHaveBeenCalledTimes(1);
      const updating = dispose.update({ presentation: 'conversation' });
      await Promise.resolve(); await Promise.resolve();
      const update = posted.at(-1); expect(update.input.message.type).toBe('view-ui'); reply(update, []); await updating;
      send(frame.contentWindow, action); await Promise.resolve(); expect(cardAction).toHaveBeenCalledTimes(1);
      expect(transcript.hidden).toBe(true);
      const envelope = { type: 'steamharness:conversation-request', viewId, message: { type: 'ready' } };
      const count = posted.length;
      send({}, envelope); expect(posted).toHaveLength(count);
      send(frame.contentWindow, envelope);
      const message = posted.at(-1);
      expect(message).toMatchObject({ operation: 'conversations.viewMessage', input: { viewId, message: { type: 'ready' } } });
      reply(message, []); await Promise.resolve();
      send(frame.contentWindow, { ...envelope, message: { type: 'view-ready' } });
      await Promise.resolve(); expect(submitted).toHaveBeenCalledTimes(1); // Backlog playback cannot acknowledge twice.
      const retryDelivery = vi.spyOn(frame.contentWindow!, 'postMessage');
      dispose.retry('submit-1');
      expect(retryDelivery).toHaveBeenCalledWith(expect.objectContaining({ message: { type: 'conversation-retry', requestId: 'submit-1' } }), '*');
      send(frame.contentWindow, { ...submissionEnvelope, message: { ...submissionEnvelope.message, requestId: 'submit-failed' } });
      const failedCall = posted.at(-1);
      send(parent, { type: 'steamharness:kanban-bridge-response', nonce: 'nonce', requestId: failedCall.requestId, ok: false,
        error: { code: 'KANBAN_BRIDGE_UNAVAILABLE', message: 'Request failed' } });
      await vi.waitFor(() => expect(submission).toHaveBeenCalledWith(expect.objectContaining({ phase: 'failed', requestId: 'submit-failed', error: expect.any(String) })));

      const delivered = vi.spyOn(frame.contentWindow!, 'postMessage');
      for (const code of ['KANBAN_BRIDGE_UNAVAILABLE', 'KANBAN_BRIDGE_ERROR']) {
        send(frame.contentWindow, { ...envelope, message: { type: 'navigate', requestId: code } });
        const call = posted.at(-1);
        send(parent, { type: 'steamharness:kanban-bridge-response', nonce: 'nonce', requestId: call.requestId, ok: false,
          error: { code, message: 'Request failed' } });
        await vi.waitFor(() => expect(delivered).toHaveBeenCalledWith(expect.objectContaining({
          message: expect.objectContaining({ type: 'error', requestType: 'navigate', requestId: code,
            connectionError: code === 'KANBAN_BRIDGE_UNAVAILABLE', silent: code === 'KANBAN_BRIDGE_UNAVAILABLE' }),
        }), '*'));
      }
      dispose.dispose(); expect(container.children).toHaveLength(0);
      reply(posted.at(-1), []);
      client.dispose();
      expect(posted.at(-1)).toMatchObject({ operation: 'conversations.closeView', input: { viewId } });
      reply(posted.at(-1), {});
      const stopped = posted.length; send(frame.contentWindow, envelope); expect(posted).toHaveLength(stopped);
      send(frame.contentWindow, action); await Promise.resolve(); expect(cardAction).toHaveBeenCalledTimes(1);
    } finally { container.remove(); }
  });
});
