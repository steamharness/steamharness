// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { captureFileDrop, capturePickedDirectory, capturePickedFiles, type PickedDirectory } from '../web/ui/conversation-drop';
import { chooseConversationFiles } from '../web/ui/conversation-file-picker';
import { acquireProjectHost } from '../web/ui/host';

vi.mock('../web/ui/account', () => ({ AccountPanel: class {} }));
const transport = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../web/ui/connection', () => ({ BrowserConnection: class { request = transport.request; }, ConnectionError: class extends Error {} }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren(); });

const folder = (name: string, children: (PickedDirectory | { kind: 'file'; name: string; getFile(): Promise<File> })[] = []): PickedDirectory => ({
  kind: 'directory', name, async *values() { yield* children; },
});

it('reads selected files with the same encoding as a drop and preserves relative directory paths', async () => {
  const file = new File(['内容'], 'a.txt', { type: 'text/plain' });
  const data = { types: ['Files'], getData: () => '', files: [file], items: [] } as unknown as DataTransfer;
  expect(await capturePickedFiles([file]).read()).toEqual(await captureFileDrop(data).read());
  Object.defineProperty(file, 'webkitRelativePath', { value: 'folder/nested/a.txt' });
  vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
    expect(this.webkitdirectory).toBe(true); expect(this.accept).toBe('');
    Object.defineProperty(this, 'files', { value: [file] }); this.dispatchEvent(new Event('change'));
  });
  const selected = await chooseConversationFiles('folders');
  expect(selected?.directories).toBe(true);
  expect((await selected!.read())[0].name).toBe('folder/nested/a.txt');
  expect(document.querySelector('input')).toBeNull();
});

it('selects unrestricted multiple files and cleans up a cancelled chooser', async () => {
  const files = [new File(['a'], 'a.exe'), new File(['b'], 'b.txt')];
  const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
    expect(this.multiple).toBe(true); expect(this.accept).toBe('');
    Object.defineProperty(this, 'files', { value: files }); this.dispatchEvent(new Event('change'));
  });
  expect((await chooseConversationFiles('files'))?.files).toEqual(files);
  click.mockImplementation(function (this: HTMLInputElement) { this.dispatchEvent(new Event('cancel')); });
  expect(await chooseConversationFiles('files')).toBeUndefined(); expect(document.querySelector('input')).toBeNull();
});

it('keeps empty directories and nested files through directory selection', async () => {
  const directory = folder('root', [folder('empty'), folder('nested', [{ kind: 'file', name: 'a.txt', getFile: async () => new File(['a'], 'a.txt') }])]);
  const picker = vi.fn(async () => directory); vi.stubGlobal('showDirectoryPicker', picker);
  const selected = await chooseConversationFiles('folders');
  expect(picker).toHaveBeenCalledWith({ mode: 'read' });
  expect(await selected!.read()).toEqual([
    { name: 'root', kind: 'directory' }, { name: 'root/empty', kind: 'directory' }, { name: 'root/nested', kind: 'directory' },
    { name: 'root/nested/a.txt', kind: 'file', data: 'YQ==' },
  ]);
  expect(await capturePickedDirectory(folder('empty')).read()).toEqual([{ name: 'empty', kind: 'directory' }]);
});

it('handles directory cancellation, falls back when the browser blocks the directory API, and reports read failures', async () => {
  const picker = vi.fn(async () => { throw new DOMException('cancelled', 'AbortError'); }); vi.stubGlobal('showDirectoryPicker', picker);
  const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) { this.dispatchEvent(new Event('cancel')); });
  expect(await chooseConversationFiles('folders')).toBeUndefined(); expect(click).not.toHaveBeenCalled();
  picker.mockRejectedValueOnce(new DOMException('blocked', 'SecurityError'));
  expect(await chooseConversationFiles('folders')).toBeUndefined(); expect(click).toHaveBeenCalledOnce();
  picker.mockRejectedValueOnce(new Error('unavailable'));
  await expect(chooseConversationFiles('folders')).rejects.toThrow('unavailable');
  const unreadable = folder('root', [{ kind: 'file', name: 'denied', getFile: async () => { throw new Error('denied'); } }]);
  await expect(capturePickedDirectory(unreadable).read()).rejects.toThrow('denied');
});

