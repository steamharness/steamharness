import { bindStudioProjectAppearance } from './studio-project-appearance';
import { t } from '../localization';
import { AccountPanel } from './account';
import { setStudioViewer } from './avatar';
import { restoreSignInReturn } from './account-return';
import { readRemoteViewerProfile, withRemoteViewerProfile } from './remote-viewer-profile';
import { BrowserConnection, ConnectionError } from './connection';
import { HostConnectionRecovery } from './connection-recovery';
import { requestAction } from './action-dialog';
import { TraceBridge } from './trace-bridge';
import { ClipboardBridge } from './clipboard-bridge';
import { ClipboardImages } from './clipboard-images';
import { editText, pasteHostClipboard, selectedText, textEditShortcut, type TextEditCommand } from './edit-commands';
import { ProjectWindowChrome } from './window-chrome';
import { chooseConversationFiles } from './conversation-file-picker';
import { captureHostPaths, type FileImport } from './conversation-drop';
import { webLinkTarget, type CheckOutputPaths } from './output-file-links';
import { createOutputPathChecks } from './output-path-checks';
import { MarkdownContextMenu, type MarkdownMenuRequest } from './markdown-context-menu';
import { acquireHostKeyboard } from './host-keyboard';
import { prepareImageFiles } from './image-cropper';

type Message = Record<string, any>;
export interface Host {
  readonly trace?: Pick<TraceBridge, 'active' | 'openEntry'>;
  requestBotSettings?(sessionId: string, collection: import('steamharness/runtime-storage').BotSettingCollection, input: object): Promise<import('steamharness/runtime-storage').BotSettingsResult>;
  postMessage(message: Message): void | Promise<void | boolean>;
  getState(): unknown;
  setState(state: unknown): void;
  fileUrl?(id: string): string;
  keyboard?: ReturnType<typeof acquireHostKeyboard>;
  editing?: { readonly enabled: boolean };
  readonly canOpenAttachments?: boolean;
  checkOutputPaths?: CheckOutputPaths;
  readonly canRevealAttachments?: boolean;
  readonly resolveLocalFiles?: (files: File[]) => Promise<string[] | undefined>;
  copyText?(text: string): Promise<boolean>;
  downloadPlan?(text: string): void;
  reloadProject?(draft?: Message): Promise<void>;
  replacePage?(): void;
}
interface EditTarget { element: HTMLElement; selection?: { start: number; end: number; direction: 'forward' | 'backward' | 'none'; value: string } }