it('shares the drop entry limit and keeps mixed source selections from losing browser files', async () => {
  await expect(capturePickedDirectory(folder('root', Array.from({ length: 1000 }, (_, i) => folder(String(i))))).read()).rejects.toThrow('1,000');
  const native = Object.assign(new File(['a'], 'a.txt'), { path: '/a.txt' }), browser = new File(['b'], 'b.txt');
  expect(capturePickedFiles([native]).paths).toEqual(['/a.txt']);
  const mixed = capturePickedFiles([native, browser]); expect(mixed.paths).toEqual([]); expect(await mixed.read()).toHaveLength(2);
});

function hostFixture() {
  const listeners = new Map<string, (event: any) => void>(), hideListeners: (() => void)[] = [], sent: any[] = [];
  const parent = { postMessage: (message: unknown) => sent.push(message) };
  vi.spyOn(window, 'parent', 'get').mockReturnValue(parent as unknown as Window);
  vi.stubGlobal('addEventListener', (type: string, listener: (event: any) => void) => { if (type === 'pagehide') hideListeners.push(() => listener({})); listeners.set(type, listener); });
  vi.stubGlobal('acquireVsCodeApi', undefined);
  document.documentElement.dataset.theme = 'dark'; document.body.innerHTML = '<div id="project-menu"></div>';
  const emitted = vi.spyOn(window, 'dispatchEvent');
  const host = acquireProjectHost();
  const receive = (extra: object, source: unknown = parent) => listeners.get('message')!({ source, data: { type: 'workflow-host', ...extra } });
  const messages = () => emitted.mock.calls.map(([event]) => (event as MessageEvent).data);
  const request = { type: 'select-paths', kind: 'folders', requestId: 'picker-1', target: 'conversation:1', projectUri: 'file:///project', sessionId: 'one' };
  return { host, receive, sent, messages, request, close: () => hideListeners.forEach(hide => hide()) };
}

it('uploads clipboard images through the existing parameter attachment route and preserves field identity', async () => {
  const f = hostFixture(), image = new Blob(['clipboard image'], { type: 'image/png' });
  vi.stubGlobal('navigator', { clipboard: { read: async () => [{ types: ['image/png'], getType: async () => image }] } });
  const reply = { type: 'attachments', entrypointId: 'box', paramName: 'image', files: [{ id: 'new-image' }] };
  transport.request.mockReset().mockResolvedValue([reply]);
  await f.host.postMessage({ type: 'attach', clipboard: true, entrypointId: 'box', paramName: 'image', accept: ['image/*'], errorScope: 7 });
  expect(transport.request).toHaveBeenCalledExactlyOnceWith({ type: 'upload', clipboard: true, entrypointId: 'box', paramName: 'image', accept: ['image/*'], errorScope: 7,
    files: [{ name: 'clipboard-1.png', mimeType: 'image/png', data: btoa('clipboard image') }] });
  expect(f.messages().at(-1)).toEqual(reply); f.close();
});

it('rejects unsupported clipboard image formats without uploading or losing the request error scope', async () => {
  const f = hostFixture();
  vi.stubGlobal('navigator', { clipboard: { read: async () => [{ types: ['image/png'], getType: async () => new Blob(['image'], { type: 'image/png' }) }] } });
  transport.request.mockReset();
  await f.host.postMessage({ type: 'attach', clipboard: true, entrypointId: 'box', paramName: 'image', accept: ['image/jpeg'], errorScope: 7 });
  expect(transport.request).not.toHaveBeenCalled();
  expect(f.messages().at(-1)).toMatchObject({ type: 'error', requestType: 'attach', entrypointId: 'box', errorScope: 7, message: expect.stringContaining('accepted file types') }); f.close();
});

it('uses the existing Studio native paste capability without falling back to browser permissions', async () => {
  const f = hostFixture(), read = vi.fn(async () => { throw new DOMException('blocked', 'NotAllowedError'); });
  vi.stubGlobal('navigator', { clipboard: { read } });
  transport.request.mockReset().mockResolvedValue([]);
  f.receive({ nativePasteVersion: 1 });
  const pending = f.host.postMessage({ type: 'attach', clipboard: true, entrypointId: 'box', paramName: 'image', accept: ['image/*'] });
  expect(f.sent.at(-1)).toMatchObject({ type: 'workflow-edit', command: 'paste', clipboardImageRequestId: expect.any(String) });
  f.receive({ editCommand: 'paste', clipboardData: { text: 'Do not paste this into another field', image: new Uint8Array([1, 2, 3]) } });
  await pending;
  expect(read).not.toHaveBeenCalled();
  expect(transport.request).toHaveBeenCalledWith(expect.objectContaining({ type: 'upload', entrypointId: 'box', paramName: 'image', files: [{ name: 'clipboard.png', mimeType: 'image/png', data: 'AQID' }] }));
  f.close();
});

it('routes browser selection through the local chooser without posting files to a parent', async () => {
  const f = hostFixture(); await f.host.postMessage({ type: 'drop-target', target: f.request.target });
  const files = [new File(['a'], 'a.txt')];
  vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
    Object.defineProperty(this, 'files', { value: files }); this.dispatchEvent(new Event('change'));
  });
  await f.host.postMessage({ ...f.request, kind: 'files' });
  const result = f.messages().at(-1);
  expect(result).toMatchObject({ type: 'files-selected', requestId: f.request.requestId, target: f.request.target, projectUri: f.request.projectUri, sessionId: 'one' });
  expect(await result.selection.read()).toEqual([{ name: 'a.txt', kind: 'file', data: 'YQ==' }]);
  expect(f.sent.some(message => message.type === 'workflow-path-picker')).toBe(false);
});

it('opens the directory input synchronously in an embedded browser instead of trying the directory API', async () => {
  const f = hostFixture(); await f.host.postMessage({ type: 'drop-target', target: f.request.target });
  const picker = vi.fn(async () => folder('unused'));
  vi.stubGlobal('showDirectoryPicker', picker);
  const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
    expect(this.webkitdirectory).toBe(true);
    this.dispatchEvent(new Event('cancel'));
  });
  const chosen = f.host.postMessage(f.request);
  expect(click).toHaveBeenCalledOnce(); expect(picker).not.toHaveBeenCalled();
  await chosen; f.close();
});

it('authenticates native picker replies, correlates requests, and drops obsolete targets and page results', async () => {
  const f = hostFixture(); await f.host.postMessage({ type: 'drop-target', target: f.request.target });
  f.receive({ pathPickerVersion: 1 }); await f.host.postMessage(f.request);
  expect(f.sent.at(-1)).toEqual({ type: 'workflow-path-picker', version: 1, kind: 'folders', requestId: 'picker-1', target: f.request.target });
  const selected = { version: 1, requestId: 'picker-1', target: f.request.target, paths: ['file:///Desktop/folder'] };
  f.receive({ pathSelection: selected }, {}); f.receive({ pathSelection: { ...selected, version: 2 } });
  f.receive({ pathSelection: { ...selected, target: 'other' } }); f.receive({ pathSelection: { ...selected, requestId: 'other' } });
  expect(f.messages()).toHaveLength(0);
  f.receive({ pathSelection: selected }); expect(f.messages()).toHaveLength(1);
  expect(f.messages()[0].selection).toMatchObject({ paths: selected.paths, pathsOnHost: true });
  f.receive({ pathSelection: selected }); expect(f.messages()).toHaveLength(1);
  await f.host.postMessage({ ...f.request, requestId: 'draft-sync' });
  await f.host.postMessage({ type: 'drop-target' });
  await f.host.postMessage({ type: 'drop-target', target: f.request.target });
  f.receive({ pathSelection: { ...selected, requestId: 'draft-sync' } }); expect(f.messages()).toHaveLength(2);
  await f.host.postMessage({ ...f.request, requestId: 'late' });
  await f.host.postMessage({ type: 'drop-target', target: 'conversation:2' });
  f.receive({ pathSelection: { ...selected, requestId: 'late' } }); expect(f.messages()).toHaveLength(2);
  await f.host.postMessage({ ...f.request, requestId: 'closed', target: 'conversation:2' });
  f.close();
  f.receive({ pathSelection: { ...selected, requestId: 'closed', target: 'conversation:2' } }); expect(f.messages()).toHaveLength(2);
});