export function acquireProjectHost(options: { live?: boolean; connectionBanner?: boolean; conversationPage?: boolean } = {}): Host {
  let contextInput: EditTarget | undefined, lastInput: EditTarget | undefined;
  let contextText: string | undefined;
  addEventListener('keydown', event => {
    const command = textEditShortcut(event);
    if (command && editText(command, event.target instanceof Element ? event.target : document.activeElement)) {
      contextInput = undefined; contextText = undefined;
      event.preventDefault(); event.stopPropagation();
    }
  }, { capture: true });
  const embedded = (globalThis as unknown as { acquireVsCodeApi?: () => Host }).acquireVsCodeApi;
  if (embedded) {
    const api = embedded();
    const menu = new MarkdownContextMenu(text => { void api.postMessage({ type: 'copy', text }); });
    addEventListener('contextmenu', event => menu.open(event), true);
    addEventListener('pagehide', () => menu.close());
    return {
      ...api,
      copyText: async (text: string): Promise<boolean> => {
        try {
          return (await api.postMessage({ type: 'copy', text })) !== false;
        } catch {
          return false;
        }
      },
    };
  }
  bindStudioProjectAppearance();
  const returnTicket = restoreSignInReturn();
  const keyboard = acquireHostKeyboard();
  let windowChrome: ProjectWindowChrome | undefined;
  addEventListener('pagehide', () => windowChrome?.dispose());
  if (document.documentElement.dataset.theme === 'auto') {
    const dark = matchMedia('(prefers-color-scheme: dark)');
    const applyTheme = () => { document.documentElement.dataset.theme = dark.matches ? 'dark' : 'light'; };
    applyTheme(); dark.addEventListener('change', applyTheme);
  }
  const conversationView = new URLSearchParams(location.search).get('projectView');
  const storageKey = `steamharness-web:${document.querySelector<HTMLMetaElement>('meta[name=steamharness-project]')?.content ?? location.pathname}${conversationView ? `:${conversationView}` : ''}:${location.pathname}`;
  let navigationSignature: string | undefined;
  const remoteProfile = document.body.dataset.remoteViewer === 'true' ? readRemoteViewerProfile() : undefined;
  const dispatch = (message: Message) => {
    trace.receive(message);
    window.dispatchEvent(new MessageEvent('message', { data: message }));
  };
  const emit = (message: Message) => {
    if (!remoteProfile) { dispatch(message); return; }
    // Preserve event ordering while resolving the viewer's presentation details.
    void remoteProfile.then(profile => {
      if (message.type !== 'state' || !message.account) { dispatch(message); return; }
      const account = profile ? withRemoteViewerProfile(message.account, profile) : message.account;
      accountPanel?.update(account);
      dispatch({ ...message, account });
    });
  };
  const trace = new TraceBridge(message => { if (window.parent !== window) { window.parent.postMessage(message, '*'); } });
  let projectSetupHost = false, userSettingsHost = false;
  let serverProjectHost = false;
  let currentProjectId: string | undefined;
  const serverProjectRequests = new Map<string, { resolve(): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  addEventListener('pagehide', () => {
    for (const pending of serverProjectRequests.values()) { clearTimeout(pending.timer); pending.reject(new Error(t('Connection interrupted.'))); }
    serverProjectRequests.clear();
  });
  let resourceHost = false, editHost = false, nativePasteHost = false, pathPickerHost = false, pathOpenHost = false, browserOpenHost = false, fileIconsHost = false, downloadHost = false;
  let attachmentOpenHost = false, attachmentPreviewHost = false, localFilePathsHost = false;
  const canOpenAttachments = () => pathOpenHost && (attachmentOpenHost || attachmentPreviewHost);
  let dropTarget: string | undefined;
  const pathPickers = new Map<string, Message>();
  const pathOpens = new Map<string, Message>();
  const outputPaths = createOutputPathChecks(message => window.parent.postMessage(message, '*'));
  if (window.parent === window) outputPaths.enable(0);
  addEventListener('pagehide', () => outputPaths.dispose());
  const browserOpens = new Map<string, Message>();
  const fileIconRequests = new Set<string>();
  const localFileRequests = new Map<string, { target: string; count: number; finish(paths?: string[]): void }>();
  const resolveLocalFiles = async (files: File[]): Promise<string[] | undefined> => {
    const target = dropTarget;
    if (!localFilePathsHost || !target || !files.length || files.length > 32) return;
    const requestId = crypto.randomUUID();
    return new Promise(resolve => {
      const finish = (paths?: string[]) => { clearTimeout(timer); localFileRequests.delete(requestId); resolve(paths); };
      const timer = setTimeout(() => finish(), 2500);
      localFileRequests.set(requestId, { target, count: files.length, finish });
      try { window.parent.postMessage({ type: 'workflow-resolve-local-files', version: 1, target, requestId, files }, '*'); }
      catch { finish(); }
    });
  };
  const selectedFiles = (message: Message, selection?: FileImport, error?: string) => {
    if (pathPickers.get(message.requestId) !== message) return;
    pathPickers.delete(message.requestId);
    emit({ type: error ? 'error' : 'files-selected', requestType: 'select-paths', requestId: message.requestId,
      projectUri: message.projectUri, sessionId: message.sessionId, target: message.target, selection, message: error });
  };
  addEventListener('pagehide', () => {
    pathPickers.clear(); pathOpens.clear(); browserOpens.clear(); fileIconRequests.clear();
    for (const pending of localFileRequests.values()) pending.finish();
  });
  const advertiseDropTarget = () => { if (window.parent !== window) window.parent.postMessage({ type: 'workflow-drop-target', version: 1, target: dropTarget, ...(localFilePathsHost && { draftPreviews: true }) }, '*'); };
  const captureInput = (input: HTMLElement): EditTarget => {
    const field = input as HTMLInputElement | HTMLTextAreaElement;
    return { element: input, selection: typeof field.selectionStart === 'number' && typeof field.selectionEnd === 'number'
      ? { start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection ?? 'none', value: field.value } : undefined };
  };
  const rememberInput = (event?: Event) => {
    const input = event?.target instanceof HTMLElement && event.target.matches('textarea, input, [contenteditable=true]') ? event.target : document.activeElement;
    if (input instanceof HTMLElement && input.matches('textarea, input, [contenteditable=true]')) { lastInput = captureInput(input); }
  };
  const clipboard = new ClipboardBridge(message => window.parent.postMessage(message, '*'),
    text => navigator.clipboard.writeText(text), window.parent !== window && document.body.dataset.accountHost === 'true');
  const clipboardImages = new ClipboardImages(message => window.parent.postMessage(message, '*'));
  addEventListener('pagehide', () => clipboardImages.dispose());
  const copyText = async (text: string): Promise<boolean> => {
    try { await clipboard.writeText(text); return true; }
    catch (error) { emit({ type: 'error', message: (error as Error).message }); return false; }
  };
  const markdownMenu = new MarkdownContextMenu(copyText);
  let markdownMenuHost = false;
  const showMarkdownMenu = (request: MarkdownMenuRequest) => {
    window.parent.postMessage({ type: 'workflow-contextmenu', version: 1, markdown: request }, '*');
  };
  addEventListener('pagehide', () => markdownMenu.close());
  const copySelection = () => {
    let text = contextText ?? selectedText();
    const context = contextInput ?? (!text && document.activeElement === document.body ? lastInput : undefined);
    contextText = undefined; contextInput = undefined;
    if (context?.selection) {
      const input = context.element as HTMLInputElement | HTMLTextAreaElement;
      if (!input.isConnected || input.value !== context.selection.value || input.matches('input[type=password]')) { return; }
      text = input.value.slice(context.selection.start, context.selection.end);
    }
    if (text) { void copyText(text); }
  };
  const cutSelection = async () => {
    const input = document.activeElement;
    if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) || input.disabled || input.readOnly) { return; }
    const text = selectedText(input);
    if (!text) { return; }
    const value = input.value, start = input.selectionStart, end = input.selectionEnd;
    if (await copyText(text) && input.isConnected && document.activeElement === input && input.value === value
      && input.selectionStart === start && input.selectionEnd === end) { document.execCommand('delete'); }
  };
  addEventListener('pagehide', () => clipboard.dispose());
  addEventListener('keydown', event => {
    const mac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent || '');
    if (!editHost || event.defaultPrevented || event.isComposing || event.ctrlKey === event.metaKey || (mac && !event.metaKey) || event.altKey || event.shiftKey) { return; }
    if (event.key.toLowerCase() === 'c') {
      const text = selectedText(event.target instanceof Element ? event.target : document.activeElement);
      if (text) { event.preventDefault(); event.stopPropagation(); contextText = undefined; contextInput = undefined; void copyText(text); }
      return;
    }
    if (event.key.toLowerCase() === 'x' && document.activeElement?.matches('textarea:not([readonly]), input:not([readonly])') && selectedText()) {
      event.preventDefault(); event.stopPropagation(); contextText = undefined; contextInput = undefined; void cutSelection(); return;
    }
    if (!nativePasteHost || event.key.toLowerCase() !== 'v'
      || !(event.target instanceof Element) || !event.target.closest('textarea, input, [contenteditable=true]')) { return; }
    event.preventDefault(); event.stopPropagation();
    contextInput = undefined; contextText = undefined;
    rememberInput(event);
    window.parent.postMessage({ type: 'workflow-edit', version: 1, command: 'paste' }, '*');
  }, { capture: true });
  addEventListener('contextmenu', event => {
    if (event.defaultPrevented || !(event.target instanceof Element)) { return; }
    if (markdownMenu.open(event, editHost && markdownMenuHost ? showMarkdownMenu : undefined)) {
      contextInput = lastInput = undefined; contextText = undefined;
      return;
    }
    if (!editHost) return;
    const input = event.target.closest<HTMLElement>('textarea, input, [contenteditable=true]');
    event.preventDefault();
    if (input) { input.focus({ preventScroll: true }); contextInput = lastInput = captureInput(input); }
    else { contextInput = lastInput = undefined; }
    contextText = selectedText(input ?? event.target);
    const field = input as HTMLInputElement | HTMLTextAreaElement | null;
    const editable = !!input && !field?.readOnly && !field?.disabled;
    const selection = !!contextText;
    if (!editable && !selection) { return; }
    window.parent.postMessage({ type: 'workflow-contextmenu', version: 1, x: event.clientX, y: event.clientY, editable, selection }, '*');
  });
  addEventListener('copy', event => {
    if (!editHost || event.defaultPrevented || !selectedText()) { return; }
    event.preventDefault(); copySelection();
  });
  addEventListener('cut', event => {
    if (!editHost || event.defaultPrevented || !document.activeElement?.matches('textarea:not([readonly]), input:not([readonly])') || !selectedText()) { return; }
    event.preventDefault(); contextText = undefined; contextInput = undefined; void cutSelection();
  });
  addEventListener('focusin', event => {
    if (event.target instanceof Element && event.target !== contextInput?.element && event.target.matches('textarea, input, [contenteditable=true]')) { contextInput = undefined; contextText = undefined; }
    rememberInput(event);
  });
  addEventListener('input', rememberInput);
  addEventListener('selectionchange', rememberInput, true);
  addEventListener('pointerdown', event => {
    if (markdownMenuHost) markdownMenu.close();
    if (event.button !== 2) { contextInput = undefined; contextText = undefined; }
    if (event.target instanceof Element && !event.target.closest('textarea, input, [contenteditable=true]')) { lastInput = undefined; }
  });
  const studioViewId = window.parent !== window && conversationView && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(conversationView)
    ? conversationView : undefined;
  const recovery = new HostConnectionRecovery(message => window.parent.postMessage(message, '*'));
  addEventListener('pagehide', () => recovery.close());
  let applicationId: string | undefined;
  const connection = new BrowserConnection(message => {
    if (message.type === 'state' && typeof message.project?.id === 'string') {
      currentProjectId = message.project.id;
      if (applicationId && applicationId !== message.project.id) { location.reload(); return; }
      applicationId = message.project.id;
    }
    if (!remoteProfile && message.type === 'state' && message.account) { accountPanel?.update(message.account); }
    emit(message);
  }, options.live, options.connectionBanner, () => recovery.recover(), returnTicket, options.conversationPage, studioViewId);
  const request = async (message: Message) => {
    for (const entry of await connection.request(message)) { handleReply(entry); }
  };
  addEventListener('message', event => {
    if (window.parent === window || event.source !== window.parent || event.data?.type !== 'workflow-host') { return; }
    if (event.data.markdownMenuVersion !== undefined) markdownMenuHost = event.data.markdownMenuVersion === 1;
    if (event.data.markdownAction && markdownMenuHost && editHost) {
      markdownMenu.run(event.data.markdownAction.requestId, event.data.markdownAction.action);
    }
    if (event.data.studioViewer !== undefined) setStudioViewer(event.data.studioViewer);
    if (event.data.keyboardVersion !== undefined) keyboard.enable(event.data.keyboardVersion);
    if (event.data.windowChrome && (event.data.windowChrome.active === true || windowChrome)) {
      (windowChrome ??= new ProjectWindowChrome(message => window.parent.postMessage(message, '*'))).update(event.data.windowChrome);
    }
    if (event.data.theme === 'dark' || event.data.theme === 'light') { document.documentElement.dataset.theme = event.data.theme; }
    if (event.data.traceVersion !== undefined) { trace.enable(event.data.traceVersion); }
    if (event.data.clipboardVersion !== undefined) {
      clipboard.enable(event.data.clipboardVersion);
      editHost = event.data.clipboardVersion === 1;
      if (editHost) { window.parent.postMessage({ type: 'workflow-edit', version: 1 }, '*'); }
      window.dispatchEvent(new CustomEvent('workflow-edit-host-change'));
    }
    if (event.data.userSettingsVersion !== undefined) userSettingsHost = event.data.userSettingsVersion === 1;
    if (event.data.openConfigurations === true) emit({type:'project-configurations-open'});
    if (event.data.dropVersion === 1) advertiseDropTarget();
    if (event.data.pathPickerVersion !== undefined) pathPickerHost = event.data.pathPickerVersion === 1;
    if (event.data.pathOpenVersion !== undefined) pathOpenHost = event.data.pathOpenVersion === 1;
    if (event.data.pathOpenVersion !== undefined || event.data.pathCheckVersion !== undefined) {
      outputPaths.enable(pathOpenHost && event.data.pathCheckVersion === 1 ? 1 : 0);
    }
    outputPaths.receive(event.data.pathsChecked);
    if (event.data.attachmentOpenVersion !== undefined) attachmentOpenHost = event.data.attachmentOpenVersion === 1;
    if (event.data.attachmentPreviewVersion !== undefined) attachmentPreviewHost = event.data.attachmentPreviewVersion === 1;
    if (event.data.localFilePathsVersion !== undefined) {
      localFilePathsHost = event.data.localFilePathsVersion === 1;
      if (!localFilePathsHost) for (const pending of localFileRequests.values()) pending.finish();
      if (localFilePathsHost && dropTarget) advertiseDropTarget();
    }
    const preview = event.data.draftFilePreview;
    if (localFilePathsHost && dropTarget && preview?.version === 1 && preview.target === dropTarget && typeof preview.path === 'string'
      && preview.bytes instanceof ArrayBuffer && preview.bytes.byteLength <= 10 * 1024 * 1024) {
      emit({ type: 'draft-file-preview', target: dropTarget, path: preview.path, file: new Blob([preview.bytes]) });
    }
    const localFiles = event.data.localFilePaths;
    if (localFiles?.version === 1) {
      const pending = localFileRequests.get(localFiles.requestId);
      if (pending && localFiles.target === pending.target) {
        const paths = localFiles.paths;
        pending.finish(dropTarget === pending.target && Array.isArray(paths) && paths.length === pending.count
          && paths.every((path: unknown) => typeof path === 'string' && path.startsWith('file:') && path.length <= 4096 && !/[\0\r\n]/.test(path)) ? paths : undefined);
      }
    }
    if (event.data.browserOpenVersion !== undefined) browserOpenHost = event.data.browserOpenVersion === 1;
    if (event.data.downloadVersion !== undefined) downloadHost = event.data.downloadVersion === 1;
    if (event.data.fileIconsVersion !== undefined || event.data.fileIconsChanged?.version === 1) {
      if (event.data.fileIconsVersion !== undefined) fileIconsHost = event.data.fileIconsVersion === 1;
      fileIconRequests.clear(); emit({ type: 'file-icons-changed', enabled: fileIconsHost });
    }
    const fileIcons = event.data.fileIcons;
    if (fileIcons?.version === 1 && fileIconRequests.delete(fileIcons.requestId)) {
      emit({ type: 'file-icons', requestId: fileIcons.requestId, icons: fileIcons.icons, fonts: fileIcons.fonts });
    }
    const pathOpened = event.data.pathOpened;
    if (pathOpened?.version === 1) {
      const pending = pathOpens.get(pathOpened.requestId);
      if (pending) {
        pathOpens.delete(pathOpened.requestId);
        if (typeof pathOpened.error === 'string') emit({ type: 'error', requestType: 'open-path', projectUri: pending.projectUri, sessionId: pending.sessionId, message: pathOpened.error });
        else if (pathOpened.previewUnavailable === true && pending.attachment === true && pending.attachmentDetails) {
          emit({ type: 'attachment-details', projectUri: pending.projectUri, sessionId: pending.sessionId, attachment: pending.attachmentDetails });
        }
      }
    }
    const browserOpened = event.data.browserOpened;
    if (browserOpened?.version === 1) {
      const pending = browserOpens.get(browserOpened.requestId);
      if (pending) {
        browserOpens.delete(browserOpened.requestId);
        if (typeof browserOpened.error === 'string') emit({ type: 'error', requestType: 'open-url', projectUri: pending.projectUri, sessionId: pending.sessionId, message: browserOpened.error });
      }
    }
    const pathSelection = event.data.pathSelection;
    if (pathPickerHost && pathSelection?.version === 1) {
      const pending = pathPickers.get(pathSelection.requestId);
      if (pending && pending.target === pathSelection.target && Array.isArray(pathSelection.paths) && pathSelection.paths.every((path: unknown) => typeof path === 'string')) {
        selectedFiles(pending, pathSelection.paths.length ? captureHostPaths(pathSelection.paths) : undefined, pathSelection.error);
      }
    }
    if (localFilePathsHost && event.data.drop?.target === dropTarget && dropTarget && Array.isArray(event.data.drop.paths)) {
      emit({ type: 'paths-dropped', target: dropTarget, paths: event.data.drop.paths });
    }
    if (event.data.projectSetupVersion !== undefined) { projectSetupHost = event.data.projectSetupVersion === 1; emit({ type: 'project-setup-available', upload: projectSetupHost }); }
    if (event.data.serverProjectVersion === 1) serverProjectHost = true;
    if (event.data.serverProjectOpened?.version === 1) {
      const result = event.data.serverProjectOpened, pending = serverProjectRequests.get(result.requestId);
      if (pending) { clearTimeout(pending.timer); serverProjectRequests.delete(result.requestId); result.error ? pending.reject(new Error(result.error)) : pending.resolve(); }
    }
    if (event.data.resourceVersion === 1) { resourceHost = true; }
    if (event.data.recoveryVersion === 1) recovery.enabled = true;
    if (event.data.recovery) recovery.receive(event.data.recovery);
    if (event.data.nativePasteVersion !== undefined) { nativePasteHost = event.data.nativePasteVersion === 1; }
    if (event.data.clipboardImageVersion !== undefined || event.data.nativePasteVersion !== undefined) clipboardImages.enable(event.data.clipboardImageVersion ?? event.data.nativePasteVersion);
    clipboardImages.receive(event.data.clipboardImage);
    if (event.data.editCommand === 'paste' && clipboardImages.receivePaste(event.data.clipboardData)) return;
    if (event.data.resourceError) { emit(event.data.resourceError); }
    const delegatedEdit = typeof event.data.editCommand === 'string' && window.dispatchEvent(new CustomEvent('project-edit-command', {
      cancelable: true, detail: { command: event.data.editCommand, restoreFocus: event.data.restoreFocus === true, clipboardData: event.data.clipboardData },
    })) === false;
    if (!delegatedEdit) {
      if ((event.data.restoreFocus === true || document.activeElement === document.body)
        && ['paste', 'cut', 'selectAll', 'undo', 'redo'].includes(event.data.editCommand)) {
        const context = contextInput ?? lastInput; contextInput = undefined;
        if (context) {
          const input = context.element as HTMLInputElement | HTMLTextAreaElement;
          if (!input.isConnected || context.selection && input.value !== context.selection.value) { return; }
          input.focus({ preventScroll: true });
          if (context.selection) { input.setSelectionRange(context.selection.start, context.selection.end, context.selection.direction); }
        }
      }
      if (event.data.editCommand === 'copy') { copySelection(); }
      else if (event.data.editCommand === 'cut') {
        contextText = undefined; contextInput = undefined;
        if (document.activeElement?.matches('textarea, input')) { void cutSelection(); }
        else { document.execCommand('cut'); }
      }
      else if (event.data.editCommand === 'paste' && event.data.clipboardData) { pasteHostClipboard(event.data.clipboardData); }
      else if (['selectAll', 'undo', 'redo'].includes(event.data.editCommand)) {
        contextText = undefined; contextInput = undefined; editText(event.data.editCommand as TextEditCommand);
      }
      else if (event.data.editCommand === 'paste') { document.execCommand('paste'); }
    }
    clipboard.receive(event.data.clipboard);
    const traceCommand = trace.command(event.data.traceCommand);
    if (traceCommand?.type === 'trace-navigate') { emit(traceCommand); trace.result(event.data.traceCommand.requestId); }
    else if (traceCommand) {
      const requestId = event.data.traceCommand.requestId;
      void request(traceCommand).then(() => { if (requestId) trace.result(requestId); }).catch(error => {
        if (requestId) trace.result(requestId, error.message);
        else trace.receive({ type: 'trace-run', runId: traceCommand.id, error: error.message });
      });
    }
    if (event.data.command === 'new' || event.data.command === 'history') { emit({ type: 'assistant-command', command: event.data.command }); }
  });
  const handleReply = (reply: Message) => {
    if (reply.type === 'trace-run') {
      trace.receive(reply);
      if (!trace.active) { handleReply({ type: 'preview', title: t("Trace"), content: reply.run }); }
      return;
    }
    if (reply.type==='entry-target' && reply.dependency) {
      const read = async (requestId:string,check:boolean) => (await connection.request({
        type:'preview-entry-card',...reply.reference,requestId,check,
      }))[0];
      emit({...reply,read}); return;
    }
    if (reply.type === 'resource-preview') {
      reply.url = connection.fileUrl(reply.url);
      if (reply.action === 'inline') { emit(reply); }
      else { window.open(reply.url, '_blank', 'noopener'); }
    } else if (reply.type === 'download') {
      if (downloadHost) {
        window.parent.postMessage({ type: 'workflow-download', version: 1, requestId: crypto.randomUUID(), name: reply.name, content: reply.content }, '*');
        return;
      }
      const url = URL.createObjectURL(new Blob([reply.content], { type: reply.mimeType ?? 'application/json' }));
      const link = document.createElement('a'); link.href = url; link.download = reply.name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } else if (reply.type === 'preview') {
      const dialog = document.createElement('dialog'); dialog.className = 'conversation-dialog';
      const header = document.createElement('header'); const title = document.createElement('h2'); title.textContent = reply.title;
      const close = document.createElement('button'); close.className = 'icon-button'; close.title = t("Close"); close.setAttribute('aria-label', close.title); close.innerHTML = '<span class="codicon codicon-close"></span>'; close.onclick = () => dialog.close(); header.append(title, close);
      const body = document.createElement('pre'); body.className = 'dialog-body web-preview'; body.textContent = typeof reply.content === 'string' ? reply.content : JSON.stringify(reply.content, null, 2);
      dialog.append(header, body); document.body.append(dialog); dialog.addEventListener('close', () => dialog.remove()); dialog.showModal();
    } else { emit(reply); }
  };
  const chooseFiles = (message: Message) => {
    const upload = async (selection: File[]) => {
      try {
        if (message.clipboard && Array.isArray(message.accept) && message.accept.length) {
          selection = selection.filter(file => message.accept.some((accept: string) => {
            const type = accept.toLowerCase();
            return type.startsWith('.') ? file.name.toLowerCase().endsWith(type) : type.endsWith('/*') ? file.type.startsWith(type.slice(0, -1)) : file.type === type;
          }));
          if (!selection.length) throw new Error(t("Clipboard image does not match this parameter's accepted file types."));
        }
        if (!selection.length) { emit({ type: 'attachment-cancelled', sessionId: message.sessionId }); return; }
        const prepared = await prepareImageFiles(selection, message.image, message.accept);
        if (!prepared) { emit({ type: 'attachment-cancelled', sessionId: message.sessionId }); return; }
        selection = prepared;
        const files = await Promise.all(selection.map(file => new Promise<Message>((resolve, reject) => {
          if (file.size > 50 * 1024 * 1024) { reject(new Error(t('Attachment exceeds 50 MiB.'))); return; }
          const reader = new FileReader(); reader.onload = () => resolve({ name: file.name, mimeType: file.type, data: String(reader.result).split(',')[1] }); reader.onerror = () => reject(reader.error); reader.readAsDataURL(file);
        })));
        await request({ ...message, type: 'upload', files });
      } catch (error) { attachmentError(error); }
    };
    const attachmentError = (error: unknown) => emit({ type: 'error', requestType: 'attach', projectUri: message.projectUri, sessionId: message.sessionId, entrypointId: message.entrypointId, errorScope: message.errorScope, message: String((error as Error).message) });
    if (message.clipboard) { return clipboardImages.read().then(upload).catch(attachmentError); }
    const picker = document.createElement('input'); picker.type = 'file'; picker.multiple = message.multiple !== false;
    if (Array.isArray(message.accept)) { picker.accept = message.accept.join(','); }
    picker.addEventListener('change', () => { void upload(Array.from(picker.files ?? [])); });
    picker.addEventListener('cancel', () => emit({ type: 'attachment-cancelled', sessionId: message.sessionId }));
    picker.click();
  };
  let accountPanel: AccountPanel | undefined;
  let openAccount = () => accountPanel?.open();
  queueMicrotask(() => {
    if (document.body.dataset.platform !== 'true') return;
    const openHostAccount = document.body.dataset.accountHost === 'true'
      ? () => window.parent.postMessage({ type: 'workflow-account', version: 1 }, '*') : undefined;
    // Studio keeps its own account button in both IDE and Steam. Login prompts still delegate to it.
    if (openHostAccount && window.parent !== window && document.body.dataset.remoteViewer !== 'true') {
      openAccount = openHostAccount;
      return;
    }
    // Pages without a sidebar (Kanban) keep account access in the shared toolbar.
    const accountContainer = document.querySelector<HTMLElement>('#project-menu') ?? document.querySelector<HTMLElement>('.toolbar-actions')!;
    accountPanel = new AccountPanel(accountContainer, async action => {
      if (action.type !== 'login') return request(action);
      return (await connection.request(action)).find(reply => reply.type === 'login-started')?.signIn;
    }, openHostAccount);
  });
  return {
    keyboard,
    replacePage: () => connection.replacePage(),
    trace,
    async requestBotSettings(sessionId, collection, input) {
      const replies = await connection.request({ type: 'bot-settings', sessionId, collection, input });
      const response = replies.find(message => message.type === 'bot-settings-result');
      if (!response) throw new Error(t('Bot settings are unavailable.'));
      return response.result;
    },
    editing: { get enabled() { return editHost; } },
    copyText,
    downloadPlan: content => handleReply({ type: 'download', name: 'plan.md', content, mimeType: 'text/markdown;charset=utf-8' }),
    reloadProject: async (draft) => {
      if (draft) await connection.request(draft);
      const reply = (await connection.request({ type: 'project-reload' })).find(message => message.type === 'project-reloaded');
      if (!reply) throw new Error(t('Project reload is unavailable.'));
      if (typeof reply.entryId === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(reply.entryId)) {
        const fallback = new URL(`../${reply.entryId}/`, location.href);
        fallback.search = location.search;
        location.replace(fallback.href);
      } else location.reload();
    },
    postMessage: async (message) => {
      if (message.type === 'open-account') { openAccount(); return; }
      if (message.type === 'open-server-project') {
        if (serverProjectHost && currentProjectId) {
          const requestId = crypto.randomUUID();
          return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => { serverProjectRequests.delete(requestId); reject(new Error(t('Could not open the cloud project. Check your Server connection and try again.'))); }, 20_000);
            serverProjectRequests.set(requestId, { resolve, reject, timer });
            window.parent.postMessage({ type: 'workflow-server-project', version: 1, requestId, projectId: currentProjectId }, '*');
          });
        }
        const popup = window.open('', '_blank');
        if (!popup) throw new Error(t('Allow this page to open a new tab, then try again.'));
        popup.opener = null;
        try {
          const replies = await connection.request({ type: 'project-server-open' });
          const address = replies.find(reply => reply.type === 'project-server-open-url')?.url;
          if (typeof address !== 'string' || !/^https?:\/\//.test(address)) throw new Error(t('Could not open the cloud project. Check your Server connection and try again.'));
          popup.location.href = address;
        } catch (error) { popup.close(); throw error; }
        return;
      }
      if (message.type === 'open-project-upload') {
        if (projectSetupHost) window.parent.postMessage({ type: 'workflow-project-upload', version: 1 }, '*');
        return;
      }
      if (message.type === 'select-workspace-folder') {
        if (pathPickerHost) {
          window.parent.postMessage({ type: 'workflow-workspace-folder', version: 1, requestId: message.requestId }, '*');
        } else {
          emit({ type: 'error', requestType: 'select-workspace-folder', projectUri: message.projectUri, sessionId: message.sessionId,
            message: t('Choose a working folder from Studio or an available workspace list.') });
        }
        return;
      }
      if (message.type === 'select-workspace-new-project') {
        if (pathPickerHost) window.parent.postMessage({ type: 'workflow-new-project', version: 1 }, '*');
        else emit({ type: 'error', requestType: 'select-workspace-new-project', projectUri: message.projectUri, sessionId: message.sessionId,
          message: t('Create a new project from Studio.') });
        return;
      }
      if (message.type === 'file-icons') {
        if (fileIconsHost) {
          fileIconRequests.add(message.requestId);
          window.parent.postMessage({ type: 'workflow-file-icons', version: 1, requestId: message.requestId, files: message.files }, '*');
        }
        return;
      }
      if (message.type === 'drop-target') {
        if (message.target) for (const [id, pending] of pathPickers) { if (pending.target !== message.target) pathPickers.delete(id); }
        dropTarget = message.target; advertiseDropTarget(); return;
      }
      if (message.type === 'select-paths') {
        if (!dropTarget || message.target !== dropTarget || !['files', 'folders'].includes(message.kind)) return;
        pathPickers.set(message.requestId, message);
        if (pathPickerHost) {
          window.parent.postMessage({ type: 'workflow-path-picker', version: 1, kind: message.kind, requestId: message.requestId, target: message.target,
            ...(localFilePathsHost && message.kind === 'files' && { draftPreviews: true }) }, '*');
        } else {
          try { selectedFiles(message, await chooseConversationFiles(message.kind)); }
          catch (error) { selectedFiles(message, undefined, (error as Error).message); }
        }
        return;
      }
      if (message.type === 'ready') { return; }
      if (message.type === 'trace-active') { trace.select(message.sessionId); return; }
      if (message.type === 'reconnect') { await connection.reconnect(); return; }
      if (message.type === 'resource' && message.action !== 'inline' && resourceHost) {
        window.parent.postMessage({ type: 'workflow-resource', version: 1, request: message }, '*'); return;
      }
      if (message.type === 'resource' && message.action !== 'inline') {
        const popup = window.open('', '_blank');
        try {
          const reply = (await connection.request(message)).find(reply => reply.type === 'resource-preview');
          if (reply && popup) { popup.opener = null; popup.location.href = connection.fileUrl(reply.url); }
          else { popup?.close(); if (reply) { emit({ type: 'error', message: t('Allow popups to open this resource in a new window.') }); } }
        } catch (error) { popup?.close(); emit({ type: 'error', requestId: message.requestId, message: (error as Error).message }); }
        return;
      }
      if (message.type === 'trace') {
        if (trace.open(message)) { return; }
        if (message.runId && !message.messageId) { message = { type: 'workflow-trace', id: message.runId }; }
      }
      if (message.type === 'copy') {
        return copyText(message.text);
      }
      if (message.type === 'context-menu') {
        if (!editHost || !Number.isFinite(message.x) || !Number.isFinite(message.y) || typeof message.editable !== 'boolean' || typeof message.selection !== 'boolean') return false;
        window.parent.postMessage({ type: 'workflow-contextmenu', version: 1, x: message.x, y: message.y, editable: message.editable, selection: message.selection }, '*');
        return true;
      }
      if (message.type === 'attach') { return chooseFiles(message); }
      if (message.type === 'session-action' && message.action === 'rename') {
        const title = await requestAction({ title: t("Rename conversation"), label: t("Conversation name"), value: message.currentTitle, confirm: t("Save") });
        if (title === undefined) { return; } message = { ...message, title };
      }
      if (message.type === 'session-action' && message.action === 'delete'
        && await requestAction({ title: t("Delete this conversation?"), confirm: t("Delete"), danger: true }) === undefined) { return; }
      if (message.type === 'open-file') { window.open(connection.fileUrl(`/api/file/${encodeURIComponent(message.id)}`), '_blank', 'noopener'); return; }
      if (message.type === 'open-url') {
        const url = typeof message.url === 'string' ? webLinkTarget(message.url) : undefined;
        if (!url) return;
        if (!browserOpenHost) { window.open(url, '_blank', 'noopener,noreferrer'); return; }
        const requestId = crypto.randomUUID(); browserOpens.set(requestId, message);
        window.parent.postMessage({ type: 'workflow-browser-open', version: 1, requestId, url }, '*'); return;
      }
      if (message.type === 'open-user-setting') {
        if (userSettingsHost) window.parent.postMessage({ type: 'workflow-user-settings', version: 1, key: message.key }, '*');
        else emit({ type: 'error', message: t('Open this project in Studio to change user settings.') });
        return;
      }
      if (message.type === 'open-path') {
        if (!pathOpenHost) { emit({ type: 'error', requestType: 'open-path', projectUri: message.projectUri, sessionId: message.sessionId, message: t('Open this conversation in Studio to open referenced files and folders.') }); return; }
        const requestId = crypto.randomUUID(); pathOpens.set(requestId, message);
        window.parent.postMessage({ type: 'workflow-path-open', version: 1, requestId, path: message.path, ...(message.line === undefined ? {} : { line: message.line }), ...(message.column === undefined ? {} : { column: message.column }), ...(message.attachment === true && canOpenAttachments() ? { attachment: true } : {}) }, '*'); return;
      }
      if (message.type === 'login') { openAccount(); return; }
      void request(message).catch(error => emit({ type: 'error', errorSource: 'request', silent: error instanceof ConnectionError, connectionError: error instanceof ConnectionError, requestType: message.type, projectUri: message.projectUri, sessionId: message.sessionId, messageId: message.messageId, requestId: message.requestId, errorScope: message.errorScope, message: error.message }));
    },
    fileUrl: id => connection.fileUrl(`/api/file/${encodeURIComponent(id)}`),
    checkOutputPaths: outputPaths.check,
    get canOpenAttachments() { return canOpenAttachments(); },
    get canRevealAttachments() { return pathOpenHost && attachmentOpenHost; },
    get resolveLocalFiles() { return localFilePathsHost ? resolveLocalFiles : undefined; },
    getState: () => { try { return JSON.parse(localStorage.getItem(storageKey) ?? 'null'); } catch { return undefined; } },
    setState: (state) => {
      try { localStorage.setItem(storageKey, JSON.stringify(state)); } catch {}
      const navigation = (state as { navigation?: { activeId: string; updates: { id: string; create?: boolean }[] } } | undefined)?.navigation;
      if (conversationView && window.parent !== window && navigation?.activeId) {
        const selection = { type: 'workflow-navigation', version: 1, id: navigation.activeId,
          create: (navigation.updates ?? []).some(update => update.id === navigation.activeId && update.create === true) };
        const signature = JSON.stringify(selection);
        if (signature !== navigationSignature) { navigationSignature = signature; window.parent.postMessage(selection, '*'); }
      }
    },
  };
}