it('does not interpret an outer drop as a path unless the desktop and execution host share a filesystem', async () => {
  const f = hostFixture(); await f.host.postMessage({ type: 'drop-target', target: f.request.target });
  const drop = { target: f.request.target, paths: ['file:///Desktop/folder'] };
  f.receive({ localFilePathsVersion: 0, drop }); expect(f.messages()).toHaveLength(0);
  f.receive({ localFilePathsVersion: 1, drop }); expect(f.messages()).toMatchObject([{ type: 'paths-dropped', ...drop }]);
  f.close();
});

it('accepts preview bytes only from the same-host desktop and current draft target', async () => {
  const f = hostFixture(); await f.host.postMessage({ type: 'drop-target', target: f.request.target });
  const preview = { version: 1, target: f.request.target, path: '/work/notes.md', bytes: new ArrayBuffer(6) };
  f.receive({ draftFilePreview: preview });
  f.receive({ localFilePathsVersion: 1 });
  f.receive({ draftFilePreview: preview }, {});
  f.receive({ draftFilePreview: { ...preview, target: 'other' } });
  f.receive({ draftFilePreview: { ...preview, bytes: new ArrayBuffer(10 * 1024 * 1024 + 1) } });
  expect(f.messages()).toHaveLength(0);
  f.receive({ draftFilePreview: preview });
  expect(f.messages()).toMatchObject([{ type: 'draft-file-preview', target: f.request.target, path: preview.path, file: expect.any(Blob) }]);
  f.close();
});

it('emits native cancellation and errors with the original project and conversation identity', async () => {
  const f = hostFixture(); await f.host.postMessage({ type: 'drop-target', target: f.request.target }); f.receive({ pathPickerVersion: 1 });
  await f.host.postMessage(f.request);
  f.receive({ pathSelection: { version: 1, ...f.request, paths: [] } });
  expect(f.messages().at(-1)).toMatchObject({ type: 'files-selected', requestId: f.request.requestId, selection: undefined });
  await f.host.postMessage(f.request);
  f.receive({ pathSelection: { version: 1, ...f.request, paths: [], error: 'Native denied' } });
  expect(f.messages().at(-1)).toMatchObject({ type: 'error', requestType: 'select-paths', projectUri: f.request.projectUri, sessionId: 'one', message: 'Native denied' });
});

it('opens referenced paths through the authenticated Studio bridge and reports scoped failures', async () => {
  const f = hostFixture(), request = { type: 'open-path', path: './src/a b.ts', line: 12, column: 3, projectUri: 'file:///project', sessionId: 'one' };
  f.receive({ pathOpenVersion: 1 }, {}); await f.host.postMessage(request);
  expect(f.sent).toHaveLength(0); expect(f.messages().at(-1)).toMatchObject({ type: 'error', requestType: 'open-path' });
  f.receive({ pathOpenVersion: 1 }); await f.host.postMessage(request);
  const sent = f.sent.at(-1);
  expect(sent).toMatchObject({ type: 'workflow-path-open', version: 1, path: request.path, line: 12, column: 3 });
  const reply = { version: 1, requestId: sent.requestId, error: 'File moved' }, before = f.messages().length;
  f.receive({ pathOpened: reply }, {}); f.receive({ pathOpened: { ...reply, version: 2 } }); f.receive({ pathOpened: { ...reply, requestId: 'foreign' } });
  expect(f.messages()).toHaveLength(before);
  f.receive({ pathOpened: reply }); expect(f.messages().at(-1)).toMatchObject({ type: 'error', requestType: 'open-path', projectUri: request.projectUri, sessionId: request.sessionId, message: reply.error });
  f.receive({ pathOpened: reply }); expect(f.messages()).toHaveLength(before + 1);
  await f.host.postMessage(request); const success = f.sent.at(-1);
  f.receive({ pathOpened: { version: 1, requestId: success.requestId } });
  f.receive({ pathOpened: { version: 1, requestId: success.requestId, error: 'late' } }); expect(f.messages()).toHaveLength(before + 1);
  await f.host.postMessage(request); f.close();
  f.receive({ pathOpened: { version: 1, requestId: f.sent.at(-1).requestId, error: 'closed' } }); expect(f.messages()).toHaveLength(before + 1);
  f.receive({ pathOpenVersion: 0 }); await f.host.postMessage(request);
  expect(f.messages().at(-1).message).toContain('Open this conversation in Studio');
});

it('checks reply paths through the advertised Studio bridge and ignores an unrelated sender', async () => {
  vi.useFakeTimers();
  const f = hostFixture();
  try {
    f.receive({ pathOpenVersion: 1 });
    expect(await f.host.checkOutputPaths!(['a.md'])).toEqual(new Set());
    expect(f.sent).toHaveLength(0);
    f.receive({ pathCheckVersion: 1 });
    const checking = f.host.checkOutputPaths!(['a.md', 'missing.md']);
    await vi.advanceTimersByTimeAsync(100);
    const request = f.sent.at(-1);
    expect(request).toMatchObject({ type: 'workflow-path-check', version: 1, paths: ['a.md', 'missing.md'] });
    const reply = { version: 1, requestId: request.requestId };
    f.receive({ pathsChecked: { ...reply, available: ['missing.md'] } }, {});
    f.receive({ pathsChecked: { ...reply, available: ['a.md'] } });
    expect(await checking).toEqual(new Set(['a.md']));
    expect(f.messages()).toHaveLength(0);
  } finally { f.close(); vi.useRealTimers(); }
});

it('only uses the attachment open mode with a parent that supports it', async () => {
  const f = hostFixture(), request = { type: 'open-path', path: '/tmp/sample.xlsx', attachment: true };
  expect(f.host.canOpenAttachments).toBe(false);
  f.receive({ pathOpenVersion: 1, attachmentOpenVersion: 1 }, {});
  expect(f.host.canOpenAttachments).toBe(false);
  f.receive({ pathOpenVersion: 1 }); await f.host.postMessage(request);
  expect(f.host.canOpenAttachments).toBe(false); expect(f.sent.at(-1)).not.toHaveProperty('attachment');
  f.receive({ attachmentOpenVersion: 1 }); await f.host.postMessage(request);
  expect(f.host.canOpenAttachments).toBe(true);
  expect(f.sent.at(-1)).toMatchObject({ type: 'workflow-path-open', attachment: true, path: request.path });
  f.receive({ attachmentOpenVersion: 0 }); expect(f.host.canOpenAttachments).toBe(false); f.close();
});

it('uses Studio Web preview without native file manager capability and falls back to the clicked attachment details', async () => {
  const f = hostFixture(), request = { type: 'open-path', path: '/project/archive.zip', attachment: true, projectUri: 'file:///project', sessionId: 'one',
    attachmentDetails: { name: 'archive.zip', details: 'ZIP', path: '/project/archive.zip' } };
  f.receive({ pathOpenVersion: 1, attachmentOpenVersion: 0, attachmentPreviewVersion: 1 });
  expect(f.host.canOpenAttachments).toBe(true);
  await f.host.postMessage(request);
  const sent = f.sent.at(-1);
  expect(sent).toMatchObject({ type: 'workflow-path-open', attachment: true, path: request.path });
  expect(sent).not.toHaveProperty('attachmentDetails');
  const reply = { pathOpened: { version: 1, requestId: sent.requestId, previewUnavailable: true } };
  f.receive(reply, {}); expect(f.messages()).toHaveLength(0);
  f.receive(reply); f.receive(reply);
  expect(f.messages()).toEqual([{ type: 'attachment-details', projectUri: request.projectUri, sessionId: request.sessionId, attachment: request.attachmentDetails }]);
  f.close();
});

it('correlates original-path lookups with the desktop parent and the active conversation', async () => {
  const f = hostFixture(), files = [new File(['local bytes'], 'sample.zip')];
  await f.host.postMessage({ type: 'drop-target', target: f.request.target });
  f.receive({ localFilePathsVersion: 1 }, {});
  expect(f.host.resolveLocalFiles).toBeUndefined();
  f.receive({ localFilePathsVersion: 1 });
  const pending = f.host.resolveLocalFiles!(files);
  const request = f.sent.at(-1);
  expect(request).toMatchObject({ type: 'workflow-resolve-local-files', version: 1, target: f.request.target, files });
  const result = { version: 1, target: request.target, requestId: request.requestId, paths: ['file:///Desktop/sample.zip'] };
  f.receive({ localFilePaths: { ...result, paths: ['file:///wrong'] } }, {});
  f.receive({ localFilePaths: { ...result, target: 'foreign' } });
  f.receive({ localFilePaths: result });
  await expect(pending).resolves.toEqual(result.paths);

  const stale = f.host.resolveLocalFiles!(files), staleRequest = f.sent.at(-1);
  await f.host.postMessage({ type: 'drop-target', target: 'another conversation' });
  f.receive({ localFilePaths: { ...result, requestId: staleRequest.requestId, target: staleRequest.target } });
  await expect(stale).resolves.toBeUndefined();
  const closed = f.host.resolveLocalFiles!(files); f.close();
  await expect(closed).resolves.toBeUndefined();
});

it('authenticates and correlates Studio theme responses and refreshes after host invalidation', async () => {
  const f = hostFixture(), request = { type: 'file-icons', requestId: 'icons-1', files: [{ path: '/src/index.ts', kind: 'file' }] };
  f.receive({ fileIconsVersion: 1 }, {}); await f.host.postMessage(request); expect(f.sent).toHaveLength(0);
  f.receive({ fileIconsVersion: 1 }); expect(f.messages().at(-1)).toEqual({ type: 'file-icons-changed', enabled: true });
  await f.host.postMessage(request); expect(f.sent.at(-1)).toEqual({ ...request, type: 'workflow-file-icons', version: 1 });
  const result = { version: 1, requestId: request.requestId, icons: [{ ...request.files[0], glyph: '\u02a6' }], fonts: [] }, before = f.messages().length;
  f.receive({ fileIcons: result }, {}); f.receive({ fileIcons: { ...result, version: 2 } }); f.receive({ fileIcons: { ...result, requestId: 'foreign' } });
  expect(f.messages()).toHaveLength(before);
  f.receive({ fileIcons: result }); expect(f.messages().at(-1)).toEqual({ type: 'file-icons', requestId: request.requestId, icons: result.icons, fonts: [] });
  f.receive({ fileIcons: result }); expect(f.messages()).toHaveLength(before + 1);
  await f.host.postMessage(request); f.receive({ fileIconsChanged: { version: 1 } });
  expect(f.messages().at(-1)).toEqual({ type: 'file-icons-changed', enabled: true });
  const invalidated = f.messages().length; f.receive({ fileIcons: result }); expect(f.messages()).toHaveLength(invalidated);
  await f.host.postMessage(request); f.close(); f.receive({ fileIcons: result }); expect(f.messages()).toHaveLength(invalidated);
  f.receive({ fileIconsVersion: 0 }); expect(f.messages().at(-1)).toEqual({ type: 'file-icons-changed', enabled: false });
});
