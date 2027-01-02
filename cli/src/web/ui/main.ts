import { windowEntryName } from './studio-project-appearance';
import { mountAggregateToolbar } from './aggregate';
import { mountProjectConfigurations } from './project-configurations';
import { t, locale } from '../localization';
import type { AccountState } from '../workflow-auth-client';
import type { ConversationAccess } from '../conversation-ownership';
import { localizeParameterOptionDescription, localizeParameterOptionLabel, ParameterActions } from './parameter-actions';
import { ConversationGit } from './conversation-git';
import { FolderGitBadges } from './conversation-folder-git';
import { ConversationGitReview } from './conversation-git-review';
import { ConversationGitTool } from './conversation-git-tool';
import { ConversationComposer } from './conversation-composer';
import { ConversationMentions } from './conversation-mentions';
import { mentionLabelFormatter } from '../conversation-mentions';
import type { KanbanConversationUi, KanbanConversationMessageCard } from '@steamharness/kanban-project';
import { ConversationMessageCards } from './conversation-message-cards';
import './conversation-message-cards.css';
import { ConversationDraftWriter } from './conversation-drafts';
import { ConversationSubmissions, type ConversationSubmission } from './conversation-submissions';
import { ConversationQueue } from './conversation-queue';
import { ConversationTimeline, type ConversationTimelineRow } from './conversation-timeline';
import { rangeField, updateRangeField } from './range-field';
import './range-field.css';
import { ConversationMessageIndex, type IndexedUserMessage } from './conversation-message-index';
import { InputPrompt } from './input-prompt';
import { ConversationTools } from './conversation-tools';
import { BotArtifactLibrary, type ArtifactAvailability } from './bot-artifacts';
import { BotMemoryPanel, type MemoryAvailability, type MemoryDirectoryScope } from './bot-memory';
import { openBotSettings } from './bot-settings';
import { requestAction } from './action-dialog';
import { fileSelectionOptions } from './image-cropper';
import { ConversationForkDialog } from './conversation-fork-dialog';
import { projectAccessNotice, renderRequestError, RequestErrorAlert } from './request-error';
import { isExecutionError } from './execution-error';
import { ContentSearch } from './content-search';
import { ConversationOutput } from './conversation-output';
import { renderMessageMarkdown, type MessageMarkdownOptions } from './message-markdown';
import { childConversationSubagent, ChildConversationStatus, conversationSubagents, type ConversationSubagentsState } from './conversation-subagents';
import { collapseIntermediateDefault } from './conversation-presentation';
import { attachmentSignature } from './attachment-state';
import { DraftAttachments } from './draft-attachments';
import { conversationPrompt, isInlineConversationImage, pathReferences, type PathReference } from '../conversation-paths';
import { captureFileDrop, captureHostPaths, capturePastedFiles, capturePickedFiles, isFileDrop, type FileImport } from './conversation-drop';
import { nativeClipboardImageFormat } from './edit-commands';
import { ConversationFileMenu } from './conversation-file-menu';
import { FileIcons } from './file-icons';
import { activeAgentActivity } from './agent-activity';
import { ComposerOutput, composerOutputItems } from './output-display';
import { requestConversationImage } from './connection';
import { StateRevisions } from './state-revisions';
import { iconHtml as icon, escapeHtml as escape, iconButton, updateIcon } from './ui';
import { conversationHistoryStatus, updateConversationRunningCount } from './history-status';
import { compareHistoryPins, historyItemPinned } from '../history-pins';
import { historyMenuItems } from './history-menu';
import { HistoryList } from './history-list';
import { historyBusy, renderHistoryWorktree } from './history-row';
import { ConversationFolderNotice, worktreeFolderName } from './conversation-worktree';
import { bindProjectReload, bindStoreUpdate, narrowMenuDismiss, projectToolbarButtons } from './toolbar';
import { updateProjectAvatar, updateConversationAvatar } from './avatar';
import './style.css';
import './history-row.css';
import {
  projectParameters,
  projectParamValue,
  projectParamOptions,
  projectParamEffectiveValue,
  modelContextWindowState,
  mergeProjectParamStates,
  messageSettled,
  sessionRunning,
  compactionCommand,
  compactionInput,
  conversationModelName,
  archivedConversation,
  type ConversationMessage, type ConversationSession, type ConversationDraftUpdate, type Project, type Field,
  type ParamValues, type ParamValue, type ParamState, type ParamRequest,
  type Attachment,
} from '../workflow-types';

import { acquireProjectHost } from './host';

interface AttachmentDetails { name: string; details: string; path?: string; downloadId?: string }

function initialize(): void {
  const app = document.querySelector<HTMLDivElement>('#app')!;
  if (app.dataset.initialized === 'true') { return; }
  const vscode = acquireProjectHost({ conversationPage: true });
  const fileIcons = new FileIcons(message => { void vscode.postMessage(message); });
  const embeddedConversation = document.querySelector<HTMLMetaElement>('meta[name=steamharness-conversation-view]')?.content;
  const viewQuery = new URLSearchParams(embeddedConversation ? `projectView=embedded&conversationId=${encodeURIComponent(embeddedConversation)}` : location.search);
  const conversationView = viewQuery.has('projectView');
  const launchpad = conversationView && window.parent !== window && !embeddedConversation && viewQuery.get('studioBotChats') === '1';
  let initialConversation = conversationView ? viewQuery.get('conversationId') : undefined;
  const linkedConversation = viewQuery.get('studioConversation');
  const entryConversation = viewQuery.get('entryConversation');
  let waitingForLinkedConversation = linkedConversation && linkedConversation === initialConversation && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(linkedConversation) ? linkedConversation : undefined;
  const createInitialConversation = viewQuery.get('createConversation') === '1';
  const resumeConversation = conversationView && createInitialConversation ? viewQuery.get('resumeConversation') : undefined;
  let avoidOccupiedOnOpen = !embeddedConversation && !linkedConversation && !createInitialConversation;
  app.dataset.initialized = 'true';
  app.innerHTML = `
    <header class="toolbar">
      <div class="project-title">
        <button id="menu-toggle" class="icon-button" title="${t("Show conversations")}" aria-label="${t("Show conversations")}" aria-controls="project-menu">${icon('layout-sidebar-left')}</button>
        <div class="project-heading">
          <h1 id="conversation-title">Workflow</h1>
          <div class="project-context">
            <span id="project-identity" class="project-identity" hidden><button id="assistant-folder" type="button" hidden disabled></button><span id="project-name" class="project-name"></span></span>
            <span id="running-count" class="running-count" hidden></span>
            <span id="bot-invocation" class="bot-invocation" title="${t('Read-only IM history. Continue this conversation in IM.')}" hidden>${icon('robot')}<span></span></span>
          </div>
          <button id="conversation-source" class="conversation-source" hidden></button>
        </div>
      </div>
      <div class="toolbar-actions"><button id="new" class="icon-button" title="${t("New conversation")}" aria-label="${t("New conversation")}">${icon('add')}</button>${projectToolbarButtons(!embeddedConversation)}</div>
    </header>
    <aside id="project-menu" class="project-menu" aria-label="${t("Conversations")}">
      <div class="menu-heading"><span id="menu-label">${t("Conversations")}</span><div class="menu-actions"><button id="history-toggle" class="icon-button" title="${t("Search conversations")}" aria-label="${t("Search conversations")}" aria-haspopup="dialog" aria-controls="history-popover" aria-expanded="false" popovertarget="history-popover">${icon('search')}</button><button id="hide-menu" class="icon-button" title="${t("Hide conversations")}" aria-label="${t("Hide conversations")}">${icon('chevron-left')}</button></div></div>
      <section id="chats"><nav id="session-list" aria-label="${t("Conversation history")}"></nav><div id="no-history" class="no-history" hidden>${t("No conversations")}</div></section>
      <button id="all-history" class="all-history" aria-haspopup="dialog" aria-controls="history-popover" aria-expanded="false" popovertarget="history-popover" hidden></button>
    </aside>
    <main><div class="transcript-area"><div id="transcript" class="transcript" role="log" aria-label="${t("Conversation messages")}" aria-live="polite" aria-relevant="additions"><div id="transcript-content" class="transcript-content"></div></div><button id="latest" class="icon-button latest-button" title="${t("Go to latest message")}" aria-label="${t("Go to latest message")}" hidden>${icon('arrow-down')}</button></div>
      <div class="prompt-dock" hidden></div>
      <footer class="composer-area">
        <div id="input-queue" class="input-queue" hidden></div><div id="editing-queue" class="editing-queue" hidden><span>${t("Edit queued message")}</span><button id="cancel-queue-edit" class="icon-button" title="${t("Cancel editing")}" aria-label="${t("Cancel editing")}">${icon('close')}</button></div>
        <section id="parameters" aria-label="${t("Run parameters")}">
          <div class="parameter-feedback"><div id="parameter-status" class="parameter-status" role="status" hidden>${icon('loading')}<span>${t("Loading parameters...")}</span></div><div id="parameter-error" class="parameter-error" role="alert" hidden></div><button id="parameter-login" class="parameter-login" hidden>${icon('sign-in')}<span>${t("Sign in to SteamHarness")}</span></button></div>
          <div id="slash-menu" class="slash-menu" hidden></div>
          <div id="error" class="error" role="alert" hidden></div>
          <div class="composer-with-folder-selection"><div id="folder-selection" class="folder-selection" hidden><div class="folder-selection-bar"><button id="folder-selection-current" class="folder-selection-chip" type="button" aria-haspopup="dialog" aria-controls="folder-selection-popover" aria-expanded="false">${icon('folder')}<span id="folder-selection-label"></span></button><div id="folder-selection-popover" class="folder-selection-popover" role="dialog" aria-label="${t("Working folders")}" hidden><label class="folder-selection-search">${icon('search')}<input id="folder-selection-search" type="search" role="combobox" aria-autocomplete="list" aria-controls="folder-selection-list" aria-expanded="false" placeholder="${t("Search projects")}" aria-label="${t("Search projects")}"></label><div id="folder-selection-list" class="folder-selection-list" role="listbox" aria-label="${t("Working folders")}"></div><div id="folder-selection-empty" class="folder-selection-empty" role="status" hidden>${t("No matching working folders")}</div><div class="folder-selection-actions"><button id="folder-selection-import-project" class="folder-selection-action" type="button">${icon('folder-opened')}<span>${t('Import Project')}</span></button><button id="folder-selection-no-project" class="folder-selection-action" type="button">${icon('close')}<span>${t("Don't work in a project")}</span></button></div></div></div></div><div class="composer"><div class="composer-body"><div id="main-fields" class="composer-main-fields" hidden></div><div id="draft-attachments" class="attachments" hidden></div><textarea id="message" disabled rows="1" placeholder="${t("Send a message...")}" aria-label="${t("Message")}"></textarea></div><div class="composer-toolbar"><div class="run-options"><button id="attach" class="icon-button" title="${t("Add files or folders")}" aria-label="${t("Add files or folders")}" hidden>${icon('add')}</button><select id="entrypoint" aria-label="${t("Entrypoints")}" hidden></select><div id="parameter-actions" class="parameter-actions" role="group" aria-label="${t("Run parameters")}"></div></div><div class="composer-actions"><button id="send" disabled class="send-button" title="${t("Send")}" aria-label="${t("Send")}">${icon('arrow-up')}</button></div></div></div></div>
          <div id="composer-footer" class="composer-footer" role="status" hidden></div>
        </section>
      </footer>
    </main>
    <div id="history-popover" class="history-popover" popover="auto" role="dialog" aria-label="${t("All conversations")}"><div class="history-popover-toolbar"><label class="history-search">${icon('search')}<input id="search-all-history" type="search" placeholder="${t("Search conversations")}" aria-label="${t("Search all conversations")}"></label><button id="close-history" class="icon-button" title="${t("Close conversation history")}" aria-label="${t("Close conversation history")}">${icon('close')}</button></div><nav id="all-session-list" aria-label="${t("All chats")}"></nav><div id="history-empty" class="no-history" hidden>${t("No matching conversations")}</div></div>
    <div id="session-menu" class="session-menu" popover="manual" role="menu" aria-label="${t("Conversation actions")}">
      ${historyMenuItems({ export: t('Export conversation'), delete: t('Delete conversation') })}
    </div>`;

  const childWorkStatus = new ChildConversationStatus();
  document.querySelector('main')!.prepend(childWorkStatus.root);
  const configurationPanel = mountProjectConfigurations(vscode, {
    open: () => { if (state) { parameterActions.close(); dialogs.projectInfo(state.project, 'configurations'); } },
    isOpen: () => dialogs.activeSection === 'configurations',
  });
  const entryWindows = mountAggregateToolbar();
  let onEntryNavigation:(()=>void)|undefined;
  addEventListener('entry-navigation',()=>onEntryNavigation?.());

  interface State { botGit?: boolean; botGitFolders?: boolean; stateRevision?: number; conversationSyncVersion?: number; conversationUi?: KanbanConversationUi; project: Project; sessions: ConversationSession[]; activeId: string; running: boolean; localWorkingFolders?: boolean; conversationAccess?: ConversationAccess; parameterValues?: Record<string, ParamValues>; account?: AccountState; authenticationRevision?: number; parameterRevision?: number; serverInstanceId?: string; botArtifacts?: ArtifactAvailability; botMemory?: MemoryAvailability; botMemoryDirectories?: MemoryDirectoryScope; botCredentials?: boolean; botSettings?: 'ready' | 'upgrade'; botSettingsChildren?: boolean; artifactRemovalRevision?: number; botArtifactScope?: { instance: boolean; label: string } }
  interface FieldView {
    field: Field; root: HTMLDivElement;
    controls: (HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement)[];
    description: HTMLDivElement; optionsSignature?: string;
  }
  interface MessageView {
    root: HTMLElement; content: HTMLDivElement; metadata: HTMLSpanElement; error: HTMLDivElement; feedback: HTMLDivElement;
    avatar: HTMLButtonElement;
    message: ConversationMessage; output?: ConversationOutput;
    userMarkdown?: { text: string; filesSignature: string; mentionSignature: string };
    attachments: HTMLDivElement; promptRoot: HTMLDivElement; prompt?: InputPrompt;
    extrasSignature?: string;
    configureModel?: HTMLButtonElement;
    cards?: ConversationMessageCards;
    git?: HTMLElement;
    previous?: HTMLDetailsElement;
  }
  interface SavedNavigation { projectUri: string; activeId: string; updates: ConversationDraftUpdate[] }
  interface NavigationRequest { requestId: number; activeId: string; updates: ConversationDraftUpdate[]; refreshParameters: boolean }

  let state: State | undefined;
  let mentionGroups: KanbanConversationUi['mentions'];
  let mentionSignature = '';
  let displayMentions: (text: string) => string = text => text;
  let embeddedUi: KanbanConversationUi | undefined;
  let renderedProject = '';
  let renderedSession = '';
  let renderedParameterDefinition = '';
  let formKey = '';
  let paramStates: Record<string, ParamState> = {};
  let resolving = false;
  let parametersReady = false;
  let parameterOptionsStale = false;
  let parameterRequest: { id: number; signature: string; manual: boolean; timer: ReturnType<typeof setTimeout> } | undefined;
  const parameterCache = new Map<string, { signature: string; states: Record<string, ParamState> }>();
  let connectionAvailable = true;
  interface StopRequest { projectUri: string; sessionId: string; requestId: string; runId?: string; agentOwner?: string; serverInstanceId?: string; taskIds?: number[]; phase: 'pending' | 'accepted' | 'failed'; error?: string; timer?: ReturnType<typeof setTimeout> }
  const stopRequests = new Map<string, StopRequest>();
  window.addEventListener('pagehide', () => { for (const request of stopRequests.values()) { clearTimeout(request.timer); } stopRequests.clear(); });
  let preferredSessionId: string | undefined;
  let agentNavigation: { requestId: string; type: 'fork' | 'open'; projectUri: string; sessionId: string; ownerId: string } | undefined;
  let serverSessionId: string | undefined;
  let navigationNeeded = false;
  let navigationSequence = 0;
  let navigationRequest: NavigationRequest | undefined;
  const localSessions = new Map<string, ConversationSession>();
  const draftUpdates = new Map<string, ConversationDraftUpdate>();
  const readOnlyDrafts = new Set<string>();
  const separateDrafts = () => !embeddedConversation && state?.conversationSyncVersion === 2;
  const draftWriter = new ConversationDraftWriter(() => { syncNavigation(); updateControls(); reportChat(); });
  let selectionRequestId: string | undefined;
  let selectionRevision = 0;
  let submitting = false;
  let retryingMessage: string | undefined;
  let requestId = 0;
  let paramsNeedInit = false;
  let pendingParameterTrigger: ParamRequest['trigger'] | undefined;
  let authenticationRequired = false;
  let inputTimer: ReturnType<typeof setTimeout> | undefined;
  let composing = false;
  let draftFiles: Attachment[] = [];
  let draftReferences: PathReference[] = [];
  let selectedWorkdir: string | undefined;
  let folderSelectionRequest: string | undefined;
  const draftAttachments = document.querySelector<HTMLElement>('#draft-attachments')!;
  let dropGeneration = 0;
  let advertisedDropTarget: string | undefined;
  const pendingDrops = new Map<string, File[] | undefined>();
  const dropScope = (): string => JSON.stringify([state?.project.id, state?.activeId, dropGeneration]);
  let draftTimer: ReturnType<typeof setTimeout> | undefined;
  let uploading = 0;
  let editingQueueId: string | undefined;
  let allHistoryQuery = '';
  let historyTrigger: HTMLButtonElement | undefined;
  const textarea = document.querySelector<HTMLTextAreaElement>('#message')!;
  const folderSelection = document.querySelector<HTMLElement>('#folder-selection')!;
  const folderSelectionCurrent = document.querySelector<HTMLButtonElement>('#folder-selection-current')!;
  const folderSelectionLabel = document.querySelector<HTMLElement>('#folder-selection-label')!;
  const folderSelectionPopover = document.querySelector<HTMLElement>('#folder-selection-popover')!;
  const folderSelectionSearch = document.querySelector<HTMLInputElement>('#folder-selection-search')!;
  const folderSelectionList = document.querySelector<HTMLElement>('#folder-selection-list')!;
  const folderSelectionEmpty = document.querySelector<HTMLElement>('#folder-selection-empty')!;
  const folderSelectionImportProject = document.querySelector<HTMLButtonElement>('#folder-selection-import-project')!;
  const folderSelectionNoProject = document.querySelector<HTMLButtonElement>('#folder-selection-no-project')!;
  let folderSelectionOptions: Array<{ id: string; name: string; path: string }> = [];
  let folderSelectionActiveIndex = -1;
  let folderSelectionQuery = '';
  let folderSearchComposing = false;
  const composerArea = document.querySelector<HTMLElement>('.composer-area')!;
  const promptDock = document.querySelector<HTMLElement>('.prompt-dock')!;
  const transcript = document.querySelector<HTMLDivElement>('#transcript')!;
  const transcriptContent = document.querySelector<HTMLDivElement>('#transcript-content')!;
  const openedFolder = new ConversationFolderNotice();
  const sendButton = document.querySelector<HTMLButtonElement>('#send')!;
  const composerOutput = new ComposerOutput();
  sendButton.before(composerOutput.root);
  const entrypoint = document.querySelector<HTMLSelectElement>('#entrypoint')!;
  const latest = document.querySelector<HTMLButtonElement>('#latest')!;
  let followingLatest = true;
  let transcriptScrollTop = transcript.scrollTop;
  let transcriptScrollHeight = transcript.scrollHeight;
  let transcriptViewportHeight = transcript.clientHeight;
  let transcriptScrollbarActive = false;
  let transcriptTouchY: number | undefined;
  let transcriptLayoutFrame: number | undefined;
  const messageIndex = new ConversationMessageIndex(transcript, target => {
    followingLatest = false;
    transcript.scrollTop += target.getBoundingClientRect().top - transcript.getBoundingClientRect().top - 18;
    transcriptScrollTop = transcript.scrollTop;
    syncTranscriptLayout();
  });
  const transcriptResize = new ResizeObserver(() => {
    // Image dimensions can arrive after animation callbacks. Pin before this frame is painted.
    followTranscriptEnd();
    syncTranscriptLayout();
  });
  transcriptResize.observe(transcript);
  transcriptResize.observe(transcriptContent);
  const paramError = document.querySelector<HTMLDivElement>('#parameter-error')!;
  const parameterError = new RequestErrorAlert(paramError);
  const operationError = new RequestErrorAlert(document.querySelector<HTMLElement>('#error')!);
  const forkDialog = new ConversationForkDialog();
  window.addEventListener('pagehide', () => forkDialog.dispose());
  const allHistorySearch = document.querySelector<HTMLInputElement>('#search-all-history')!;
  const historyPopover = document.querySelector<HTMLDivElement>('#history-popover')!;
  const historyAction = (action: string, id: string, session: ConversationSession, pinned = !historyItemPinned(session)) => {
    if (embeddedConversation && (action === 'rename' || action === 'delete')) {
      const owner = state?.project.uri;
      void requestAction(action === 'rename'
        ? { title: t('Rename conversation'), label: t('Conversation name'), value: session.title, confirm: t('Save'), required: true }
        : { title: t('Delete this conversation?'), confirm: t('Delete'), danger: true }).then(title => {
        if (title !== undefined && state?.project.uri === owner) post({ type: 'session-action', id, action, title });
      });
      return;
    }
    if (action === 'pin') post({ type: 'session-action', id, action, pinned });
    else post({ type: 'session-action', id, action, currentTitle: session.title });
  };
  const canOpenFolder = () => !!(!embeddedConversation && state?.localWorkingFolders || vscode.canRevealAttachments);
  const openFolder = (id: string) => {
    const workdir = state?.sessions.find(session => session.id === id)?.workdir;
    if (!workdir) return;
    if (vscode.canRevealAttachments) post({ type: 'open-path', path: workdir });
    else if (!embeddedConversation && state?.localWorkingFolders) post({ type: 'conversation-open-folder', id });
  };
  const folderButton = document.querySelector<HTMLButtonElement>('#assistant-folder')!;
  folderButton.onclick = () => { if (state) openFolder(state.activeId); };
  const histories = new HistoryList<ConversationSession>({
    kind: 'bot', action: historyAction, embedded: !!embeddedConversation,
    readOnly: entry => entry.origin === 'host',
    select: id => { navigate(id); closeHistory(); dismissNarrowMenu(); },
    status: conversationHistoryStatus,
    protectedReason: entry => {
      const draft = draftUpdates.get(entry.id)?.draft ?? entry.draft;
      return historyBusy(conversationHistoryStatus(entry)) || entry.queuedInputs?.length || draft?.text ||
        draft?.attachments.length || draft?.references?.length || (entry.id === state?.activeId && (uploading || pendingSend()))
        ? t('Finish pending work and clear drafts before archiving.') : undefined;
    },
    extra: (button, entry) => {
      if (entry.workdir) button.title = `${entry.title}\n${entry.workdir}`;
      const worktree = entry.gitWorktree ? t('Git worktree') : undefined;
      renderHistoryWorktree(button, worktree);
      button.ariaDescription = [worktree, entry.workdir].filter(Boolean).join(' · ') || null;
      const title = button.querySelector<HTMLElement>('.session-title')!;
      let folder = button.parentElement!.querySelector<HTMLButtonElement>('.conversation-folder-action');
      if (entry.workdir && canOpenFolder()) {
        const label = t('Open working folder: {0}', entry.workdir);
        if (!folder) {
          folder = iconButton('folder', label, () => openFolder(entry.id));
          folder.classList.add('conversation-folder-action');
          button.before(folder);
        }
        folder.title = folder.ariaLabel = label;
      } else folder?.remove();
      let marker = button.querySelector<HTMLElement>('.bot-invocation');
      if (entry.origin === 'host' && !marker) {
        marker = document.createElement('span');
        marker.className = 'bot-invocation';
        marker.textContent = t('Bot invocation');
        title.after(marker);
      } else if (entry.origin !== 'host') marker?.remove();
    },
    refresh: () => renderHistory(),
  });
  const sessionMenu = histories.menu;
  const fields = new Map<string, FieldView>();
  const messages = new Map<string, MessageView>();
  let subagentOutput: ConversationOutput | undefined;
  const saved = (vscode.getState() ?? {}) as { drafts?: Record<string, string>; params?: Record<string, ParamValues>; parameterEdits?: Record<string, Record<string, string | null>>; panelOpen?: boolean; projectUri?: string; navigation?: SavedNavigation; submissions?: ConversationSubmission[]; lastWorkdirs?: Record<string, string | null> };
  let collapseEnabled = false;
  const drafts = saved.drafts ?? {};
  const paramValues = saved.params ?? {};
  const lastWorkdirs: Record<string, string | null> = saved.lastWorkdirs && typeof saved.lastWorkdirs === 'object' ? { ...saved.lastWorkdirs } : {};
  let serverLastWorkdirProject: string | undefined;
  let serverLastWorkdir: string | null | undefined;
  let pendingLastWorkdir: { projectKey: string; value: string | null; requestId: string } | undefined;
  let selectedWorkdirTouched = false;
  let folderSelectionEnabled = false;
  const submissions = new ConversationSubmissions(saved.submissions, t('Message delivery was not confirmed. Retry to check or send it again.'));
  const timeline = new ConversationTimeline();
  const parameterEdits = saved.parameterEdits ?? {};
  const editedParams = (): Record<string, string | null> => parameterEdits[formKey] ??= {};
  const markParameterEdited = (name: string): void => { editedParams()[name] = currentSession()?.parameterRevisions?.[entrypoint.value]?.[name] ?? null; };
  const narrow = window.matchMedia('(max-width: 680px)');
  let panelOpen = saved.panelOpen ?? document.body.dataset.surface !== 'assistant';
  const persist = (): void => { vscode.setState({ drafts, params: paramValues, parameterEdits, panelOpen, lastWorkdirs, submissions: submissions.list(), projectUri: state?.project.uri ?? saved.projectUri,
    navigation: state ? (conversationView || navigationNeeded || draftUpdates.size) ? { projectUri: state.project.uri, activeId: preferredSessionId ?? state.activeId, updates: [...draftUpdates.values()] } : undefined : saved.navigation }); };
  const post = (message: Record<string, unknown>): void => { if (state) { vscode.postMessage({ projectUri: state.project.uri, sessionId: state.activeId, ...message }); } };
  const folderGit = new FolderGitBadges(folderSelectionList, post);
  const git = new ConversationGit(request => post({ ...request }), launchpad ? status => {
    if (!status) gitTool?.reset();
    if (state) window.parent.postMessage({ type: 'workflow-bot-git', version: 1, id: state.activeId, git: status }, '*');
  } : undefined, error => { updateControls(); if (error) showError(error); });
  const gitTool = launchpad ? new ConversationGitTool(message => window.parent.postMessage(message, '*'), request => post({ ...request }),
    () => state?.botGit && !hostHistory() && !oldEngine() && navigationReady() ? { id: state.activeId, workdir: activeSessionWorkdir() } : undefined,
    () => git.refresh()) : undefined;
  const gitReviews = new ConversationGitReview(request => post({ ...request }), () => git.refresh(), {
    openTurn: (id, index) => gitTool?.openTurn(id, index) ?? false,
  });
  const contextBar = document.createElement('div'); contextBar.className = 'git-context';
  folderSelection.before(contextBar); contextBar.append(folderSelection, git.button);
  const beginAgentNavigation = (type: 'fork' | 'open'): string => {
    const requestId = crypto.randomUUID();
    agentNavigation = { requestId, type, projectUri: state!.project.uri, sessionId: state!.activeId, ownerId: currentSession()?.agentOwnerId ?? state!.activeId };
    return requestId;
  };
  document.querySelector('#conversation-source')!.addEventListener('click', () => {
    const session = currentSession();
    const sourceId = session?.forkSource?.sessionId ?? session?.agentOwnerId;
    if (sourceId) navigate(sourceId);
  });
  const currentSession = () => state?.sessions.find((session) => session.id === state?.activeId);
  const activeSessionWorkdir = (): string | undefined => currentSession()?.workdir ?? selectedWorkdir;
  function resolveSessionPath(targetPath: string, workdir = activeSessionWorkdir()): string {
    if (!workdir || !targetPath || /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(targetPath)
      || !/^[a-z]:[\\/]/i.test(targetPath) && /^[a-z][a-z\d+.-]*:/i.test(targetPath)) {
      return targetPath;
    }
    const windows = /^[a-z]:[\\/]|^\\\\/i.test(workdir);
    const separator = windows ? '\\' : '/';
    const normalizedBase = workdir.replace(/[\\/]+$/, '');
    const prefix = windows
      ? (/^[a-z]:/i.exec(normalizedBase)?.[0] ?? (/^\\\\[^\\/]+\\[^\\/]+/.exec(normalizedBase)?.[0] ?? ''))
      : '';
    const baseParts = (prefix ? normalizedBase.slice(prefix.length) : normalizedBase).split(/[\\/]+/).filter(Boolean);
    for (const part of targetPath.split(/[\\/]+/)) {
      if (!part || part === '.') continue;
      if (part === '..') { if (baseParts.length) baseParts.pop(); }
      else baseParts.push(part);
    }
    return `${prefix}${separator}${baseParts.join(separator)}`;
  }
  const checkSessionOutputPaths = vscode.checkOutputPaths
    ? (paths: readonly string[]): Promise<ReadonlySet<string>> => {
      const workdir = activeSessionWorkdir();
      const mapped = paths.map(raw => [raw, resolveSessionPath(raw, workdir)] as const);
      if (mapped.every(([raw, resolved]) => raw === resolved)) {
        return vscode.checkOutputPaths!(paths);
      }
      return vscode.checkOutputPaths!(mapped.map(([, resolved]) => resolved))
        .then(available => new Set(mapped.filter(([, resolved]) => available.has(resolved)).map(([raw]) => raw)));
    }
    : undefined;
  const folderSelectionProjectKey = (project: Project): string =>
    `${project.id || project.uri || project.folderPath}:${project.entryId || ''}:${project.uri || ''}`;
  function setRememberedWorkdir(project: Project, value: string | null): string {
    const key = folderSelectionProjectKey(project);
    delete lastWorkdirs[key];
    lastWorkdirs[key] = value;
    for (const oldKey of Object.keys(lastWorkdirs).slice(0, -64)) delete lastWorkdirs[oldKey];
    return key;
  }
  function rememberedWorkdirForProject(project: Project): string | undefined {
    const folder = project.conversation?.folderSelection;
    if (project.projectType !== 'bot' || folder?.enabled !== true) return undefined;
    const key = folderSelectionProjectKey(project);
    if (Object.hasOwn(lastWorkdirs, key)) {
      const local = lastWorkdirs[key];
      return typeof local === 'string' && local ? local : undefined;
    }
    return typeof folder.lastWorkdir === 'string' && folder.lastWorkdir ? folder.lastWorkdir : undefined;
  }
  function syncRememberedWorkdirFromServer(project: Project, session: ConversationSession, switching: boolean): void {
    const folder = project.conversation?.folderSelection;
    if (project.projectType !== 'bot' || folder?.enabled !== true || !Object.hasOwn(folder, 'lastWorkdir')) return;
    const key = folderSelectionProjectKey(project);
    const incoming = typeof folder.lastWorkdir === 'string' && folder.lastWorkdir ? folder.lastWorkdir : null;
    if (pendingLastWorkdir && pendingLastWorkdir.projectKey === key) {
      if (incoming === pendingLastWorkdir.value) {
        pendingLastWorkdir = undefined;
        serverLastWorkdirProject = key;
        serverLastWorkdir = incoming;
        setRememberedWorkdir(project, incoming);
        persist();
      }
      return;
    }
    const changed = serverLastWorkdirProject !== key || serverLastWorkdir !== incoming;
    serverLastWorkdirProject = key;
    serverLastWorkdir = incoming;
    if (!changed) return;
    setRememberedWorkdir(project, incoming);
    persist();
    if (!switching && !session.messages.length && !session.workdir && !selectedWorkdirTouched) {
      selectedWorkdir = incoming ?? undefined;
    }
  }
  function renderFolderSelection(): void {
    const session = currentSession();
    const enabled = state?.project.projectType === 'bot' && state.project.conversation?.folderSelection?.enabled === true;
    // Folder and branch are both first-run choices. Hide the complete strip as
    // soon as the first send starts, including the optimistic and queued states.
    const locked = !session || readOnly() || !!session.agentOwnerId || !!session.gitWorktree
      || !!session.messages.length || !!session.queuedInputs?.length || !!session.activeRunId
      || !!state?.running || submitting || pendingSend();
    contextBar.hidden = locked;
    folderSelection.hidden = !enabled || locked;
    if (locked && !folderSelectionPopover.hidden) closeFolderSelectionPopover(false);
    selectedWorkdir = session?.workdir ?? selectedWorkdir;
    git.update(state?.botGit && session && !session.dependencyBinding && !embeddedConversation && !hostHistory() && !oldEngine() ? {
      scope: JSON.stringify([state.serverInstanceId, state.project.uri, session.id, selectedWorkdir]),
      workdir: selectedWorkdir, ready: connectionAvailable && navigationReady(), creating: creatingWorktree(),
      locked, running: state.running,
    } : undefined);
    const selected = state?.project.conversation?.folderSelection?.options?.find(option => option.id === selectedWorkdir);
    folderSelectionLabel.textContent = selected?.name ?? (selectedWorkdir?.split(/[\\/]/).filter(Boolean).at(-1) ?? t('Bot default working folder'));
    folderSelectionCurrent.title = selected?.path ?? selectedWorkdir ?? t('Bot default working folder');
    const disabled = busy() || locked;
    folderSelectionCurrent.disabled = disabled;
    folderSelectionImportProject.disabled = disabled;
    folderSelectionNoProject.disabled = disabled;
    renderFolderSelectionPopover();
  }
  function folderSelectionMatchRank(option: { name: string; path: string }, query: string): number {
    if (!query) return 0;
    const name = option.name.toLocaleLowerCase();
    if (name === query) return 0;
    if (name.startsWith(query)) return 1;
    if (name.includes(query)) return 2;
    return option.path.toLocaleLowerCase().includes(query) ? 3 : -1;
  }
  function syncFolderSelectionActive(scroll = false): void {
    const rows = [...folderSelectionList.querySelectorAll<HTMLButtonElement>('.folder-selection-row')];
    if (!rows.length) {
      folderSelectionActiveIndex = -1;
      folderSelectionSearch.removeAttribute('aria-activedescendant');
      return;
    }
    if (folderSelectionActiveIndex < 0 || folderSelectionActiveIndex >= rows.length) folderSelectionActiveIndex = 0;
    for (const [index, row] of rows.entries()) {
      row.dataset.active = String(index === folderSelectionActiveIndex);
    }
    const activeRow = rows[folderSelectionActiveIndex];
    if (folderSelectionPopover.hidden) {
      folderSelectionSearch.removeAttribute('aria-activedescendant');
      return;
    }
    folderSelectionSearch.setAttribute('aria-activedescendant', activeRow.id);
    if (scroll) activeRow.scrollIntoView?.({ block: 'nearest' });
  }
  function renderFolderSelectionPopover(resetActive = false): void {
    const query = folderSelectionSearch.value.trim().toLocaleLowerCase();
    const queryChanged = resetActive || query !== folderSelectionQuery;
    const previousActiveId = !queryChanged && folderSelectionActiveIndex >= 0 ? folderSelectionOptions[folderSelectionActiveIndex]?.id : undefined;
    folderSelectionQuery = query;
    const ranked = (state?.project.conversation?.folderSelection?.options ?? [])
      .map(option => ({ option, rank: folderSelectionMatchRank(option, query) }))
      .filter(entry => entry.rank >= 0);
    if (query) ranked.sort((a, b) => a.rank - b.rank);
    const options = ranked.map(entry => entry.option);
    folderSelectionOptions = options;
    folderSelectionList.replaceChildren();
    folderSelectionEmpty.hidden = options.length > 0;
    for (const [index, option] of options.entries()) {
      const row = document.createElement('button');
      row.type = 'button'; row.className = 'folder-selection-row'; row.id = `folder-selection-option-${index}`; row.tabIndex = -1;
      row.title = option.path;
      row.setAttribute('role', 'option'); row.setAttribute('aria-selected', String(option.id === selectedWorkdir));
      row.innerHTML = icon('folder') + '<span class="folder-selection-name">' + escape(option.name) + '</span>' + (option.id === selectedWorkdir ? icon('check') : '');
      row.addEventListener('pointermove', () => {
        if (folderSelectionActiveIndex !== index) {
          folderSelectionActiveIndex = index;
          syncFolderSelectionActive(false);
        }
      });
      row.addEventListener('pointerdown', event => event.preventDefault());
      row.addEventListener('click', () => selectFolderSelection(option.id));
      folderSelectionList.append(row);
    }
    if (!options.length) {
      folderSelectionActiveIndex = -1;
    } else if (queryChanged) {
      const selectedIndex = !query && selectedWorkdir ? options.findIndex(option => option.id === selectedWorkdir) : -1;
      folderSelectionActiveIndex = selectedIndex >= 0 ? selectedIndex : 0;
    } else if (previousActiveId) {
      const preservedIndex = options.findIndex(option => option.id === previousActiveId);
      folderSelectionActiveIndex = preservedIndex >= 0 ? preservedIndex : Math.min(Math.max(folderSelectionActiveIndex, 0), options.length - 1);
    } else {
      folderSelectionActiveIndex = Math.min(Math.max(folderSelectionActiveIndex, 0), options.length - 1);
    }
    syncFolderSelectionActive(resetActive);
    if (state?.botGitFolders && !folderSelectionPopover.hidden && !folderSelectionCurrent.disabled && connectionAvailable && navigationReady()) {
      folderGit.show(JSON.stringify([state.serverInstanceId, state.project.uri, state.activeId]), options);
    } else folderGit.close();
  }
  function selectFolderSelection(workdir: string | undefined): void {
    const returnToComposer = folderSelectionPopover.contains(document.activeElement);
    folderSelectionRequest = undefined;
    selectedWorkdir = workdir;
    selectedWorkdirTouched = true;
    if (state?.project.projectType === 'bot' && state.project.conversation?.folderSelection?.enabled === true) {
      const value = workdir ?? null;
      const projectKey = setRememberedWorkdir(state.project, value);
      persist();
      if (connectionAvailable && !readOnly()) {
        const requestId = crypto.randomUUID();
        pendingLastWorkdir = { projectKey, value, requestId };
        post({ type: 'set-last-workdir', requestId, workdir: value });
      }
    }
    closeFolderSelectionPopover(false);
    renderFolderSelection();
    if (returnToComposer) textarea.focus({ preventScroll: true });
  }
  function closeFolderSelectionPopover(restoreFocus = true): void {
    const wasOpen = !folderSelectionPopover.hidden;
    folderGit.close();
    folderSelectionPopover.hidden = true;
    folderSearchComposing = false;
    folderSelectionCurrent.setAttribute('aria-expanded', 'false');
    folderSelectionSearch.setAttribute('aria-expanded', 'false');
    folderSelectionSearch.removeAttribute('aria-activedescendant');
    if (restoreFocus && wasOpen) folderSelectionCurrent.focus();
  }
  function openFolderSelectionPopover(): void {
    if (folderSelectionCurrent.disabled) return;
    folderSelectionSearch.value = '';
    folderSearchComposing = false;
    folderSelectionPopover.hidden = false;
    folderSelectionCurrent.setAttribute('aria-expanded', 'true');
    folderSelectionSearch.setAttribute('aria-expanded', 'true');
    renderFolderSelectionPopover(true);
    folderSelectionSearch.focus();
  }
  function toggleFolderSelectionPopover(): void {
    if (folderSelectionPopover.hidden) openFolderSelectionPopover();
    else closeFolderSelectionPopover();
  }
  const oldEngine = () => !!state && archivedConversation(state.project, currentSession());
  const hostHistory = () => currentSession()?.origin === 'host' || state?.conversationAccess?.reason === 'host';
  const readOnly = () => hostHistory() || oldEngine() || state?.conversationAccess?.readOnly === true;
  const accessNotice = document.createElement('div');
  accessNotice.className = 'conversation-access'; accessNotice.hidden = true;
  const accessLabel = document.createElement('span'); accessLabel.setAttribute('role', 'status');
  const takeOver = document.createElement('button'); takeOver.type = 'button'; takeOver.className = 'conversation-takeover'; takeOver.hidden = true;
  let takeoverRequest: { requestId: string; sessionId: string } | undefined;
  takeOver.addEventListener('click', () => {
    if (!state || takeOver.disabled || takeOver.hidden) return;
    takeoverRequest = { requestId: crypto.randomUUID(), sessionId: state.activeId };
    updateControls();
    post({ type: 'conversation-takeover', ...takeoverRequest, writerVersion: state.conversationAccess?.writerVersion });
  });
  const forkAccess = document.createElement('button');
  forkAccess.type = 'button'; forkAccess.className = 'conversation-fork'; forkAccess.hidden = true;
  forkAccess.addEventListener('click', () => {
    if (!state || forkAccess.disabled || forkAccess.hidden) return;
    const requestId = beginAgentNavigation('fork');
    forkDialog.start({ requestId, projectUri: state.project.uri, sessionId: state.activeId }, 'conversation');
    post({ type: 'conversation-fork', requestId });
  });
  accessNotice.append(accessLabel, takeOver, forkAccess);
  document.querySelector('main')!.prepend(accessNotice);
  const queueView = new ConversationQueue(document.querySelector<HTMLElement>('#input-queue')!, {
    pendingModel: id => submissions.get(id)?.modelName,
    action: action => {
      const fail = (error: unknown): void => { queueView.receive({ ...action, type: 'error', requestType: action.type, message: String((error as Error)?.message ?? error) }); };
      try {
        void Promise.resolve(vscode.postMessage(action)).then(delivered => {
          if (delivered === false) throw new Error(t('Message delivery was not confirmed. Retry to check or send it again.'));
        }).catch(fail);
      } catch (error) { fail(error); }
    },
    pendingAction: action => {
      const entry = submissions.get(action.id);
      if (entry?.projectUri !== action.projectUri || entry.sessionId !== action.sessionId || entry.phase !== 'pending' || entry.replacesId) return false;
      // Admit the input first, then use the same interrupt path for all queued inputs.
      if (action.type === 'queue-promote') return false;
      submissions.discardPending(entry.input.id);
      queueMicrotask(() => { if (state) render(state, false); persist(); dispatchSubmissions(); });
      return true;
    },
    edit: id => { saveDraft(); post({ type: 'queue-edit', id }); },
    reorder: ids => post({ type: 'queue-reorder', ids }),
    resume: () => post({ type: 'queue-run' }),
    changed: () => queueMicrotask(() => { if (state) render(state, false); }),
  });
  let openArtifacts = false;
  let openMemory = false;
  let settingsDialog: { session: string; readOnly: boolean; close(): void } | undefined;
  const memoryPanel = new BotMemoryPanel({ navigate: id => navigate(id) });
  let artifactSource: { conversationId: string; artifact: string } | undefined;
  const library = new BotArtifactLibrary({ navigate: (conversationId, artifact) => {
    artifactSource = { conversationId, artifact };
    if (state?.activeId === conversationId) revealArtifact(); else navigate(conversationId);
  } });
  function revealArtifact() {
    if (!artifactSource || state?.activeId !== artifactSource.conversationId) return;
    const card = transcript.querySelector<HTMLElement>(`[data-bot-artifact="${artifactSource.artifact}"]`);
    if (card) {
      const previous = card.closest<HTMLDetailsElement>('details.conversation-segment');
      if (previous) previous.open = true;
      artifactSource = undefined; followingLatest = false;
      card.scrollIntoView({ block: 'center' }); card.focus({ preventScroll: true });
    }
  }
  const dialogs = new ConversationTools({
    path: target => post({ type: 'open-path', ...target, path: resolveSessionPath(target.path) }), checkPaths: checkSessionOutputPaths,
    browser: url => post({ type: 'open-url', url }),
    copyText: vscode.copyText, embeddedConversation: !!embeddedConversation,
    account: () => post({ type: 'open-account' }),
    configurations: configurationPanel,
    artifacts: { available: () => !!state?.botArtifacts && !hostHistory() && !embeddedConversation, open: () => library.open() },
    memory: { available: () => !!state?.botMemory && state.botMemory !== 'unsupported' && !embeddedConversation, open: () => memoryPanel.open() },
    settings: { available: () => !!state?.botSettings && !!vscode.requestBotSettings && !hostHistory() && !embeddedConversation, open: () => {
      if (!state || !vscode.requestBotSettings) return;
      if (!navigationReady()) { showError(t('Bot settings are unavailable.')); return; }
      const session = state.activeId, request = vscode.requestBotSettings;
      const identity = t(state.botArtifactScope?.instance ? 'Bot instance: {0}' : 'Original Bot: {0}', state.botArtifactScope?.label ?? state.project.name);
      const viewReadOnly = readOnly();
      const close = openBotSettings({ identity, conversation: currentSession()?.title || session, readOnly: viewReadOnly,
        upgrade: state.botSettings === 'upgrade' || !!currentSession()?.agentOwnerId && !state.botSettingsChildren,
        request: (collection, input) => request(session, collection, input),
        onClose: () => { if (settingsDialog?.close === close) settingsDialog = undefined; } });
      settingsDialog = { session, readOnly: viewReadOnly, close };
    } },
    credentials: { available: () => !!state?.botCredentials && !hostHistory() && !embeddedConversation, open: () => post({ type: 'bot-credentials-manage' }) },
    skills: { load: (requestId, skillId) => post({ type: 'project-skills', requestId, skillId, entrypointId: entrypoint.value || undefined }) },
    tools: () => ({ parameters: currentParameters(), policies: currentSession()?.toolPermissionPolicies ?? {}, readOnly: readOnly(),
      changed: policies => post({ type: 'tool-policy', entrypointId: entrypoint.value, policies }) }),
    usage: { available: () => !!state?.account?.aiConfigured && !!state.project.requiresLogin,
      load: requestId => post({ type: 'usage', requestId }) },
  });
  const contentSearch = new ContentSearch(transcript, () => { followingLatest = false; });
  const currentParameters = () => projectParameters(state!.project, entrypoint.value || undefined);
  const values = (): ParamValues => paramValues[formKey] ??= {};
  const parametersLoading = (): boolean => resolving && !parametersReady;
  const hasComposerInput = (): boolean => !!textarea.value.trim() || draftFiles.length > 0 || draftReferences.length > 0;
  const canQueue = (): boolean => state?.project.conversation?.inputQueue?.enabled === true && (!state.project.conversation.durable?.enabled || values().plan !== 'true');
  const composerCanStop = (): boolean => !!state?.running && state.conversationUi?.presentation !== 'composer'
    && (!connectionAvailable || !canQueue() || !hasComposerInput());
  const hideComposer = (): boolean => hostHistory() || state?.project.projectType === 'bot' && state.project.conversation?.userInput?.hideComposer !== false
    && !!currentSession()?.messages.some(message => message.pendingInput);
  const pendingSend = (): boolean => !!state && submissions.busy(state.project.uri, state.activeId);
  const creatingWorktree = (): boolean => !!state && submissions.list().some(entry => entry.projectUri === state!.project.uri
    && entry.sessionId === state!.activeId && entry.gitStart && entry.phase !== 'failed');
  const sendBlocked = (): boolean => submitting || git.switching || creatingWorktree() || pendingSend() && !canQueue();
  const busy = (): boolean => readOnly() || sendBlocked() || hideComposer() || (!!state?.running || !!currentSession()?.messages.some((message) => message.pendingInput)) && !canQueue();
  // Background draft saves keep the current server target available.
  const navigationReady = (): boolean => !!state && !navigationNeeded
    && (!navigationRequest || navigationRequest.activeId === state.activeId)
    && !localSessions.has(state.activeId) && state.activeId === serverSessionId;
  const fileMenu = new ConversationFileMenu(document.querySelector<HTMLButtonElement>('#attach')!, kind => {
    if (!state || !advertisedDropTarget || uploading) return;
    const requestId = crypto.randomUUID();
    pendingDrops.set(requestId, undefined); uploading++; updateControls();
    post({ type: 'select-paths', kind, target: dropScope(), requestId });
  });
  const stopFeedback = document.createElement('div'); stopFeedback.id = 'stop-feedback'; stopFeedback.hidden = true;
  const draftFeedback = document.createElement('div');
  draftFeedback.className = 'stop-feedback'; draftFeedback.setAttribute('role', 'status'); draftFeedback.hidden = true;
  draftFeedback.textContent = t('This draft is still in this tab. Retrying the save…');
  document.querySelector('.composer-area')!.prepend(stopFeedback, draftFeedback);
  const commandNeedsQueue = () => !!state?.running || !!currentSession()?.queuedInputs?.length;
  const commandDisabled = () => !connectionAvailable || !navigationReady() || submitting || git.switching || pendingSend() || uploading > 0
    || !!editingQueueId || !!currentSession()?.messages.some(message => message.pendingInput)
    || commandNeedsQueue() && !canQueue();
  function runConversationCommand(command: string): boolean {
    if (!state || busy() || parametersLoading() || commandDisabled()) return false;
    const session = currentSession();
    if (session && !session.messages.length && !session.workdir && state.project.conversation?.folderSelection?.enabled === true) {
      setRememberedWorkdir(state.project, selectedWorkdir ?? null);
      persist();
    }
    clearTimeout(draftTimer); saveDraft(); submitting = true;
    post({ type: 'command', command, requestId: crypto.randomUUID(), params: structuredClone(values()),
      entrypointId: entrypoint.value, workdir: selectedWorkdir, ...(git.start && { gitStart: git.start }) });
    updateControls();
    return true;
  }
  const parameterActions = new ParameterActions(document.querySelector('#parameter-actions')!, {
    current: () => ({ values: values(), states: paramStates, disabled: busy(), loading: parametersLoading(), modelConfigurationRequired: configurationPanel.needsAgentModels() }),
    conversation: () => state?.project.projectType === 'bot' ? currentSession() : undefined,
    compaction: () => {
      const command = state?.project.conversation?.commands?.find(compactionCommand);
      const action = { disabled: busy() || parametersLoading() || commandDisabled(), queued: commandNeedsQueue() };
      if (command) return { ...action, run: () => runConversationCommand(command.command) };
      // An Agent without a slash command can use the same scoped control as Trace.
      // Embedded views only accept declared commands for compaction.
      const session = currentSession(), agent = session?.agent;
      if (!agent || embeddedConversation || !state?.project.conversation?.durable?.enabled) return;
      return { ...action, run: () => {
        const requestId = crypto.randomUUID();
        post({ type: 'agent-command', requestId, agentOwner: agent.ownerId,
          command: { type: 'compact', requestId, targetId: session.agentConversationId ?? agent.conversationId } });
      } };
    },
    fieldRoot: (name) => fields.get(name)!.root,
    onChange: (name, value) => setFieldValue(name, value),
    projectModel: id => configurationPanel.projectModel(id),
    onConfigureModel: () => currentParameters().fields.some(field => field.userSetting?.key === 'agent.model') ? vscode.postMessage({ type: 'open-user-setting', key: 'agent.model' }) : configurationPanel.openAgentModels(),
    onOpenUserSetting: key => vscode.postMessage({ type: 'open-user-setting', key }),
    onReset: (names) => {
      const declared: string[] = [];
      for (const name of names) {
        markParameterEdited(name);
        if (name === 'contextWindow' && !fields.has(name)) {
          values()[name] = '';
          continue;
        }
        const field = fields.get(name)?.field;
        if (!field) continue;
        declared.push(name);
        values()[name] = projectParamValue(field);
      }
      persist(); updateFields();
      if (declared.length) requestParams({ kind: 'param', paramName: declared[0] });
    },
  });
  const conversationComposer = new ConversationComposer(textarea, document.querySelector('#slash-menu')!, document.querySelector('#composer-footer')!, {
    current: () => state ? { scope: formKey, enabled: state.project.projectType === 'bot', parameters: currentParameters(),
      values: values(), states: paramStates, footer: state.project.conversation?.footer,
      // A queued summary is stored as its prompt. Saving it must replace that
      // row, even when Enter would normally select a matching slash command.
      commands: editingQueueId && compactionInput({ text: textarea.value, attachments: draftFiles, references: draftReferences })
        ? undefined : state.project.conversation?.commands,
      refresh: fields.size && currentParameters().paramResolver?.enabled ? {
        disabled: resolving || state.running || !connectionAvailable || !navigationReady(),
        retry: parameterError.hasError, run: () => requestParams({ kind: 'init' }, true),
      } : undefined,
      commandDisabled: commandDisabled() || draftReferences.length > 0, queueOnly: commandNeedsQueue(),
      disabled: busy(), loading: parametersLoading() } : undefined,
    onChange: (name, value) => setFieldValue(name, value),
    onCommand: runConversationCommand,
  });
  const conversationMentions = new ConversationMentions(textarea, {
    current: () => state ? { scope: JSON.stringify([formKey, state.serverInstanceId, activeSessionWorkdir() ?? '']), project: state.project,
      enabled: state.project.projectType === 'bot', disabled: readOnly() || busy(), groups: state.conversationUi?.mentions } : undefined,
    load: (type, requestId, query) => state && vscode.postMessage({ type, requestId, query,
      projectUri: state.project.uri, sessionId: state.activeId, entrypointId: entrypoint.value || undefined,
      ...(type === 'project-mention-files' && selectedWorkdir ? { workdir: selectedWorkdir } : {}) }),
  });

  if (embeddedConversation) {
    let scheduled = false, previous = '';
    const report = () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        const composer = document.querySelector<HTMLElement>('.composer-area')!, menu = document.querySelector<HTMLElement>('#mention-menu');
        if (!composer || !textarea.isConnected) return;
        const inputHeight = Math.max(0, (parseFloat(textarea.style.height) || 0) - textarea.getBoundingClientRect().height);
        const height = promptDock.hidden ? composer.getBoundingClientRect().height + inputHeight : promptDock.scrollHeight;
        const value = { type: 'view-layout', composerHeight: Math.max(40, Math.ceil(height)),
          menuHeight: menu && !menu.hidden ? Math.min(360, menu.scrollHeight + 16) : 0 };
        const signature = JSON.stringify(value);
        if (signature !== previous) { previous = signature; vscode.postMessage(value); }
      });
    };
    new ResizeObserver(report).observe(document.querySelector('.composer-area')!);
    new ResizeObserver(report).observe(promptDock);
    new MutationObserver(report).observe(document.querySelector('#mention-menu')!, { attributes: true, attributeFilter: ['hidden'], childList: true });
  }

  function showMenu(open: boolean): void {
    sessionMenu.close();
    if (launchpad) open = false;
    panelOpen = open;
    app.classList.toggle('menu-open', open);
    const toggle = document.querySelector<HTMLButtonElement>('#menu-toggle')!;
    toggle.hidden = open || launchpad;
    toggle.setAttribute('aria-expanded', String(open));
    document.querySelector('#menu-label')!.textContent = narrow.matches ? t("Chat") : t("Conversations");
    closeHistory();
    renderHistory(true);
    persist();
  }
  const dismissNarrowMenu = narrowMenuDismiss(narrow, () => panelOpen && !dialogs.open, () => showMenu(false));
  showMenu(panelOpen);
  narrow.addEventListener('change', () => showMenu(panelOpen));

  function sizeComposer(): void {
    if (!textarea.value) {
      textarea.style.height = '';
      return;
    }
    textarea.style.height = 'auto';
    if (textarea.scrollHeight > 0) {
      textarea.style.height = `${Math.min(240, textarea.scrollHeight)}px`;
    }
  }

  function parameterSignature(): string {
    const parameters = currentParameters();
    return JSON.stringify([formKey, state?.serverInstanceId, state?.authenticationRevision, state?.parameterRevision,
      parameters, parameters.fields.map(field => [field.name, values()[field.name]]),
      parameters.fields.some(field => field.resolveOnInput) ? conversationMentions.text() : undefined]);
  }

  function cancelParameterRequest(): void {
    ++requestId;
    clearTimeout(inputTimer); inputTimer = undefined;
    clearTimeout(parameterRequest?.timer); parameterRequest = undefined;
    resolving = false;
  }
  window.addEventListener('pagehide', cancelParameterRequest);

  function scheduleParams(trigger: ParamRequest['trigger'], delay: number): void {
    clearTimeout(inputTimer);
    pendingParameterTrigger = trigger;
    inputTimer = setTimeout(() => { inputTimer = undefined; requestParams(trigger); }, delay);
  }

  function requestParams(trigger: ParamRequest['trigger'], force = false): void {
    clearTimeout(inputTimer); inputTimer = undefined;
    if (!state || hostHistory() || !fields.size || !currentParameters().paramResolver?.enabled) { paramsNeedInit = false; return; }
    if (!connectionAvailable || busy() || state.running || composing || !navigationReady()) { paramsNeedInit = true; pendingParameterTrigger = trigger; return; }
    const signature = parameterSignature();
    const cached = parameterCache.get(formKey);
    if (!force && cached?.signature === signature) {
      if (parameterRequest && parameterRequest.signature !== signature) { cancelParameterRequest(); }
      paramsNeedInit = false; pendingParameterTrigger = undefined;
      paramStates = structuredClone(cached.states); parametersReady = true; parameterOptionsStale = false;
      updateFields(); return;
    }
    // A worker is expensive to start. Keep one request in flight and resolve
    // only the latest edit when it finishes; stale replies never change drafts.
    if (parameterRequest) {
      if (parameterRequest.signature !== signature) { paramsNeedInit = true; pendingParameterTrigger = trigger; }
      return;
    }
    pendingParameterTrigger = undefined;
    paramsNeedInit = false;
    resolving = true;
    parameterError.show();
    const id = ++requestId;
    const fail = (error: string): void => { window.dispatchEvent(new MessageEvent('message', { data: {
      type: 'params', projectUri: state?.project.uri, sessionId: state?.activeId, requestId: id, error,
    } })); };
    parameterRequest = { id, signature, manual: force, timer: setTimeout(() => fail(t('Parameter loading timed out. Retry or send the message to validate parameters.')), 40_000) };
    updateControls();
    try {
      void Promise.resolve(vscode.postMessage({ type: 'resolve', projectUri: state.project.uri, sessionId: state.activeId,
        requestId: id, entrypointId: entrypoint.value, params: structuredClone(values()), draftText: conversationMentions.text(), trigger }))
        .then(delivered => { if (delivered === false) fail(t('Cannot load parameters. Retry or send the message to validate parameters.')); }, error => fail(String(error?.message ?? error)));
    } catch (error) { fail(String((error as Error).message)); }
  }

  function createField(field: Field): FieldView {
    const root = document.createElement('div');
    root.className = `param-field${field.type === 'boolean' ? ' boolean-field' : ''}`;
    root.dataset.param = field.name;
    const label = document.createElement('label');
    label.htmlFor = `param-${field.name}`;
    label.className = 'field-label';
    label.innerHTML = `<span>${escape(field.label || field.name)}</span>${field.required ? '<span class="required" aria-hidden="true">*</span>' : ''}${field.description ? icon('info') : ''}`;
    if (field.description) { label.title = field.description; }
    root.append(label);
    const controls: FieldView['controls'] = [];
    if (field.userSetting?.mode === 'fixed') {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'user-setting-field';
      button.id = `param-${field.name}`;
      button.textContent = field.options?.find(option => option.value === projectParamEffectiveValue(field))?.label ?? String(projectParamEffectiveValue(field));
      button.title = t('Change in user settings');
      button.addEventListener('click', () => vscode.postMessage({ type: 'open-user-setting', key: field.userSetting!.key })); root.append(button);
    } else if (field.control === 'radio' || field.control === 'checkboxes') {
      const choices = document.createElement('div');
      choices.className = 'field-choices';
      root.append(choices);
    } else {
      let control: FieldView['controls'][number];
      if (field.type === 'file' || field.control === 'audio') {
        control = document.createElement('input'); control.type = 'hidden';
        const summary = document.createElement('span'); summary.className = 'param-file-summary'; root.append(summary);
        const choose = iconButton(field.control === 'audio' ? 'mic' : 'attach', t("Choose files"), () => post({ type: 'attach', paramName: field.name, entrypointId: entrypoint.value, ...fileSelectionOptions(field) }));
        choose.classList.add('param-file-button'); root.append(choose);
      } else if (field.control === 'select' || field.options !== undefined) {
        control = document.createElement('select');
        control.multiple = !!field.multiple;
      } else if (field.control === 'textarea') {
        control = document.createElement('textarea');
        control.rows = 3;
      } else {
        control = document.createElement('input');
        control.type = field.type === 'boolean' ? 'checkbox' : field.type === 'number' ? 'number'
          : field.control === 'datetime' ? 'datetime-local' : ['date', 'time'].includes(field.control ?? '') ? field.control!
          : /key|token|secret/i.test(field.name) ? 'password' : 'text';
        if (control.type === 'number') { control.step = 'any'; }
        if (control.type === 'checkbox') { control.setAttribute('role', 'switch'); }
      }
      control.id = `param-${field.name}`;
      control.name = field.name;
      control.classList.add('field-control');
      // Required booleans describe a supplied true/false value, not a checked box.
      control.required = !!field.required && field.type !== 'boolean';
      control.addEventListener('change', () => changeField(field.name));
      if (control instanceof HTMLTextAreaElement || control instanceof HTMLInputElement && !['checkbox', 'hidden'].includes(control.type)) {
        control.addEventListener('input', () => {
          markParameterEdited(field.name);
          values()[field.name] = control.value;
          persist();
          scheduleParams({ kind: 'param', paramName: field.name }, 200);
        });
      }
      root.append(control instanceof HTMLInputElement && field.control === 'range' && field.range ? rangeField(control, field) : control);
      controls.push(control);
    }
    const description = document.createElement('div');
    description.className = 'option-description';
    description.hidden = true;
    root.append(description);
    return { field, root, controls, description };
  }

  function renderParameters(): void {
    const project = state!.project;
    const parameters = currentParameters();
    cancelParameterRequest();
    renderedParameterDefinition = JSON.stringify(parameters);
    formKey = `${project.uri}:${state!.activeId}:${entrypoint.value}`;
    const serverValues = state!.parameterValues?.[entrypoint.value] ?? {};
    const revisions = currentSession()?.parameterRevisions?.[entrypoint.value] ?? {};
    paramStates = {};
    parameterOptionsStale = false;
    parametersReady = !parameters.paramResolver?.enabled;
    authenticationRequired = false;
    paramsNeedInit = parameters.fields.length > 0;
    fields.clear();
    const container = document.querySelector<HTMLDivElement>('#main-fields')!;
    container.replaceChildren();
    for (const field of parameters.fields) {
      // Local edits belong to a conversation and entrypoint. Only a newly
      // accepted input effect can replace them, including while it was hidden.
      const edited = Object.hasOwn(editedParams(), field.name);
      const effectChanged = edited && editedParams()[field.name] !== (revisions[field.name] ?? null);
      if (effectChanged) { delete editedParams()[field.name]; }
      if ((!edited || effectChanged) && (state!.parameterValues?.[entrypoint.value] !== undefined || effectChanged || revisions[field.name] !== undefined)) {
        values()[field.name] = projectParamValue(field, serverValues[field.name]);
      }
      values()[field.name] = projectParamValue(field, values()[field.name] ?? field.defaultValue ?? (field.type === 'boolean' ? 'false' : ''));
      fields.set(field.name, createField(field));
      if (project.projectType !== 'bot' && (field.panel === undefined || field.panel === 'main')) { container.append(fields.get(field.name)!.root); }
    }
    if (!fields.has('contextWindow') && !Object.hasOwn(editedParams(), 'contextWindow') && state!.parameterValues?.[entrypoint.value] !== undefined) {
      values().contextWindow = typeof serverValues.contextWindow === 'string' ? serverValues.contextWindow : '';
    }
    const cached = parameterCache.get(formKey);
    if (cached?.signature === parameterSignature()) { paramStates = structuredClone(cached.states); parametersReady = true; }
    parameterActions.render(parameters);
    parameterError.show();
    updateFields();
    persist();
    requestParams({ kind: 'init' });
  }

  function changeField(name: string): void {
    const view = fields.get(name)!;
    const control = view.controls[0];
    if (view.field.control === 'checkboxes') { values()[name] = view.controls.filter((entry) => entry instanceof HTMLInputElement && entry.checked).map((entry) => entry.value); }
    else if (view.field.control === 'radio') { values()[name] = view.controls.find((entry) => entry instanceof HTMLInputElement && entry.checked)?.value ?? ''; }
    else if (control instanceof HTMLInputElement && control.type === 'checkbox') { values()[name] = String(control.checked); }
    else if (control instanceof HTMLSelectElement && control.multiple) { values()[name] = Array.from(control.selectedOptions, (option) => option.value); }
    else { values()[name] = control.value; }
    setFieldValue(name, values()[name]);
  }

  function setFieldValue(name: string, value: ParamValue): void {
    markParameterEdited(name);
    values()[name] = value;
    persist(); updateFields();
    if (fields.has(name)) requestParams({ kind: 'param', paramName: name });
  }

  function updateFields(): void {
    // During a run the resolver is paused. The host snapshot contains only
    // model ids here, including the admin's current Persistent opt-outs.
    const model = fields.get('model')?.field;
    if (model?.userPersistentModels && (state?.running || !parametersReady || !currentParameters().paramResolver?.enabled)) {
      const selected = projectParamEffectiveValue(model, values().model);
      const visible = typeof selected === 'string' && model.userPersistentModels.includes(selected);
      const effort = paramStates.effort;
      paramStates.effort = { ...effort, options: { ...effort?.options, persistent: { ...effort?.options?.persistent, visible } } };
      if (!visible && values().effort === 'persistent') values().effort = 'high';
    }
    if (!fields.has('contextWindow') && typeof values().contextWindow === 'string' && values().contextWindow !== '') {
      const context = modelContextWindowState(currentParameters().fields, values());
      if (context.explicitWindow === undefined) values().contextWindow = '';
    }
    for (const [name, view] of fields) {
      const patch = paramStates[name];
      view.root.hidden = patch?.visible === false;
      if (view.field.userSetting?.mode === 'fixed') { continue; }
      const options = projectParamOptions(view.field, patch);
      const visibleOptions = options.filter((option) => patch?.options?.[option.value]?.visible !== false);
      const signature = JSON.stringify([visibleOptions, patch?.options]);
      const control = view.controls[0];
      if (signature !== view.optionsSignature) {
        view.optionsSignature = signature;
        if (control instanceof HTMLSelectElement) {
          control.replaceChildren();
          if (!control.multiple) { control.append(new Option(visibleOptions.length ? t("Select...") : t("No available options"), '')); }
          for (const option of visibleOptions) {
            const entry = new Option(localizeParameterOptionLabel(view.field, option), option.value);
            entry.disabled = patch?.options?.[option.value]?.disabled === true;
            entry.title = localizeParameterOptionDescription(view.field, option) || '';
            control.append(entry);
          }
        } else if (view.field.control === 'radio' || view.field.control === 'checkboxes') {
          const choices = view.root.querySelector<HTMLDivElement>('.field-choices')!;
          choices.replaceChildren();
          view.controls = visibleOptions.map((option, index) => {
            const label = document.createElement('label');
            const input = document.createElement('input');
            input.id = index === 0 ? `param-${name}` : `param-${name}-${index}`;
            input.name = name;
            input.type = view.field.control === 'radio' ? 'radio' : 'checkbox';
            input.value = option.value;
            input.className = 'field-control';
            input.addEventListener('change', () => changeField(name));
            label.append(input, document.createTextNode(localizeParameterOptionLabel(view.field, option)));
            label.title = localizeParameterOptionDescription(view.field, option) || '';
            choices.append(label);
            return input;
          });
        }
      }
      let value = values()[name];
      if (view.field.type === 'file' || view.field.control === 'audio') {
        try { view.root.querySelector('.param-file-summary')!.textContent = (JSON.parse(String(value || '[]')) as { name: string }[]).map((file) => file.name).join(', '); }
        catch { view.root.querySelector('.param-file-summary')!.textContent = ''; }
      }
      // Dynamic selects start with an empty catalog; keep restored values for the initial resolver.
      if (!parameterOptionsStale && (patch?.resolvedOptions !== undefined || !currentParameters().paramResolver?.enabled || (view.field.options?.length ?? 0) > 0)) {
        if (view.field.options !== undefined || ['select', 'radio', 'checkboxes'].includes(view.field.control ?? '')) {
          const allowed = new Set(visibleOptions.filter((option) => !patch?.options?.[option.value]?.disabled).map((option) => option.value));
          value = values()[name] = Array.isArray(value) ? value.filter((entry) => allowed.has(entry)) : value && !allowed.has(value) ? '' : value;
        }
      }
      value = projectParamEffectiveValue(view.field, value);
      for (const entry of view.controls) {
        if (entry instanceof HTMLInputElement && entry.type === 'checkbox') { entry.checked = view.field.control === 'checkboxes' ? Array.isArray(value) && value.includes(entry.value) : value === 'true'; }
        else if (entry instanceof HTMLInputElement && entry.type === 'radio') { entry.checked = entry.value === value; }
        else if (entry instanceof HTMLSelectElement && entry.multiple) { for (const option of Array.from(entry.options)) { option.selected = Array.isArray(value) && value.includes(option.value); } }
        else if (entry instanceof HTMLInputElement && entry.type === 'range') { updateRangeField(entry, value); }
        else { entry.value = typeof value === 'string' ? value : ''; }
      }
      const selected = visibleOptions.find((option) => option.value === value);
      view.description.textContent = selected?.description ?? '';
      view.description.hidden = !selected?.description;
    }
    const mainFields = document.querySelector<HTMLElement>('#main-fields')!;
    mainFields.hidden = !Array.from(mainFields.children).some((field) => !(field as HTMLElement).hidden);
    updateControls();
  }

  function updateControls(): void {
    if (!state) { return; }
    const conversation = state.project.projectType === 'bot';
    renderFolderSelection();
    const durable = state.project.conversation?.durable?.enabled === true;
    const hidden = hideComposer();
    if (composerArea.hidden !== hidden) {
      composerArea.hidden = hidden;
      if (hidden) {
        paramsNeedInit ||= resolving || inputTimer !== undefined;
        cancelParameterRequest();
      } else { sizeComposer(); }
      syncTranscriptLayout();
    }
    for (const [name, view] of fields) {
      for (const control of view.controls) {
        control.disabled = busy() || paramStates[name]?.disabled === true
          || (view.field.control === 'radio' || view.field.control === 'checkboxes') && paramStates[name]?.options?.[control.value]?.disabled === true;
      }
    }
    const dynamic = currentParameters().paramResolver?.enabled;
    const showLoading = parametersLoading() || !!parameterRequest?.manual;
    document.querySelector<HTMLElement>('#parameter-status')!.hidden = !showLoading || !dynamic;
    document.querySelector('#parameters')!.setAttribute('aria-busy', String(showLoading));
    document.querySelector<HTMLElement>('#parameter-login')!.hidden = document.body.dataset.platform !== 'true' || !authenticationRequired || state.account?.status === 'authenticated';
    parameterActions.update();
    conversationComposer.update();
    conversationMentions.update();
    const hasInput = hasComposerInput();
    const stopping = stopRequests.get(`${state.project.uri}:${state.activeId}`);
    const pendingStop = stopping?.phase === 'pending';
    const activeSession = currentSession();
    const promoting = !!activeSession && queueView.promoting(state.project.uri, activeSession);
    const stop = composerCanStop();
    const pendingPromotion = promoting && !hasInput && !stop;
    updateIcon(sendButton, pendingStop || pendingPromotion ? 'loading' : stop ? 'debug-stop' : sendBlocked() || uploading ? 'loading' : conversation ? 'arrow-up' : 'play');
    sendButton.title = sendButton.ariaLabel = pendingStop ? t("Stopping...") : pendingPromotion ? t("Sending") : stop ? t("Stop") : editingQueueId ? t("Save queued message") : conversation ? t("Send") : t("Run");
    sendButton.setAttribute('aria-busy', String(pendingStop || pendingPromotion));
    sendButton.classList.toggle('stop', stop && !pendingPromotion);
    sendButton.disabled = readOnly() || pendingStop || pendingPromotion || !stop && (!connectionAvailable || !conversation && !navigationReady() || sendBlocked() || !conversation && resolving || uploading > 0 || conversation && !hasInput);
    draftFeedback.hidden = !draftWriter.failed(state.activeId) || !draftUpdates.has(state.activeId);
    stopFeedback.hidden = !stopping || promoting && stopping.phase !== 'failed';
    stopFeedback.className = stopping?.phase === 'failed' ? 'error' : 'stop-feedback';
    stopFeedback.setAttribute('role', stopping?.phase === 'failed' ? 'alert' : 'status');
    stopFeedback.textContent = pendingStop ? t("Stopping...") : stopping?.phase === 'accepted' ? t("Stop request accepted.") : stopping?.error ?? '';
    const invocation = document.querySelector<HTMLElement>('#bot-invocation')!;
    invocation.hidden = !hostHistory();
    invocation.querySelector('span')!.textContent = waitingForLinkedConversation && waitingForLinkedConversation === state.activeId
      ? entryConversation === state.activeId ? t('Conversation no longer exists.') : t('Waiting for Bot conversation') : t('Bot invocation · Read-only');
    accessNotice.hidden = !readOnly() || !oldEngine() && (hostHistory() || state.conversationAccess?.reason === 'pending' || avoidOccupiedOnOpen && (navigationNeeded || !!navigationRequest));
    takeOver.hidden = accessNotice.hidden || !!embeddedConversation || oldEngine() || !state.conversationAccess?.canTakeOver;
    const accessReason = state.conversationAccess?.reason;
    forkAccess.hidden = accessNotice.hidden || !!embeddedConversation || oldEngine() || !state.project.conversation?.durable?.enabled
      || (accessReason !== 'opened' && accessReason !== 'running');
    forkAccess.disabled = !connectionAvailable || !navigationReady();
    forkAccess.textContent = t('Fork conversation');
    const transferring = takeoverRequest?.sessionId === state.activeId;
    takeOver.disabled = !connectionAvailable || !navigationReady() || transferring;
    takeOver.setAttribute('aria-busy', String(transferring));
    takeOver.textContent = t('Continue in this window');
    takeOver.title = t('Makes the other view read-only without stopping the Bot.');
    accessLabel.textContent = oldEngine() ? t('This conversation belongs to a different Bot engine.')
      : !takeOver.hidden ? t('This conversation is open in another window.')
      : t('This conversation is open or running in another window. You can read it here or start a new conversation.');
    textarea.disabled = readOnly() || busy() && !pendingSend();
    entrypoint.disabled = busy() || parametersLoading();
    document.querySelector<HTMLButtonElement>('#new')!.disabled = false;
    dialogs.updatePermissions?.();
    const waiting = currentSession()?.messages.some((message) => message.pendingInput);
    app.dataset.runState = state.running ? 'running' : waiting ? 'waiting' : sendBlocked() ? 'submitting' : 'idle';
    const attach = document.querySelector<HTMLButtonElement>('#attach')!;
    attach.hidden = !conversation || !!embeddedConversation;
    attach.disabled = busy() || uploading > 0 || !navigationReady() || !connectionAvailable;
    if (attach.hidden || attach.disabled) fileMenu.close();
    const dropTarget = conversation && connectionAvailable && navigationReady() && !busy() ? dropScope() : undefined;
    if (dropTarget !== advertisedDropTarget) { advertisedDropTarget = dropTarget; vscode.postMessage({ type: 'drop-target', target: dropTarget }); }
    for (const control of Array.from(document.querySelectorAll<HTMLButtonElement>('.param-file-button'))) { control.disabled = busy() || parametersLoading(); }
    renderQueue();
    if (flushId) reportChat();
  }

  function sessionTime(session: ConversationSession): number {
    return Math.max(session.updatedAt ?? 0, session.createdAt ?? 0, session.messages.at(-1)?.createdAt ?? 0);
  }


  function matchingSessions(query: string): ConversationSession[] {
    return [...(state?.sessions ?? [])].reverse().sort((a, b) => compareHistoryPins(a, b) || sessionTime(b) - sessionTime(a))
      .filter((entry) => !query || entry.title.toLocaleLowerCase().includes(query) || entry.messages.some((message) => message.content.toLocaleLowerCase().includes(query)));
  }

  function renderAllHistory(): void {
    const sessions = histories.visible(matchingSessions(allHistoryQuery), true);
    histories.render(document.querySelector('#all-session-list')!, sessions, state?.activeId);
  }

  function renderHistory(revealActive = false): void {
    if (!state) return;
    const sessions = matchingSessions('');
    updateConversationRunningCount(document.querySelector('#running-count')!, sessions);
    histories.update(state.project, state.account, sessions);
    const visible = histories.visible(sessions);
    histories.sidebar(document.querySelector('#session-list')!, visible, state.activeId, revealActive);
    const all = document.querySelector<HTMLButtonElement>('#all-history')!;
    all.hidden = !narrow.matches || !visible.length;
    all.textContent = t("View all ({0})", visible.length);
    document.querySelector<HTMLElement>('#no-history')!.hidden = visible.length !== 0;
    if (historyPopover.matches(':popover-open')) renderAllHistory();
    if (revealActive && panelOpen) requestAnimationFrame(() => {
      document.querySelector('#session-list .session.active')?.scrollIntoView({ block: 'nearest' });
    });
  }

  function positionHistory(): void {
    if (!historyPopover.matches(':popover-open')) { return; }
    const anchor = document.querySelector('.menu-heading')!.getBoundingClientRect();
    const top = anchor.bottom + 6;
    historyPopover.style.maxHeight = `${Math.max(100, Math.min(520, window.innerHeight - top - 12))}px`;
    historyPopover.style.left = `${Math.max(12, Math.min(anchor.left, window.innerWidth - historyPopover.offsetWidth - 12))}px`;
    historyPopover.style.top = `${Math.max(12, Math.min(top, window.innerHeight - historyPopover.offsetHeight - 12))}px`;
  }

  function closeHistory(restoreFocus = false): void {
    if (historyPopover.contains(sessionMenu.element)) { sessionMenu.close(); }
    if (historyPopover.matches(':popover-open')) { historyPopover.hidePopover(); }
    if (restoreFocus) { historyTrigger?.focus(); }
  }

  function saveDraft(sync = true): void {
    clearTimeout(draftTimer);
    draftTimer = undefined;
    if (!state || submitting || readOnly()) { return; }
    const draft = { text: conversationMentions.text(), attachments: [...draftFiles], ...(draftReferences.length ? { references: [...draftReferences] } : {}), editingQueueId };
    const previous = currentSession()!.draft;
    if (separateDrafts() && draft.text === (previous?.text ?? '') && editingQueueId === previous?.editingQueueId
      && attachmentSignature(draft.attachments) === attachmentSignature(previous?.attachments ?? [])
      && JSON.stringify(draft.references ?? []) === JSON.stringify(previous?.references ?? [])) {
      if (sync) syncNavigation();
      return;
    }
    drafts[`${state.project.uri}:${state.activeId}`] = draft.text;
    currentSession()!.draft = draft;
    draftUpdates.set(state.activeId, { id: state.activeId, create: localSessions.has(state.activeId), draft });
    persist();
    if (sync) { syncNavigation(); }
  }

  function blankSession(id: string): ConversationSession {
    const now = Date.now();
    return { id, engine: state?.project.conversation?.engine, title: t("New conversation"), createdAt: now, updatedAt: now, messages: [], parameterValues: {}, toolPermissionPolicies: {}, queuedInputs: [], draft: { text: '', attachments: [] } };
  }

  function navigate(id?: string, options?: { avoidOccupied?: boolean }): void {
    if (!state) { return; }
    avoidOccupiedOnOpen = options?.avoidOccupied === true && state.project.projectType === 'bot' && !embeddedConversation;
    if (waitingForLinkedConversation && id !== waitingForLinkedConversation) waitingForLinkedConversation = undefined;
    agentNavigation = undefined;
    saveDraft(false);
    let session = id ? state.sessions.find(entry => entry.id === id) : undefined;
    if (!session && id) { return; }
    if (avoidOccupiedOnOpen && session && session.id === state.activeId
      && state.conversationAccess?.readOnly === true
      && (state.conversationAccess.reason === 'opened' || state.conversationAccess.reason === 'running')) {
      avoidOccupiedOnOpen = false;
      session = undefined;
    }
    if (!session) {
      avoidOccupiedOnOpen = false;
      session = blankSession(crypto.randomUUID());
      localSessions.set(session.id, session);
      draftUpdates.set(session.id, { id: session.id, create: true, draft: session.draft! });
    }
    preferredSessionId = session.id;
    // Fence an earlier selection even when a quick A → B → A returns to the
    // server's last confirmed ID. Creation receipts still own their new IDs.
    const supersede = separateDrafts() && !!navigationRequest && !navigationRequest.updates.length && navigationRequest.activeId !== session.id;
    if (supersede) navigationRequest = undefined;
    navigationNeeded = supersede || session.id !== serverSessionId || localSessions.has(session.id);
    render({ ...state, sessions: state.sessions.some(entry => entry.id === session.id) ? state.sessions : [...state.sessions, session],
      activeId: session.id, running: sessionRunning(session), parameterValues: session.parameterValues ?? {},
      conversationAccess: session.id === state.activeId ? state.conversationAccess : undefined }, false);
    persist(); syncNavigation(); reportChat(true);
  }

  function syncNavigation(): void {
    if (!state || !navigator.onLine || !connectionAvailable) return;
    const separate = separateDrafts();
    if (separate) {
      const projectUri = state.project.uri;
      for (const update of draftUpdates.values()) {
        if (readOnlyDrafts.has(update.id) || update.id === state.activeId && draftTimer !== undefined) continue;
        // A tab created offline may already be in the background on reconnect.
        // Save it under its original ID without selecting it or replaying a send.
        const create = localSessions.has(update.id);
        if (create && (update.id === state.activeId || navigationRequest?.activeId === update.id)) continue;
        draftWriter.send(update, requestId => vscode.postMessage({ type: 'conversation-draft', projectUri, sessionId: update.id,
          requestId, draft: update.draft, ...(create && { create: true }) }));
      }
      if (localSessions.has(state.activeId) && draftWriter.pending(state.activeId)) return;
    }
    if (waitingForLinkedConversation && waitingForLinkedConversation === state.activeId || navigationRequest) return;
    const updates = [...draftUpdates.values()].filter(update => !readOnlyDrafts.has(update.id)
      && (!separate || update.id === state!.activeId && localSessions.has(update.id)));
    if (!navigationNeeded && (!updates.length || draftTimer !== undefined)) return;
    navigationRequest = { requestId: ++navigationSequence, activeId: state.activeId, updates, refreshParameters: !navigationReady() };
    vscode.postMessage({ type: 'navigate', projectUri: state.project.uri, id: navigationRequest.activeId, requestId: navigationRequest.requestId,
      ...(separate && !updates.length && { selectionOnly: true }), deferConflictingDrafts: true, updates: navigationRequest.updates });
    updateControls(); updateMessageRetries();
  }

  let flushId: string | undefined;
  let notified = '';
  function reportChat(rendered = false): void {
    if (!launchpad || !state || avoidOccupiedOnOpen || waitingForLinkedConversation) return;
    // A rendered selection and a durable flush are different receipts. A pending
    // write, unavailable writer or slow send must never veto a cached selection.
    const ready = navigationReady() && !navigationRequest && state.conversationAccess?.reason !== 'pending';
    if (!ready && !rendered && !selectionRequestId) return;
    const session = currentSession();
    if (!session) return;
    const unsaved = !!draftUpdates.size || !!uploading || submitting || submissions.list().some(item =>
      item.projectUri === state!.project.uri && item.phase !== 'failed');
    const flushed = flushId && ready && !unsaved ? flushId : undefined;
    // A draft receipt does not mean the turn has finished. The activity lease can lag this page.
    const status = conversationHistoryStatus(session);
    const busy = historyBusy(status);
    // A launchpad menu may pin a different conversation without selecting it.
    const pins = state.sessions.filter(historyItemPinned).map(item => [item.id, item.pinnedAt]);
    let gitTurn: string | undefined;
    if (state.botGit && !hostHistory() && !oldEngine()) {
      for (let i = session.messages.length - 1; i >= 0; --i) {
        const row = session.messages[i];
        if (row.role === 'assistant' && row.gitReview?.files.length) { gitTurn = row.id; break; }
      }
    }
    const signature = JSON.stringify([session.id, session.title, pins, session.origin, state.sessions.length, status, selectionRequestId, unsaved, gitTurn]);
    if (notified === signature && !flushed) return;
    if (flushed) flushId = undefined;
    notified = signature;
    window.parent.postMessage({ type: 'workflow-bot-chat', version: 1, id: session.id, busy, flushed,
      ...(gitTurn && { gitTurn }), ...(selectionRequestId && { selectionRequestId }), ...(unsaved && { unsaved: true }) }, '*');
  }

  function dispatchSubmissions(): void {
    if (!state || !connectionAvailable) return;
    let changed = false;
    for (const entry of submissions.list()) {
      if (entry.projectUri !== state.project.uri || entry.phase !== 'pending' || localSessions.has(entry.sessionId) || readOnlyDrafts.has(entry.sessionId)
        || !state.sessions.some(session => session.id === entry.sessionId && session.origin !== 'host')) continue;
      entry.phase = 'sending'; changed = true;
      const { input } = entry;
      vscode.postMessage({ type: 'send', projectUri: entry.projectUri, sessionId: entry.sessionId, requestId: input.id,
        mode: entry.mode ?? 'followUp', text: input.text, params: input.params, entrypointId: input.entrypointId, attachments: input.attachments, ...(input.references?.length ? { references: input.references } : {}),
        workdir: input.workdir, ...(entry.gitStart && { gitStart: entry.gitStart }), preserveDraft: true, editingQueueId: entry.replacesId });
    }
    if (changed) persist();
  }

  function mergeNavigation(next: State): State {
    if (state?.project.uri !== next.project.uri) {
      preferredSessionId = undefined; navigationRequest = undefined; navigationNeeded = false;
      localSessions.clear(); draftUpdates.clear(); readOnlyDrafts.clear(); draftWriter.reset(); selectionRevision = 0;
      if (saved.navigation?.projectUri === next.project.uri) {
        // An explicit Studio target wins over the last page selection, but
        // the page still owns all unacknowledged edits from the previous visit.
        preferredSessionId = launchpad && initialConversation && linkedConversation ? initialConversation : saved.navigation.activeId;
        for (const update of saved.navigation.updates ?? []) {
          if (typeof update.id !== 'string' || typeof update.draft?.text !== 'string' || !Array.isArray(update.draft.attachments)) { continue; }
          draftUpdates.set(update.id, update);
          if (update.create) { localSessions.set(update.id, { ...blankSession(update.id), draft: update.draft }); }
        }
        saved.navigation = undefined;
      } else if (initialConversation && !waitingForLinkedConversation) {
        const remembered = resumeConversation && next.sessions.find(session => session.id === resumeConversation);
        preferredSessionId = remembered ? remembered.id : initialConversation;
        if (createInitialConversation && !remembered && !next.sessions.some(session => session.id === initialConversation)) {
          const session = blankSession(initialConversation);
          localSessions.set(session.id, session);
          draftUpdates.set(session.id, { id: session.id, create: true, draft: session.draft! });
        }
      }
      initialConversation = undefined;
    }
    if (next.serverInstanceId !== state?.serverInstanceId) selectionRevision = 0;
    if ((next.stateRevision ?? Infinity) < selectionRevision && state) {
      next = { ...next, activeId: state.activeId, conversationAccess: state.conversationAccess };
    }
    serverSessionId = next.activeId;
    if (next.conversationAccess?.readOnly === false) readOnlyDrafts.delete(next.activeId);
    else if (next.conversationAccess?.reason && next.conversationAccess.reason !== 'pending') readOnlyDrafts.add(next.activeId);
    const sessions = next.sessions.map(entry => draftUpdates.has(entry.id) ? { ...entry, draft: draftUpdates.get(entry.id)!.draft } : entry);
    for (const entry of localSessions.values()) {
      if (!sessions.some(session => session.id === entry.id)) { sessions.push({ ...entry, draft: draftUpdates.get(entry.id)?.draft ?? entry.draft }); }
    }
    for (const id of draftUpdates.keys()) { if (!sessions.some(entry => entry.id === id)) { draftUpdates.delete(id); } }
    for (const id of readOnlyDrafts) { if (!sessions.some(entry => entry.id === id)) readOnlyDrafts.delete(id); }
    if (waitingForLinkedConversation && next.project.projectType === 'bot') {
      preferredSessionId = waitingForLinkedConversation;
      if (entryConversation === preferredSessionId) {
        const hosted = sessions.findIndex(entry => entry.id === entryConversation && entry.origin === 'host');
        if (hosted >= 0) sessions.splice(hosted,1);
      }
      const existing = sessions.find(entry => entry.id === preferredSessionId);
      if (existing) waitingForLinkedConversation = undefined;
      else sessions.push({ ...blankSession(preferredSessionId), origin: 'host', title: t('Bot conversation') });
    }
    if (preferredSessionId && !sessions.some(entry => entry.id === preferredSessionId)) { preferredSessionId = undefined; }
    const activeId = preferredSessionId ?? next.activeId;
    const current = sessions.find(entry => entry.id === activeId);
    navigationNeeded = activeId !== serverSessionId || localSessions.has(activeId);
    return { ...next, sessions, activeId, running: current ? sessionRunning(current) : false, parameterValues: current?.parameterValues ?? {},
      conversationAccess: activeId === next.activeId ? next.conversationAccess : undefined };
  }

  function updateMessageRetries(): void {
    for (const view of messages.values()) {
      const retry = view.root.querySelector<HTMLButtonElement>('.retry-message');
      if (retry) {
        const submission = submissions.forMessage(view.message);
        retry.hidden = hostHistory() || !connectionAvailable || !!submission && submission.phase !== 'failed';
        retry.disabled = readOnly() || !!state?.running || pendingSend() || !!view.message.pendingInput || !!retryingMessage || !submission && !navigationReady();
      }
    }
  }

  const draftStrip = new DraftAttachments(draftAttachments, {
    card: attachmentCard,
    image: (url, title) => dialogs.image(url, title),
    remove(file) {
      if ('id' in file) draftFiles = draftFiles.filter(entry => entry.id !== file.id);
      else draftReferences = draftReferences.filter(entry => entry.path !== file.path);
      renderDraftAttachments(); saveDraft(); updateControls();
    },
  });

  function renderDraftAttachments(): void {
    if (state) {
      const wasHidden = draftAttachments.hidden;
      draftStrip.update(dropScope(), state.activeId, draftFiles, draftReferences);
      if (draftAttachments.hidden !== wasHidden) sizeComposer();
    }
  }

  function showAttachmentDetails(attachment: AttachmentDetails): void {
    const { name, details, path, downloadId } = attachment;
    dialogs.attachmentDetails(name, details, downloadId ? () => post({ type: 'open-file', id: downloadId }) : undefined, path);
  }

  function openAttachment(attachment: AttachmentDetails): void {
    if (attachment.path && vscode.canOpenAttachments) post({ type: 'open-path', path: attachment.path, attachment: true, attachmentDetails: attachment });
    else showAttachmentDetails(attachment);
  }

  function attachmentCard(file: Attachment | PathReference): HTMLButtonElement {
    if ('id' in file) {
      const path = file.storage === 'local' ? file.path : undefined;
      return fileCard(file.name, path ?? file.name, 'file', attachmentDetails(file), details => openAttachment({ name: file.name, details, path, downloadId: file.id }));
    }
    const details = [file.kind === 'file' ? attachmentDetails(file) : '', file.source === 'workspace-upload' ? t('Uploaded copy') : ''].filter(Boolean).join(' · ');
    return fileCard(file.name, file.path, file.kind, details, () => openAttachment({ name: file.name, details: details || t('Folder'), path: file.path }));
  }

  function attachmentList(container: HTMLElement, attachments: Attachment[], references: PathReference[] = []): void {
    container.replaceChildren(); container.hidden = !attachments.length && !references.length;
    for (const file of attachments) {
      const imageUrl = file.kind === 'image' && file.mimeType.startsWith('image/') ? file.previewUrl : undefined;
      const item = document.createElement('div'); item.className = `attachment${imageUrl ? ' attachment-image' : ' attachment-file'}`;
      if (imageUrl) {
        const preview = document.createElement('button'); preview.type = 'button'; preview.className = 'attachment-preview'; preview.title = t('Image'); preview.ariaLabel = preview.title;
        const image = document.createElement('img'); image.src = imageUrl; image.alt = preview.title; preview.append(image);
        preview.addEventListener('click', () => dialogs.image(imageUrl, preview.title)); item.append(preview);
      } else item.append(attachmentCard(file));
      container.append(item);
    }
    for (const reference of references) {
      const item = document.createElement('div'); item.className = 'attachment attachment-file path-reference'; item.dataset.path = reference.path;
      item.append(attachmentCard(reference));
      container.append(item);
    }
  }

  function attachmentDetails(file: { name: string; size?: number }): string {
    const type = /[^.]\.([a-z0-9]{1,16})$/i.exec(file.name)?.[1].toUpperCase() ?? t('File');
    if (file.size === undefined || !Number.isSafeInteger(file.size) || file.size < 0) return type;
    let size = file.size, unit = 0;
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
    return `${type} · ${size.toLocaleString(locale(), { maximumFractionDigits: 1 })} ${units[unit]}`;
  }

  function fileCard(name: string, path: string, kind: PathReference['kind'], details: string, open: (details: string) => void): HTMLButtonElement {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'path-reference-open';
    const action = kind === 'directory' ? (vscode.canRevealAttachments ? t('Open folder in file manager') : t('File details'))
      : vscode.canOpenAttachments ? t('Open file') : t('File details');
    button.title = `${action}\n${path}${details ? `\n${details}` : ''}`; button.ariaLabel = `${action}: ${path}${details ? `, ${details}` : ''}`;
    const symbol = document.createElement('span'); symbol.className = 'path-reference-icon'; fileIcons.bind(symbol, path, kind);
    symbol.title = kind === 'directory' ? t('Folder') : t('File');
    const label = document.createElement('span'); label.className = 'attachment-file-label';
    const filename = document.createElement('span'); filename.className = 'path-reference-name'; filename.textContent = name; label.append(filename);
    if (details) { const metadata = document.createElement('span'); metadata.className = 'attachment-file-metadata'; metadata.textContent = details; label.append(metadata); }
    button.append(symbol, label);
    button.addEventListener('click', event => {
      const selection = window.getSelection();
      if (event.detail > 0 && selection && !selection.isCollapsed
        && (button.contains(selection.anchorNode) || button.contains(selection.focusNode) || selection.containsNode(button, true))) return;
      open(details);
    });
    return button;
  }

  async function applyFileImport(drop: FileImport, selectedRequestId?: string, nativeClipboardImage = false): Promise<void> {
    if (!state || !selectedRequestId && !advertisedDropTarget) return;
    const scope = dropScope(), projectUri = state.project.uri, sessionId = state.activeId, requestId = selectedRequestId ?? crypto.randomUUID();
    operationError.show();
    if (!selectedRequestId) { pendingDrops.set(requestId, undefined); uploading++; updateControls(); }
    try {
      const resolveLocalFiles = nativeClipboardImage ? undefined : vscode.resolveLocalFiles;
      // Browser drag data can contain a client URI that also happens to exist on the host.
      let paths = drop.pathsOnHost || resolveLocalFiles ? drop.paths : [];
      if (!paths.length && resolveLocalFiles) {
        if (drop.files && drop.files.length > 32) throw new Error('Too many path references.');
        paths = drop.files?.length ? await resolveLocalFiles(drop.files) ?? [] : [];
        if (scope !== dropScope() || !pendingDrops.has(requestId)) return;
        if (!paths.length) throw new Error('Original file path unavailable. Choose the file with the attachment picker.');
      }
      const images = !paths.length && !drop.directories && state.project.conversation?.attachments?.images
        && drop.files?.length && drop.files.every(file => isInlineConversationImage(file.type, file.size)) ? drop.files : undefined;
      if (images && draftFiles.length + images.length > 32) throw new Error('A message can contain up to 32 uploaded attachments.');
      const entries = paths.length ? undefined : await (images ? capturePickedFiles(images) : drop).read();
      if (scope !== dropScope() || !pendingDrops.has(requestId)) return;
      if (!paths.length && !entries?.length) throw new Error(drop.paths.length
        ? 'Select the file or folder to upload it. The browser did not provide its contents.' : 'No files or folders were found in the drop.');
      const data = paths.length ? { type: 'resolve-paths', paths }
        : images ? { type: 'upload', files: images.map((file, index) => ({ name: file.name, mimeType: file.type, data: entries![index].data })) }
        : { type: 'import-drop', entries };
      if (!images && drop.files?.length && !drop.directories) pendingDrops.set(requestId, drop.files);
      vscode.postMessage({ ...data, projectUri, sessionId, requestId });
    } catch (error) {
      if (scope === dropScope() && pendingDrops.delete(requestId)) { uploading = Math.max(0, uploading - 1); showError(t((error as Error).message)); updateControls(); }
    }
  }

  function renderQueue(): void {
    const session = currentSession();
    if (!state || !session) return;
    queueView.update({ projectUri: state.project.uri, project: state.project, session, sessions: state.sessions, durable: state.project.conversation?.durable?.enabled === true,
      ready: !readOnly() && connectionAvailable, canExecute: true,
      pendingIds: new Set(submissions.list().filter(entry => entry.projectUri === state!.project.uri && (entry.phase === 'pending' || entry.phase === 'sending')).map(entry => entry.input.id)) });
  }

  function showError(message: string): void { operationError.show(message); }

  async function copy(text: string, button: HTMLButtonElement): Promise<void> {
    if (await vscode.postMessage({ type: 'copy', text }) === false) { return; }
    button.innerHTML = icon('check');
    button.title = t("Copied");
    setTimeout(() => { button.innerHTML = icon('copy'); button.title = t("Copy"); }, 1600);
  }

  const messageMarkdown: MessageMarkdownOptions = {
    copy, displayText: text => displayMentions(text),
    file: id => post({ type: 'open-file', id }),
    path: target => post({ type: 'open-path', ...target, path: resolveSessionPath(target.path) }),
    checkPaths: checkSessionOutputPaths,
    browser: url => post({ type: 'open-url', url }),
    image: (src, title) => dialogs.image(src, title),
  };

  function createMessage(message: ConversationMessage): MessageView {
    const root = document.createElement('article');
    root.className = `message ${message.role}`;
    root.dataset.messageId = message.id;
    const timestamp = message.createdAt ? new Date(message.createdAt).toLocaleString(locale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    root.innerHTML = `<div class="message-body"><header class="message-header"><span class="message-heading"><span class="message-metadata"></span></span><time class="message-date"${!timestamp ? ' hidden' : ''}>${escape(timestamp)}</time></header><div class="attachments" hidden></div><div class="message-content"></div><div class="message-prompt"></div><div class="message-feedback" hidden><div class="message-error" hidden></div></div><div class="message-actions"><button class="icon-button copy-message" title="${t("Copy message")}" aria-label="${t("Copy message")}">${icon('copy')}</button></div></div>`;
    if (timestamp) { root.querySelector<HTMLTimeElement>('.message-date')!.dateTime = new Date(message.createdAt!).toISOString(); }
    if (message.role === 'user') {
      const bubble = document.createElement('div'); bubble.className = 'message-bubble';
      const attachments = root.querySelector('.attachments')!;
      attachments.before(bubble); bubble.append(attachments, root.querySelector('.message-content')!);
      root.querySelector('.message-actions')!.prepend(root.querySelector('.message-date')!);
    }
    const avatar = iconButton('account', message.role === 'user' ? t("SteamHarness Account") : t("Project information"), () => {
      if (message.role === 'user') { vscode.postMessage({ type: 'login' }); }
      else if (state) { parameterActions.close(); dialogs.projectInfo(state.project); }
    });
    avatar.classList.add('message-avatar', message.role === 'user' ? 'user-avatar' : 'project-avatar');
    avatar.setAttribute('aria-haspopup', 'dialog');
    if (message.role === 'user') { if (document.body.dataset.platform === 'true') root.append(avatar); }
    else { root.querySelector('.message-header')!.prepend(avatar); }
    const view: MessageView = { root, content: root.querySelector('.message-content')!, metadata: root.querySelector('.message-metadata')!, error: root.querySelector('.message-error')!, message,
      avatar, feedback: root.querySelector('.message-feedback')!,
      attachments: root.querySelector('.attachments')!, promptRoot: root.querySelector('.message-prompt')!,
    };
    root.querySelector<HTMLButtonElement>('.copy-message')!.addEventListener('click', (event) => copy(conversationPrompt(view.message.content, view.message.references), event.currentTarget as HTMLButtonElement));
    if (message.role === 'assistant') {
      view.cards = new ConversationMessageCards(event => vscode.postMessage({ type: 'view-message-card-action', ...event }));
      view.content.after(view.cards.root);
      view.configureModel = iconButton('settings-gear', t('Configure model'), () => currentParameters().fields.some(field => field.userSetting?.key === 'agent.model') ? vscode.postMessage({ type: 'open-user-setting', key: 'agent.model' }) : configurationPanel.openAgentModels());
      view.configureModel.append(document.createTextNode(t('Configure model')));
      view.configureModel.className = 'configure-model-message'; view.configureModel.hidden = true;
      view.configureModel.setAttribute('aria-haspopup', 'dialog'); view.configureModel.setAttribute('aria-controls', 'project-information-dialog');
      view.feedback.append(view.configureModel);
      view.output = new ConversationOutput(view.content, {
        ...messageMarkdown,
        entryLinks: !document.body.dataset.remoteViewer && !hostHistory(),
        project: () => state?.project,
        composer: true,
        runningIconOnly: state?.project.projectType === 'bot',
        neutralActivities: state?.project.projectType === 'bot',
        artifact: item => library.card(item, !hostHistory() && !embeddedConversation),
        loadImage: !embeddedConversation && !hostHistory() && state?.project.projectType === 'bot' && !document.body.dataset.remoteViewer ? requestConversationImage : undefined,
        plan: (text) => dialogs.plan(text), downloadPlan: vscode.downloadPlan,
        subagent: (conversationId, ownerId) => post({ type: 'agent-open', conversationId, agentOwner: ownerId, requestId: beginAgentNavigation('open') }),
        resource: (card, action, requestId, bridge) => {
          if (card.entryLink) {
            post({ type: action==='inline' || action==='check' ? 'preview-entry-card' : 'open-entry-card',
              messageId:view.message.id,cardId:card.id,requestId:requestId ?? crypto.randomUUID(),check:action==='check',workbench:action==='project',...(bridge && {bridge}) });
            return;
          }
          if (card.kind === 'run' || card.kind === 'bot') { showError(t('The resource project is unavailable.')); return; }
          post({ type: 'resource', messageId: view.message.id, cardId: card.id, action, requestId });
        },
      });
      view.metadata.after(view.output.processToggle);
      const actions = root.querySelector('.message-actions')!;
      const fork = iconButton('git-branch', t('Fork conversation'), async () => {
        const entryId = view.message.entryId, sessionId = state?.activeId, projectUri = state?.project.uri;
        if (!entryId || readOnly() || !connectionAvailable || !navigationReady()) return;
        const result = await requestAction({
          title: t('Fork from this response?'),
          description: t('Create and open a new conversation with the history up to and including this response. Later messages are not included. The original conversation stays unchanged, so you can explore a different direction in the new one.'),
          confirm: t('Fork'),
        });
        if (result !== undefined && state && state.activeId === sessionId && state.project.uri === projectUri && !readOnly() && connectionAvailable && navigationReady()) {
          const requestId = beginAgentNavigation('fork');
          forkDialog.start({ requestId, projectUri: state.project.uri, sessionId: state.activeId });
          post({ type: 'agent-command', requestId, errorScope: 'fork', command: { type: 'fork', requestId, entryId } });
        }
      });
      fork.classList.add('fork-message'); actions.append(fork);
      const trace = iconButton('history', t("Trace"), () => post({ type: 'trace', messageId: view.message.id, runId: view.message.runId }));
      trace.classList.add('trace-message'); actions.prepend(trace);
      const exportButton = iconButton('export', t("Export run"), () => { exportButton.disabled = true; exportButton.innerHTML = icon('loading'); post({ type: 'export-message', messageId: view.message.id }); });
      const retry = iconButton('refresh', t("Retry"), () => {
        if (hostHistory()) return;
        const submission = submissions.forMessage(view.message);
        if (submission) {
          if (!connectionAvailable || git.switching || pendingSend() || state?.running) return;
          if (currentSession()?.messages.every(row => submissions.local(row))) submission.gitStart = git.retryStart(submission.gitStart);
          submissions.retry(submission.input.id); render(state!, false); persist(); syncNavigation(); dispatchSubmissions(); return;
        }
        if (!connectionAvailable || !navigationReady() || state?.running || retryingMessage || view.message.pendingInput) { return; }
        retryingMessage = view.message.id; updateMessageRetries(); post({ type: 'retry', messageId: view.message.id });
      });
      retry.classList.add('retry-message'); exportButton.classList.add('export-message'); actions.append(retry, exportButton);
    }
    return view;
  }

  function finishMessageExport(messageId: string): void {
    const button = messages.get(messageId)?.root.querySelector<HTMLButtonElement>('.export-message');
    if (button) {
      button.disabled = false;
      button.innerHTML = icon('export');
    }
  }

  function updateMessageMetadata(view: MessageView): void {
    const message = view.message;
    const accessNotice = message.status === 'failed' && document.body.dataset.accountHost === 'true'
      ? projectAccessNotice(message.error, message.report?.result?.error?.metadata?.errCode ?? message.report?.error?.metadata?.errCode) : undefined;
    view.error.classList.toggle('project-access-notice', !!accessNotice);
    const status = message.cancelRequested ? t('Stopping...') : message.status === 'sending' ? t('Sending') : message.pendingInput ? t("Awaiting confirmation") : message.status === 'running' ? activeAgentActivity(message)?.label ?? t("Responding") : message.status === 'aborted' ? t("Stopped") : message.status === 'failed' ? accessNotice ?? t("Failed") : '';
    const seconds = Math.round((message.status === 'running' ? Date.now() - (message.createdAt ?? Date.now()) : message.durationMs ?? 0) / 1000);
    const duration = message.durationMs !== undefined || message.status === 'running' ? t("Duration {0}{1}s", seconds >= 60 ? `${Math.floor(seconds / 60)}m ` : '', seconds % 60) : '';
    const usage = message.tokenUsage?.display ? message.tokenUsage.run : undefined;
    const tokens = usage && (usage.totalTokens ?? (Number(usage.inputTokens ?? 0) + Number(usage.outputTokens ?? 0)));
    const session = currentSession();
    const latest = session?.messages.filter(item => item.role === 'assistant').at(-1);
    const owner = state?.sessions.find(entry => entry.id === session?.agentOwnerId);
    const snapshot = session?.agent ?? owner?.agent;
    const conversationUsage = message.status !== 'interrupted' && (message === latest || !!message.id && message.id === latest?.id)
      && state?.project.tokenUsage?.enabled !== false && state?.project.tokenUsage?.display !== false
      ? snapshot?.contexts?.find(context => context.conversationId === (session?.agentConversationId ?? snapshot.conversationId))?.tokenUsage : undefined;
    view.metadata.textContent = [status, duration, message.model, tokens ? t('Turn total: {0} tokens', Number(tokens).toLocaleString(locale())) : '',
      conversationUsage ? t('Conversation total: {0} tokens', conversationUsage.totalTokens.toLocaleString(locale())) : ''].filter(Boolean).join(' \u00b7 ');
    view.metadata.title = [view.metadata.textContent,
      ...(tokens || conversationUsage ? [t('Totals add up token usage across model calls, including cached input. They do not show current context usage.')] : []),
      ...(usage ? [
      t('Model calls: {0}', usage.calls ?? 0),
      t('Input: {0} tokens', Number(usage.inputTokens ?? 0).toLocaleString(locale())),
      t('Output: {0} tokens', Number(usage.outputTokens ?? 0).toLocaleString(locale())),
      t('Cache read: {0} tokens', Number(usage.cachedInputTokens ?? 0).toLocaleString(locale())),
      t('Cache write: {0} tokens', Number(usage.cacheCreationTokens ?? 0).toLocaleString(locale())),
    ] : []), ...(conversationUsage ? [t('Includes this conversation and its subagents, including failed and stopped attempts.')] : [])].join('\n');
  }

  function updateMessage(view: MessageView, message: ConversationMessage, files: Attachment[], filesSignature: string, cards: readonly KanbanConversationMessageCard[], progress?: ConversationMessage): void {
    if (state && stopRequests.get(`${state.project.uri}:${state.activeId}`)?.phase === 'pending'
      && ['running', 'waiting_for_input'].includes(message.status ?? '')) {
      message = { ...message, cancelRequested: true };
      if (progress) progress = { ...progress, cancelRequested: true };
    }
    view.message = message;
    view.cards?.update(cards);
    if (message.role === 'user') { updateConversationAvatar(view.avatar, state?.account); }
    else { updateProjectAvatar(view.avatar, state!.project); }
    view.root.classList.toggle('streaming', message.status === 'running' || message.status === 'sending');
    view.root.querySelector<HTMLElement>('.message-actions')!.hidden = message.role === 'assistant' && !messageSettled(message);
    for (const action of view.root.querySelectorAll<HTMLButtonElement>('.trace-message, .export-message')) action.hidden = submissions.local(message) || !!embeddedConversation && action.classList.contains('export-message');
    updateMessageMetadata(view);
    if (message.role === 'user' && state!.project.projectType === 'bot') {
      const previous = view.userMarkdown;
      if (!previous || previous.text !== message.content || previous.filesSignature !== filesSignature || previous.mentionSignature !== mentionSignature) {
        renderMessageMarkdown(view.content, message.role, message.content, files, messageMarkdown);
        view.userMarkdown = { text: message.content, filesSignature, mentionSignature };
      }
    } else if (message.role === 'user') {
      view.content.classList.add('plain-output');
      const text = displayMentions(message.content);
      if (view.content.textContent !== text) view.content.textContent = text;
    } else {
      view.output!.setConnected(connectionAvailable);
      view.output!.update(message, state!.project.id, state!.project.entryId, state!.activeId, files, 'local', filesSignature, collapseEnabled, mentionSignature, progress);
    }
    if (message.gitReview && !view.git) {
      view.git = document.createElement('section');
      view.feedback.after(view.git);
    }
    if (view.git) gitReviews.update(view.git, message.id, state?.botGit && !embeddedConversation && !hostHistory()
      && messageSettled(message) && message.status !== 'interrupted' ? message.gitReview : undefined);
    const stopped = message.status === 'aborted' && message.error === t('Stopped');
    const error = stopped || message.status === 'running' || message.status === 'sending' ? undefined : message.error;
    renderRequestError(view.error, error, { failed: message.status === 'failed' });
    const configureModel = !!view.configureModel && !!error && configurationPanel.needsAgentModels() && currentParameters().fields.some(field => field.name === 'model');
    view.feedback.hidden = !error;
    view.feedback.classList.toggle('model-configuration-required', configureModel);
    if (view.configureModel) view.configureModel.hidden = !configureModel;
    view.root.querySelector<HTMLButtonElement>('.copy-message')!.disabled = !message.content && !message.references?.length;
    const fork = view.root.querySelector<HTMLButtonElement>('.fork-message');
    if (fork) { fork.hidden = !!embeddedConversation || readOnly() || !state?.project.conversation?.durable?.enabled || !message.entryId; fork.disabled = !connectionAvailable; }
    const signature = JSON.stringify([message.attachments, message.references]);
    if (signature !== view.extrasSignature) {
      view.extrasSignature = signature; attachmentList(view.attachments, message.attachments ?? [], message.references);
    }
    if (!hostHistory() && message.pendingInput && !message.pendingInput.credentialUse && view.prompt?.request.requestId !== message.pendingInput.requestId) {
      const request = message.pendingInput;
      view.prompt?.root.remove(); view.prompt = new InputPrompt(request, {
        submit: (values) => post({ type: 'resume', messageId: message.id, requestId: request.requestId, values }),
        credential: state?.botCredentials && !embeddedConversation ? () => post({ type: 'bot-credential-input', messageId: message.id, requestId: request.requestId }) : undefined,
        stop: () => post({ type: 'stop' }),
        files: (name) => post({ type: 'attach', messageId: message.id, requestId: message.pendingInput!.requestId, paramName: name, ...fileSelectionOptions(message.pendingInput!.params.find(field => field.name === name)) }),
      });
    } else if (hostHistory() || !message.pendingInput || message.pendingInput.credentialUse) { view.prompt?.root.remove(); view.prompt = undefined; }
    if (view.prompt) {
      const parent = hideComposer() ? promptDock : view.promptRoot;
      if (view.prompt.root.parentElement !== parent) parent.append(view.prompt.root);
      view.prompt.setBusy(readOnly() || message.status === 'running' || !!message.submittingInput || !!message.cancelRequested, message.error ?? '');
    }
  }

  function subagentState(session: ConversationSession): ConversationSubagentsState | undefined {
    if (oldEngine()) return undefined;
    const owner = state?.sessions.find(entry => entry.id === (session.agentOwnerId ?? session.id));
    const result = conversationSubagents(session.agent ?? owner?.agent, session.agentConversationId,
      connectionAvailable, session.agentInterrupted ?? owner?.agentInterrupted);
    return result && { ...result, readOnly: hostHistory(), displayUsage: state?.project.tokenUsage?.enabled !== false && state?.project.tokenUsage?.display !== false };
  }

  function updateChildWorkStatus(session: ConversationSession): void {
    const owner = state?.sessions.find(entry => entry.id === session.agentOwnerId);
    const connected = connectionAvailable;
    childWorkStatus.update(!oldEngine() && session.agentOwnerId && !session.forkSource
      ? childConversationSubagent(session.agent ?? owner?.agent, session.agentConversationId, connected, session.agentInterrupted ?? owner?.agentInterrupted)
      : undefined, connected);
  }

  function updateLatest(): void { latest.hidden = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 100; }
  function followTranscriptEnd(): void {
    if (!followingLatest || transcriptScrollbarActive) return;
    transcript.scrollTop = transcript.scrollHeight;
    transcriptScrollTop = transcript.scrollTop;
  }
  function syncTranscriptLayout(): void {
    if (transcriptLayoutFrame !== undefined) { return; }
    transcriptLayoutFrame = requestAnimationFrame(() => {
      transcriptLayoutFrame = undefined;
      followTranscriptEnd();
      transcriptScrollHeight = transcript.scrollHeight;
      transcriptViewportHeight = transcript.clientHeight;
      updateLatest();
      messageIndex.syncLayout();
    });
  }
  setInterval(() => {
    for (const view of messages.values()) {
      const running = view.message.status === 'running';
      if (running || view.message.status === 'waiting_for_input' || view.message.timers?.some(timer => timer.status === 'running') || view.output?.needsTick()) {
        view.output?.tick();
      }
      if (running) { updateMessageMetadata(view); }
    }
  }, 200);

  function render(next: State, fromServer = true): void {
    if (embeddedConversation) next = { ...next, conversationUi: embeddedUi };
    const previous = state;
    if (fromServer) { next = mergeNavigation(next); }
    let autoStartedFresh = false;
    if (fromServer && avoidOccupiedOnOpen) {
      if (next.project.projectType !== 'bot' || embeddedConversation) {
        avoidOccupiedOnOpen = false;
      } else if (!navigationNeeded && !navigationRequest) {
        const access = next.conversationAccess;
        if (access?.reason !== 'pending') {
          avoidOccupiedOnOpen = false;
          if (access?.readOnly === true && (access.reason === 'opened' || access.reason === 'running')) {
            const fresh = blankSession(crypto.randomUUID());
            localSessions.set(fresh.id, fresh);
            draftUpdates.set(fresh.id, { id: fresh.id, create: true, draft: fresh.draft! });
            preferredSessionId = fresh.id;
            navigationNeeded = true;
            autoStartedFresh = true;
            next = {
              ...next,
              sessions: [...next.sessions, fresh],
              activeId: fresh.id,
              running: false,
              parameterValues: {},
              conversationAccess: undefined,
            };
          }
        }
      }
    }
    const submissionCount = submissions.list().length;
    if (fromServer) submissions.retain(next.project.uri, new Set(next.sessions.map(session => session.id)));
    next = { ...next, sessions: next.sessions.map(session => submissions.project(next.project.uri, session, fromServer)) };
    if (state?.activeId !== next.activeId || state?.project.uri !== next.project.uri || state?.serverInstanceId !== next.serverInstanceId) {
      gitTool?.reset(); gitReviews.close();
    }
    state = next;
    queueView.reconcilePromotions(next.project.uri, next.sessions);
    if (settingsDialog && (settingsDialog.session !== next.activeId || settingsDialog.readOnly !== readOnly() || !next.botSettings || hostHistory())) settingsDialog.close();
    const artifactScope = next.botArtifactScope;
    const botIdentity = artifactScope?.instance ? t('Bot instance: {0}', artifactScope.label) : t('Original Bot: {0}', artifactScope?.label ?? next.project.name);
    library.configure(embeddedConversation ? undefined : next.botArtifacts, botIdentity, next.artifactRemovalRevision);
    memoryPanel.configure(embeddedConversation ? undefined : next.botMemory, next.project.assistant ? next.project.name : botIdentity,
      embeddedConversation ? undefined : next.botMemoryDirectories);
    if (openArtifacts && next.project.projectType === 'bot') { openArtifacts = false; library.open(); }
    if (openMemory && next.project.projectType === 'bot') { openMemory = false; memoryPanel.open(); }
    for (const [key, request] of stopRequests) {
      const target = next.sessions.find(session => session.id === request.sessionId);
      const recoveringStop = request.runId === target?.activeRunId && request.taskIds?.length
        && request.taskIds.every(id => target?.agent?.tasks.some(task => task.id === id));
      const replaced = request.agentOwner ? target?.agent?.ownerId !== request.agentOwner && !recoveringStop
        : !!target?.activeRunId && target.activeRunId !== request.runId;
      const promoting = queueView.promotedInputs(request.projectUri, request.sessionId).length > 0;
      if (request.projectUri !== next.project.uri || !target || replaced || request.phase === 'accepted' && promoting) {
        clearTimeout(request.timer); stopRequests.delete(key);
      } else if (fromServer && request.serverInstanceId === next.serverInstanceId && request.phase === 'pending' && request.runId
        && (!target.activeRunId || !!request.agentOwner && target.agent?.ownerId === request.agentOwner && !target.agent.foreground && !target.agent.tasks.length)
        && !sessionRunning(target)
        && !target.recoveryPaused && !target.messages.some(message => message.cancelRequested || message.recovering
          || message.pendingInput || message.submittingInput || message.status === 'running')) {
        // Worker completion or a warm durable cancel can reach the event stream
        // before its final history checkpoint and HTTP receipt.
        clearTimeout(request.timer); request.phase = 'accepted';
      }
    }
    updateProjectAvatar(document.querySelector<HTMLElement>('#project-info')!, next.project);
    if (submissionCount !== submissions.list().length) persist();
    const session = next.sessions.find((entry) => entry.id === next.activeId);
    if (!session) { return; }
    const conversation = next.project.projectType === 'bot';
    collapseEnabled = conversation && collapseIntermediateDefault(next.project, session.messages);
    const scope = session.agent?.contexts.find(scope => scope.conversationId === (session.agentConversationId ?? session.agent?.conversationId));
    composerOutput.update(conversation ? composerOutputItems(session.messages, scope?.outputs) : [], `${next.project.uri}:${next.activeId}`);
    const projectChanged = renderedProject !== next.project.uri;
    app.dataset.projectUri = next.project.uri;
    const tree = session.workdir && session.gitWorktree;
    const folderName = tree ? worktreeFolderName(tree)
      : next.project.assistant?.roots.find(root => root.folderPath === next.project.assistant?.workdir)?.name;
    folderButton.hidden = !folderName;
    folderButton.disabled = !tree || !canOpenFolder();
    folderButton.textContent = folderName ?? '';
    folderButton.title = (tree ? session.workdir : next.project.assistant?.workdir) ?? '';
    const switching = projectChanged || renderedSession !== next.activeId;
    if (switching) { vscode.postMessage({ type: 'trace-active', sessionId: next.activeId }); }
    if (switching) { followingLatest = true; }
    const authenticationChanged = previous && previous.authenticationRevision !== next.authenticationRevision;
    const parametersChanged = previous && (authenticationChanged || previous.parameterRevision !== next.parameterRevision || previous.serverInstanceId !== next.serverInstanceId);
    if (previous && previous.authenticationRevision !== next.authenticationRevision) { dialogs.close(); }
    if (parametersChanged) {
      cancelParameterRequest();
      parameterCache.clear();
      paramsNeedInit = true;
      parameterOptionsStale = true;
      if (authenticationChanged || previous.serverInstanceId !== next.serverInstanceId) { paramStates = {}; parametersReady = false; }
    }
    if (next.running && resolving) {
      paramsNeedInit = true;
      cancelParameterRequest();
    }
    const entryName = windowEntryName(next.project);
    document.querySelector('#project-name')!.textContent = folderName ? `(${entryName})` : entryName;
    const identity = document.querySelector<HTMLElement>('#project-identity')!;
    identity.hidden = !session.messages.length && !folderName;
    identity.title = folderName ? `${folderName}(${entryName})` : entryName;
    const conversationTitle = document.querySelector<HTMLElement>('#conversation-title')!;
    conversationTitle.textContent = session.messages.length ? session.title : next.project.name;
    conversationTitle.title = conversationTitle.textContent;
    const source = next.sessions.find(entry => entry.id === (session.forkSource?.sessionId ?? session.agentOwnerId));
    const sourceButton = document.querySelector<HTMLButtonElement>('#conversation-source')!;
    sourceButton.hidden = !source;
    sourceButton.textContent = source ? `${session.forkSource ? t('Fork') : t('Subagent')} · ${source.title}` : '';
    sourceButton.title = sourceButton.ariaLabel = t('Open source conversation');
    updateChildWorkStatus(session);
    if (projectChanged || JSON.stringify(previous?.project.entrypoints) !== JSON.stringify(next.project.entrypoints)) {
      const selected = projectChanged ? undefined : entrypoint.value;
      entrypoint.replaceChildren(...next.project.entrypoints.map((entry) => new Option(entry.title || entry.id, entry.id)));
      entrypoint.value = next.project.entrypoints.some(entry => entry.id === selected) ? selected! : next.project.defaultEntrypoint || next.project.entrypoints[0]?.id || '';
      entrypoint.hidden = conversation || next.project.entrypoints.length === 0;
      textarea.placeholder = conversation ? t("Write anything, @ to mention, / for commands") : '["--name", "Studio"]';
      renderedProject = next.project.uri;
    }
    app.dataset.conversationPresentation = next.conversationUi?.presentation ?? 'conversation';
    if (mentionGroups !== next.conversationUi?.mentions) {
      mentionGroups = next.conversationUi?.mentions;
      const signature = JSON.stringify(mentionGroups?.map(group => [group.kind, group.items.map(item => [item.value, item.label])]) ?? []);
      if (signature !== mentionSignature) { mentionSignature = signature; displayMentions = mentionLabelFormatter(mentionGroups); }
    }
    if (conversation) textarea.placeholder = next.conversationUi?.placeholder ?? t("Write anything, @ to mention, / for commands");
    const previousHadMessages = !!previous?.sessions.find(entry => entry.id === previous.activeId)?.messages.length;
    const wasFolderSelectionEnabled = folderSelectionEnabled;
    folderSelectionEnabled = next.project.projectType === 'bot' && next.project.conversation?.folderSelection?.enabled === true;
    if (fromServer) { syncRememberedWorkdirFromServer(next.project, session, switching); }
    if (switching) {
      fileMenu.close();
      pendingParameterTrigger = undefined;
      sessionMenu.close();
      cancelParameterRequest();
      submitting = false;
      composing = false;
      retryingMessage = undefined;
      clearTimeout(inputTimer);
      clearTimeout(draftTimer); draftTimer = undefined; uploading = 0; dropGeneration++; pendingDrops.clear(); dialogs.close(); contentSearch.close();
      conversationMentions.setText(session.draft?.text ?? drafts[`${next.project.uri}:${next.activeId}`] ?? '');
      selectedWorkdirTouched = false;
      selectedWorkdir = session.workdir ?? (!session.messages.length ? rememberedWorkdirForProject(next.project) : undefined);
      folderSelectionRequest = undefined;
      draftFiles = session.draft?.attachments ?? []; draftReferences = session.draft?.references ?? [];
      editingQueueId = session.draft?.editingQueueId;
      renderedSession = next.activeId;
      for (const view of messages.values()) { view.output?.dispose(); } messages.clear();
      subagentOutput = undefined;
      transcriptContent.replaceChildren();
      promptDock.replaceChildren();
      operationError.show();
      sizeComposer();
    } else if (!session.messages.length && !session.workdir && !selectedWorkdirTouched && !selectedWorkdir && (!wasFolderSelectionEnabled && folderSelectionEnabled || previousHadMessages)) {
      selectedWorkdir = rememberedWorkdirForProject(next.project);
    }
    const editingChanged = editingQueueId !== session.draft?.editingQueueId;
    const observingDraft = fromServer && !switching && !draftUpdates.has(session.id)
      && (embeddedConversation && !navigationRequest && draftTimer === undefined || previous?.conversationAccess?.readOnly || next.conversationAccess?.readOnly)
      && (conversationMentions.text() !== (session.draft?.text ?? '') || attachmentSignature(draftFiles) !== attachmentSignature(session.draft?.attachments ?? [])
        || JSON.stringify(draftReferences) !== JSON.stringify(session.draft?.references ?? []));
    if (editingChanged) { fileMenu.close(); dropGeneration++; uploading = Math.max(0, uploading - pendingDrops.size); pendingDrops.clear(); }
    if (editingChanged || observingDraft) {
      editingQueueId = session.draft?.editingQueueId;
      conversationMentions.setText(session.draft?.text ?? ''); draftFiles = session.draft?.attachments ?? []; draftReferences = session.draft?.references ?? [];
      const queued = session.queuedInputs?.find((input) => input.id === editingQueueId);
      if (queued?.entrypointId) { entrypoint.value = queued.entrypointId; }
      if (editingChanged && queued) delete parameterEdits[`${next.project.uri}:${next.activeId}:${entrypoint.value}`];
      sizeComposer();
    }
    renderHistory(switching); sessionMenu.refresh();
    document.querySelector<HTMLElement>('#editing-queue')!.hidden = !editingQueueId;
    renderDraftAttachments();
    const indexedMessages: IndexedUserMessage[] = [];
    if (conversation) openedFolder.update(transcriptContent, session);
    else openedFolder.element.remove();
    const messageOffset = openedFolder.element.parentElement === transcriptContent ? 1 : 0;
    if (!session.messages.length) {
      if (!transcriptContent.querySelector('.empty')) { transcriptContent.innerHTML = `<div class="empty">${icon(conversation ? 'comment-discussion' : 'run-all')}</div>`; }
    } else {
      transcriptContent.querySelector('.empty')?.remove();
      const active = new Set<string>();
      const files = session.messages.flatMap(entry => [...(entry.files ?? []), ...(entry.attachments ?? [])]);
      const filesSignature = attachmentSignature(files);
      const cardsByRequest = new Map<string, KanbanConversationMessageCard[]>();
      for (const card of next.conversationUi?.messageCards ?? []) {
        if (!cardsByRequest.has(card.requestId)) cardsByRequest.set(card.requestId, []);
        cardsByRequest.get(card.requestId)!.push(card);
      }
      let latestOutput: ConversationOutput | undefined;
      let epoch = 0;
      const rows: ConversationTimelineRow[] = conversation ? timeline.project(`${next.project.uri}:${session.id}`, session, queueView.promotedInputs(next.project.uri, session.id), next.project)
        : session.messages.map((message, index) => ({ id: message.id || `${index}:${message.role}`, message, previous: false }));
      rows.forEach(({ id, message, replaces, previous, progress, planHistory }, index) => {
        active.add(id);
        let view = messages.get(id);
        if (!view && replaces) {
          view = messages.get(replaces);
          if (view) messages.delete(replaces);
        }
        if (!view) { view = createMessage(message); transcriptContent.append(view.root); }
        view.root.dataset.messageId = id;
        messages.set(id, view);
        const current = transcriptContent.children[index + messageOffset] ?? null;
        if (current !== view.root) transcriptContent.insertBefore(view.root, current);
        const cardRequests = new Set([message.sessionRequestId, message.input?.requestId, message.agentAnchorRequestId, message.id, id].filter((value): value is string => !!value));
        updateMessage(view, message, files, filesSignature, previous ? [] : [...cardRequests].flatMap(requestId => cardsByRequest.get(requestId) ?? []), progress);
        if (planHistory) view.root.querySelector<HTMLElement>('.message-actions')!.hidden = true;
        if (previous && !view.previous) {
          const details = document.createElement('details'); details.className = 'conversation-segment';
          const summary = document.createElement('summary'); summary.textContent = t('Previous response');
          details.append(summary, view.root.querySelector('.message-body')!); view.root.append(details); view.previous = details;
        } else if (!previous && view.previous) {
          view.previous.before(view.previous.querySelector('.message-body')!); view.previous.remove(); view.previous = undefined;
        }
        if (view.output) latestOutput = view.output;
        if (message.role === 'user') indexedMessages.push({ root: view.root, message });
        let divider = view.root.querySelector<HTMLElement>('.context-epoch');
        if ((message.contextEpoch ?? 0) > epoch) {
          if (!divider) { divider = document.createElement('div'); divider.className = 'context-epoch'; divider.setAttribute('role', 'separator'); view.root.prepend(divider); }
          divider.textContent = t('Context epoch {0}', message.contextEpoch!);
        } else divider?.remove();
        epoch = message.contextEpoch ?? epoch;
      });
      if (latestOutput) {
        subagentOutput?.moveSubagentsTo(latestOutput); latestOutput.updateSubagents(subagentState(session)); subagentOutput = latestOutput;
      } else { subagentOutput?.updateSubagents(); subagentOutput = undefined; }
      for (const [id, view] of messages) { if (!active.has(id)) { view.output?.dispose(); view.prompt?.root.remove(); view.root.remove(); messages.delete(id); } }
    }
    if (!session.messages.length) promptDock.replaceChildren();
    promptDock.hidden = !promptDock.childElementCount;
    messageIndex.update(indexedMessages);
    const confirmEntry=()=>{
      const turnId=entryWindows?.navigation?.turnId;
      const turn=turnId && session.messages.find(message=>message.role==='assistant' && (message.sessionRequestId ?? message.id)===turnId);
      if(turn && turn.id && entryWindows?.navigation?.conversationId===session.id) {
        const target=messages.get(turn.id)?.root;
        if(target && target.dataset.entryTurn!==turnId) {
          target.dataset.entryTurn=turnId!; requestAnimationFrame(()=>target.scrollIntoView({block:'nearest'}));
        }
      }
      if (!session.origin) entryWindows?.rendered({projectId:next.project.id,entryId:next.project.entryId,conversationId:session.id,...(turn && {turnId})});
    };
    confirmEntry(); onEntryNavigation=confirmEntry;
    contentSearch.refresh();
    if (fromServer) { retryingMessage = undefined; }
    updateMessageRetries();
    if (switching || editingChanged || formKey !== `${next.project.uri}:${next.activeId}:${entrypoint.value}`
      || renderedParameterDefinition !== JSON.stringify(currentParameters())) { renderParameters(); }
    else if (JSON.stringify(previous?.parameterValues) !== JSON.stringify(next.parameterValues)) {
      const previousValues = previous?.parameterValues?.[entrypoint.value] ?? {};
      const nextValues = next.parameterValues?.[entrypoint.value] ?? {};
      for (const name of new Set([...Object.keys(previousValues), ...Object.keys(nextValues)])) {
        if (name === 'contextWindow' && !fields.has(name) && !Object.hasOwn(editedParams(), name)) {
          const nextValue = typeof nextValues[name] === 'string' ? nextValues[name] : '';
          if (values()[name] !== nextValue) values()[name] = nextValue;
          continue;
        }
        if (!fields.has(name) || Object.hasOwn(editedParams(), name)) { continue; }
        const value = projectParamValue(fields.get(name)!.field, nextValues[name]);
        if (JSON.stringify(values()[name]) === JSON.stringify(value)) { continue; }
        values()[name] = value;
        if (currentParameters().paramResolver?.enabled) { paramsNeedInit = true; parameterOptionsStale = true; parameterCache.delete(formKey); }
      }
      updateFields();
    }
    const previousRevisions = previous?.sessions.find(entry => entry.id === session.id)?.parameterRevisions?.[entrypoint.value];
    const updatedParams = switching ? [] : Object.entries(session.parameterRevisions?.[entrypoint.value] ?? {})
      .filter(([name, revision]) => revision !== previousRevisions?.[name]).map(([name]) => name);
    if (updatedParams.length) {
      cancelParameterRequest();
      parameterCache.delete(formKey);
      parameterOptionsStale = currentParameters().paramResolver?.enabled === true;
      for (const name of updatedParams) {
        if (!fields.has(name)) { continue; }
        values()[name] = projectParamValue(fields.get(name)!.field, session.parameterValues?.[entrypoint.value]?.[name]);
        delete editedParams()[name];
      }
      paramsNeedInit = fields.size > 0;
      persist(); updateFields();
    }
    if (parametersChanged) { updateFields(); }
    if (paramsNeedInit && !busy() && !pendingSend() && !inputTimer) { requestParams(pendingParameterTrigger ?? { kind: 'init' }); }
    updateControls();
    if (switching && !next.running && !composerArea.hidden && document.hasFocus()) { textarea.focus(); }
    revealArtifact();
    if (switching) { transcriptScrollTop = transcript.scrollTop; }
    syncTranscriptLayout();
    if (conversationView && switching || autoStartedFresh) { persist(); }
    if (fromServer) { syncNavigation(); dispatchSubmissions(); reportChat(); }
  }

  function focusParameter(name: string): void {
    const field = fields.get(name);
    if (conversationComposer.openForField(name)) { return; }
    if (!parameterActions.openForField(name)) {
      field?.root.scrollIntoView({ block: 'nearest' });
      field?.controls[0]?.focus();
    }
  }

  function send(): void {
    if (!state || hostHistory()) { return; }
    if (stopRequests.get(`${state.project.uri}:${state.activeId}`)?.phase === 'pending') { return; }
    if (state.project.projectType === 'bot' && !hasComposerInput()) { return; }
    if (!connectionAvailable || state.project.projectType !== 'bot' && !navigationReady()) { return; }
    if (conversationComposer.submitCommand(!draftReferences.length)) { return; }
    if (busy() || state.project.projectType !== 'bot' && resolving || uploading) { return; }
    const validateOnServer = state.project.projectType === 'bot' && currentParameters().paramResolver?.enabled
      && (!parametersReady || resolving || parameterOptionsStale || paramsNeedInit || inputTimer !== undefined || parameterError.hasError);
    for (const [name, view] of fields) {
      if (validateOnServer) { break; }
      if (view.root.hidden || paramStates[name]?.disabled) { continue; }
      const value = projectParamEffectiveValue(view.field, values()[name]);
      const missing = view.field.required && (!value || Array.isArray(value) && value.length === 0);
      const invalid = view.controls.some((control) => !control.checkValidity());
      if (missing || invalid) {
        focusParameter(name);
        if (invalid) { view.controls.find((control) => !control.checkValidity())?.reportValidity(); }
        else { showError(t("Please enter {0}.", view.field.label || name)); }
        return;
      }
    }
    operationError.show();
    stopRequests.delete(`${state.project.uri}:${state.activeId}`);
    if (state.project.projectType === 'bot') {
      const session = currentSession()!;
      if (!session.messages.length && !session.workdir && state.project.conversation?.folderSelection?.enabled === true) {
        setRememberedWorkdir(state.project, selectedWorkdir ?? null);
      }
      const input = { id: crypto.randomUUID(), text: conversationMentions.text(), params: structuredClone(values()), entrypointId: entrypoint.value,
        attachments: structuredClone(draftFiles), ...(draftReferences.length ? { references: structuredClone(draftReferences) } : {}),
        ...(selectedWorkdir ? { workdir: selectedWorkdir } : {}), createdAt: Date.now() };
      const queued = !!editingQueueId || state.running || pendingSend() || !session.queuePaused && !!session.queuedInputs?.length;
      if (queued && draftReferences.length) queueView.rememberImages(input.id, draftStrip.takeImages(draftReferences));
      submissions.add({ projectUri: state.project.uri, sessionId: session.id, input, phase: 'pending', replacesId: editingQueueId,
        ...(git.start && { gitStart: git.start }),
        modelName: conversationModelName({ params: input.params, states: paramStates }, currentParameters().fields),
        queued });
      paramsNeedInit ||= resolving || inputTimer !== undefined || currentParameters().fields.some(field => field.resolveOnInput);
      cancelParameterRequest();
      delete parameterEdits[formKey]; conversationMentions.setText(''); draftFiles = []; draftReferences = []; editingQueueId = undefined;
      followingLatest = true; sizeComposer(); saveDraft(false); render(state, false);
      persist(); syncNavigation(); dispatchSubmissions(); textarea.focus(); return;
    }
    draftUpdates.delete(state.activeId); persist();
    submitting = true;
    updateControls();
    clearTimeout(draftTimer); post({ type: 'send', requestId: crypto.randomUUID(), mode: 'followUp', text: conversationMentions.text(), params: values(), entrypointId: entrypoint.value, attachments: draftFiles });
  }

  function finishStop(message: Record<string, any>): boolean {
    const id = message.requestId ?? message.receipt?.requestId;
    const request = [...stopRequests.values()].find(request => request.requestId === id
      && request.sessionId === message.sessionId && (!message.projectUri || request.projectUri === message.projectUri));
    if (!request) { return message.type === 'error' && message.errorScope === 'stop'; }
    if (request.phase === 'accepted' || request.phase === 'failed' && message.type === 'error') { return true; }
    clearTimeout(request.timer);
    request.phase = message.type === 'error' ? 'failed' : 'accepted';
    request.error = message.type === 'error' ? t("Stop was not confirmed: {0}. Retry or reconnect to check its result.", message.message) : undefined;
    if (state) render(state, false);
    return true;
  }

  async function stopCurrent(): Promise<void> {
    if (!state || hostHistory()) { return; }
    const key = `${state.project.uri}:${state.activeId}`;
    const previous = stopRequests.get(key);
    if (previous?.phase === 'pending') { return; }
    const request: StopRequest = { projectUri: state.project.uri, sessionId: state.activeId,
      requestId: previous?.phase === 'failed' ? previous.requestId : crypto.randomUUID(),
      runId: currentSession()?.activeRunId, agentOwner: currentSession()?.agent?.ownerId, serverInstanceId: state.serverInstanceId,
      taskIds: currentSession()?.agent?.tasks.map(task => task.id), phase: 'pending' };
    stopRequests.set(key, request);
    queueView.stopPromotions(request.projectUri, request.sessionId);
    // Allow the host to restore the process before waiting for its cancellation receipt.
    request.timer = setTimeout(() => finishStop({ ...request, type: 'error', message: t("The server did not confirm the stop request.") }), 90_000);
    render(state, false);
    const message = state.project.conversation?.durable?.enabled
      ? { type: 'agent-command', agentOwner: request.agentOwner, runId: request.runId,
        taskIds: request.taskIds,
        command: { type: 'cancel', scope: 'all', requestId: request.requestId } }
      : { type: 'stop', runId: request.runId };
    try {
      const delivered = await vscode.postMessage({ ...message, projectUri: request.projectUri, sessionId: request.sessionId, requestId: request.requestId, errorScope: 'stop' });
      if (delivered === false) throw new Error(t('Message delivery was not confirmed. Retry to check or send it again.'));
    }
    catch (error) { finishStop({ ...request, type: 'error', message: String((error as Error)?.message ?? error) }); }
  }

  textarea.addEventListener('compositionstart', () => { composing = true; clearTimeout(inputTimer); inputTimer = undefined; });
  textarea.addEventListener('compositionend', () => {
    composing = false;
    if (state && currentParameters().fields.some(field => field.resolveOnInput)) { scheduleParams({ kind: 'input' }, 350); }
  });
  textarea.addEventListener('input', () => {
    if (!state) { return; }
    saveDraft(false);
    clearTimeout(draftTimer); draftTimer = setTimeout(saveDraft, 300);
    sizeComposer();
    updateControls();
    if (!composing && currentParameters().fields.some((field) => field.resolveOnInput)) {
      scheduleParams({ kind: 'input' }, 350);
    }
  });
  textarea.addEventListener('keydown', (event) => {
    if (conversationMentions.handleKeydown(event)) { return; }
    if (conversationComposer.handleKeydown(event)) { return; }
    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && !composing && !event.isComposing && event.keyCode !== 229 && state?.project.projectType === 'bot') { event.preventDefault(); send(); }
  });
  sendButton.addEventListener('click', () => { if (composerCanStop()) void stopCurrent(); else send(); });
  folderSelectionCurrent.addEventListener('click', toggleFolderSelectionPopover);
  folderSelectionSearch.addEventListener('compositionstart', () => { folderSearchComposing = true; });
  folderSelectionSearch.addEventListener('compositionend', () => {
    folderSearchComposing = false;
    renderFolderSelectionPopover();
  });
  folderSelectionSearch.addEventListener('input', () => renderFolderSelectionPopover());
  folderSelectionSearch.addEventListener('keydown', event => {
    if (folderSearchComposing || event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!folderSelectionOptions.length || folderSelectionCurrent.disabled) return;
      event.preventDefault();
      const count = folderSelectionOptions.length;
      folderSelectionActiveIndex = folderSelectionActiveIndex < 0
        ? (event.key === 'ArrowDown' ? 0 : count - 1)
        : (folderSelectionActiveIndex + (event.key === 'ArrowDown' ? 1 : -1) + count) % count;
      syncFolderSelectionActive(true);
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      if (folderSelectionCurrent.disabled) return;
      event.preventDefault();
      const target = folderSelectionOptions[folderSelectionActiveIndex] ?? folderSelectionOptions[0];
      if (target) selectFolderSelection(target.id);
    }
  });
  folderSelectionList.addEventListener('keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const rows = [...folderSelectionList.querySelectorAll<HTMLButtonElement>('.folder-selection-row')];
    const current = rows.indexOf(event.target as HTMLButtonElement);
    if (current < 0 || !rows.length) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
      : (current + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
    folderSelectionActiveIndex = next;
    syncFolderSelectionActive(true);
    rows[next].focus();
  });
  folderSelectionImportProject.addEventListener('click', () => {
    closeFolderSelectionPopover(false);
    folderSelectionRequest = crypto.randomUUID();
    post({ type: 'select-workspace-folder', requestId: folderSelectionRequest });
  });
  folderSelectionNoProject.addEventListener('click', () => selectFolderSelection(undefined));
  document.addEventListener('pointerdown', event => {
    if (!folderSelectionPopover.hidden && !folderSelection.contains(event.target as Node)) closeFolderSelectionPopover();
  });
  document.querySelector('#new')!.addEventListener('click', () => navigate());
  bindStoreUpdate();
  bindProjectReload(vscode, showError, () => { if (draftTimer !== undefined && !readOnly()) saveDraft(false); });
  document.querySelector('#project-info')!.addEventListener('click', () => { if (state) { parameterActions.close(); dialogs.projectInfo(state.project); } });
  document.querySelector('#cancel-queue-edit')!.addEventListener('click', () => post({ type: 'queue-cancel-edit' }));
  document.querySelector('#parameter-login')!.addEventListener('click', () => vscode.postMessage({ type: 'login' }));
  document.querySelector('#menu-toggle')!.addEventListener('click', () => showMenu(true));
  document.querySelector('#hide-menu')!.addEventListener('click', () => showMenu(false));
  for (const selector of ['#history-toggle', '#all-history']) {
    document.querySelector<HTMLButtonElement>(selector)!.addEventListener('click', (event) => { historyTrigger = event.currentTarget as HTMLButtonElement; });
  }
  historyPopover.addEventListener('beforetoggle', (event) => {
    sessionMenu.close();
    if ((event as ToggleEvent).newState === 'open') { allHistoryQuery = allHistorySearch.value = ''; renderAllHistory(); }
  });
  historyPopover.addEventListener('toggle', () => {
    const open = historyPopover.matches(':popover-open');
    for (const selector of ['#history-toggle', '#all-history']) { document.querySelector(selector)!.setAttribute('aria-expanded', String(open)); }
    if (open) { positionHistory(); allHistorySearch.focus(); }
  });
  document.querySelector('#close-history')!.addEventListener('click', () => closeHistory(true));
  allHistorySearch.addEventListener('input', () => { allHistoryQuery = allHistorySearch.value.trim().toLocaleLowerCase(); renderAllHistory(); });
  entrypoint.addEventListener('change', () => { dialogs.close(); cancelParameterRequest(); renderParameters(); });
  transcript.addEventListener('scroll', () => {
    const resized = transcript.scrollHeight !== transcriptScrollHeight || transcript.clientHeight !== transcriptViewportHeight;
    // Regrouping cards can shrink the content and clamp scrollTop before it grows
    // again. The delayed layout scroll must not cancel following the latest output.
    if (transcript.scrollTop !== transcriptScrollTop) {
      if (!followingLatest || !resized || transcriptScrollbarActive) {
        const remaining = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight;
        followingLatest = remaining < 100 && (transcript.scrollTop > transcriptScrollTop || remaining <= 1);
      }
      transcriptScrollTop = transcript.scrollTop;
    }
    if (followingLatest && resized) { syncTranscriptLayout(); }
    updateLatest();
    messageIndex.syncLayout();
  }, { passive: true });
  // Reader input takes precedence even when a resize is waiting for its frame.
  transcript.addEventListener('click', event => {
    if (event.target instanceof Element && event.target.closest('.conversation-process-toggle')) followingLatest = false;
  });
  transcript.addEventListener('wheel', event => { if (event.deltaY < 0) { followingLatest = false; } }, { passive: true });
  transcript.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]'))) { return; }
    if (!event.shiftKey && ['ArrowUp', 'PageUp', 'Home'].includes(event.key) || event.key === ' ' && event.shiftKey) { followingLatest = false; }
  });
  transcript.addEventListener('touchstart', event => { transcriptTouchY = event.touches.length === 1 ? event.touches[0].clientY : undefined; }, { passive: true });
  transcript.addEventListener('touchmove', event => {
    const y = event.touches.length === 1 ? event.touches[0].clientY : undefined;
    if (y !== undefined && transcriptTouchY !== undefined && y > transcriptTouchY) { followingLatest = false; }
    transcriptTouchY = y;
  }, { passive: true });
  transcript.addEventListener('pointerdown', event => { if (event.target === transcript) { transcriptScrollbarActive = true; } }, { passive: true });
  const releaseTranscriptScrollbar = (): void => {
    if (!transcriptScrollbarActive) { return; }
    if (transcript.scrollTop !== transcriptScrollTop) {
      const remaining = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight;
      followingLatest = remaining < 100 && (transcript.scrollTop > transcriptScrollTop || remaining <= 1);
      transcriptScrollTop = transcript.scrollTop;
    }
    transcriptScrollbarActive = false; syncTranscriptLayout();
  };
  window.addEventListener('pointerup', releaseTranscriptScrollbar, { passive: true });
  window.addEventListener('pointercancel', releaseTranscriptScrollbar, { passive: true });
  latest.addEventListener('click', () => { followingLatest = true; syncTranscriptLayout(); });
  window.addEventListener('resize', () => { fileMenu.close(); sizeComposer(); syncTranscriptLayout(); positionHistory(); });
  window.addEventListener('pagehide', event => {
    gitReviews.close();
    if (!event.persisted) { draftWriter.reset(); fileIcons.dispose(); draftStrip.dispose(); queueView.dispose(); }
    else if (state) preferredSessionId = state.activeId;
    takeoverRequest = undefined;
    fileMenu.close();
    vscode.postMessage({ type: 'drop-target' }); advertisedDropTarget = undefined;
    dropGeneration++; uploading = Math.max(0, uploading - pendingDrops.size); pendingDrops.clear();
    transcriptScrollbarActive = false; transcriptTouchY = undefined;
    messageIndex.closePreview();
    transcriptResize.disconnect();
    if (transcriptLayoutFrame !== undefined) { cancelAnimationFrame(transcriptLayoutFrame); transcriptLayoutFrame = undefined; }
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) { transcriptResize.observe(transcript); transcriptResize.observe(transcriptContent); syncTranscriptLayout(); updateControls(); }
  });
  const isFindShortcut = (event: KeyboardEvent) => !event.isComposing && event.ctrlKey !== event.metaKey && !event.altKey && !event.shiftKey
    && !(/mac/i.test(navigator.platform || navigator.userAgent || '') && !event.metaKey) && event.key.toLowerCase() === 'f';
  const isPlainEscape = (event: KeyboardEvent) => event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
  document.addEventListener('keydown', (event) => {
    if (sessionMenu.open || event.defaultPrevented) return;
    if (!folderSelectionPopover.hidden) {
      if (isPlainEscape(event)) { event.preventDefault(); closeFolderSelectionPopover(); }
      return;
    }
    if (historyPopover.matches(':popover-open')) {
      if (isPlainEscape(event)) { event.preventDefault(); closeHistory(true); }
      else if (isFindShortcut(event)) { event.preventDefault(); allHistorySearch.focus(); }
      return;
    }
    if (isFindShortcut(event) && !dialogs.open) { event.preventDefault(); contentSearch.open(); }
    if (isPlainEscape(event)) { contentSearch.close(); dismissNarrowMenu(); }
  });
  textarea.addEventListener('paste', (event) => {
    const transfer = event.clipboardData;
    if (!transfer || !advertisedDropTarget || embeddedConversation) return;
    const files = capturePastedFiles(transfer);
    if (!files) return;
    if (files.paths.length) {
      event.preventDefault(); event.stopImmediatePropagation();
    } else if (!transfer.getData('text/plain')) event.preventDefault();
    void applyFileImport(files, undefined, transfer.getData(nativeClipboardImageFormat) === '1');
  }, { capture: true });
  document.querySelector('main')!.addEventListener('click', dismissNarrowMenu);
  const dropArea = document.querySelector('main')!;
  dropArea.addEventListener('dragover', event => {
    if (!event.dataTransfer || !isFileDrop(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = advertisedDropTarget ? 'copy' : 'none';
    dropArea.classList.toggle('file-drop-active', !!advertisedDropTarget);
  });
  dropArea.addEventListener('dragleave', event => { if (!(event.relatedTarget instanceof Node) || !dropArea.contains(event.relatedTarget)) dropArea.classList.remove('file-drop-active'); });
  dropArea.addEventListener('drop', event => {
    dropArea.classList.remove('file-drop-active');
    if (!event.dataTransfer || !isFileDrop(event.dataTransfer)) return;
    event.preventDefault(); event.stopPropagation();
    if (!advertisedDropTarget) return;
    void applyFileImport(captureFileDrop(event.dataTransfer));
  });
  let pendingState: State | undefined;
  const stateRevisions = new StateRevisions();
  let renderScheduled = false;
  window.addEventListener('message', (event) => {
    if (event.source !== null && event.source !== window.parent) return;
    if (folderGit.receive(event.data ?? {}) || git.receive(event.data ?? {}) || gitTool?.receive(event.data ?? {}) || gitReviews.receive(event.data ?? {}) || conversationMentions.receive(event.data ?? {})) return;
    if (event.data?.type === 'project-skills-result' || event.data?.type === 'error' && event.data.requestType === 'project-skills') {
      dialogs.skillsResult(event.data.requestId, event.data.value, event.data.type === 'error' ? event.data.message : undefined); return;
    }
    const message = event.data;
    // Studio can already see a newly saved turn while a retained Bot page is
    // still showing the preceding history snapshot. Use the same exact-ID
    // handoff as a side tab instead of dropping the workbench selection.
    if (launchpad && event.source === window.parent && message?.type === 'workflow-host'
      && (message.botChat?.action === 'open' || message.botChat?.action === 'new')) {
      if (selectionRequestId && selectionRequestId === message.botChat.requestId && state
        && (message.botChat.action === 'new' || message.botChat.id === state.activeId && !waitingForLinkedConversation)) {
        // A retry asks for the receipt again, not for another blank conversation.
        notified = ''; reportChat(true); return;
      }
      selectionRequestId = typeof message.botChat.requestId === 'string' ? message.botChat.requestId : undefined;
    }
    const reveal = message?.revealConversation ?? (launchpad && message?.botChat?.action === 'open' && !message.botChat.avoidOccupied ? message.botChat.id : undefined);
    if (conversationView && !embeddedConversation && event.source === window.parent && message?.type === 'workflow-host'
      && typeof reveal === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(reveal)) {
      avoidOccupiedOnOpen = false;
      if (state?.sessions.some(item => item.id === reveal)) { navigate(reveal); }
      else {
        // The request can arrive before the first snapshot or the next history poll.
        if (state) saveDraft(false);
        waitingForLinkedConversation = reveal;
      }
      return;
    }
    if (launchpad && event.source === window.parent && message?.type === 'workflow-host' && message.gitResult) {
      if (!gitTool?.actionResult(message.gitResult)) gitReviews.actionResult(message.gitResult);
      return;
    }
    if (launchpad && event.source === window.parent && message?.type === 'workflow-host' && message.botChat) {
      const request = message.botChat;
      if (gitTool?.handle(request)) return;
      if (request.action === 'git-preview' && state?.botGit && request.id === state.activeId && !hostHistory() && navigationReady()) {
        gitReviews.openWorkspace(activeSessionWorkdir()); return;
      }
      if (request.action === 'git-visible' || request.action === 'git-hidden') {
        git.setVisible(request.action === 'git-visible'); return;
      }
      if (request.action === 'flush' && typeof request.requestId === 'string') {
        flushId = request.requestId;
        if (draftTimer !== undefined) saveDraft();
        reportChat();
      } else if (request.action === 'avoid-occupied') {
        if (state?.project.projectType === 'bot' && !embeddedConversation) {
          const reason = state.conversationAccess?.reason;
          if (!navigationNeeded && !navigationRequest && state.conversationAccess?.readOnly === true && (reason === 'opened' || reason === 'running')) {
            navigate();
          } else if (navigationNeeded || navigationRequest || reason === 'pending') {
            avoidOccupiedOnOpen = true;
          }
        }
      } else if (request.action === 'draft' && request.id === state?.activeId && state && !readOnly() && !currentSession()?.messages.length
        && !conversationMentions.text() && typeof request.text === 'string' && request.text.length <= 100000) {
        conversationMentions.setText(request.text); sizeComposer(); saveDraft(); updateControls(); textarea.focus();
      } else if (request.action === 'new') navigate();
      else if (typeof request.id === 'string') {
        const session = state?.sessions.find(item => item.id === request.id);
        if (!session) return;
        if (request.action === 'open') navigate(session.id, { avoidOccupied: request.avoidOccupied === true });
        else if (request.action === 'export' || !session.origin && ['rename', 'pin', 'delete'].includes(request.action)) {
          historyAction(request.action, session.id, session, typeof request.pinned === 'boolean' ? request.pinned : undefined);
        }
      }
      return;
    }
    if (message?.type === 'attachment-details') {
      if (event.source === null && state && message.projectUri === state.project.uri && message.sessionId === state.activeId
        && typeof message.attachment?.name === 'string' && typeof message.attachment.details === 'string') showAttachmentDetails(message.attachment);
      return;
    }
    if (event.source === window.parent && message?.type === 'workflow-host' && message.openBotMemory === true && !embeddedConversation) {
      if (state?.project.projectType === 'bot') memoryPanel.open(); else openMemory = true;
      return;
    }
    if (event.source === window.parent && message?.type === 'workflow-host' && message.openBotArtifacts === true && !embeddedConversation) {
      if (state?.project.projectType === 'bot') library.open(); else openArtifacts = true;
      return;
    }
    if (message?.type === 'error' && state && message.projectUri && message.projectUri !== state.project.uri) return;
    if (message.type === 'conversation-taken-over' || message.type === 'error' && message.requestType === 'conversation-takeover') {
      if (!takeoverRequest || takeoverRequest.requestId !== message.requestId) return;
      const current = takeoverRequest.sessionId === state?.activeId;
      takeoverRequest = undefined;
      if (current) {
        if (message.type === 'conversation-taken-over') operationError.show();
        else if (!message.silent) showError(message.message);
      }
      updateControls(); return;
    }
    if (fileIcons.receive(message)) return;
    if (message.type === 'error' && message.requestType === 'resolve') {
      if (state && message.requestId === parameterRequest?.id && (!message.sessionId || message.sessionId === state.activeId)) {
        window.dispatchEvent(new MessageEvent('message', { data: { ...message, type: 'params', error: message.message,
          projectUri: state.project.uri, sessionId: state.activeId } }));
      }
      return;
    }
    // ConversationOutput owns inline preview errors, including late replies from older cards.
    if (message.type === 'error' && (message.requestType === 'resource' || message.requestType === 'preview-entry-card') && message.requestId) { return; }
    // Execution diagnostics belong to the run and Studio Trace, never the composer alert.
    if (isExecutionError(message)) { return; }
    if (['stopped', 'agent-receipt', 'error'].includes(message.type) && finishStop(message)) { return; }
    if (queueView.receive(message)) return;
    if (message.type === 'connection') {
      const restored = !connectionAvailable && message.status === 'connected';
      connectionAvailable = message.status === 'connected';
      if (!connectionAvailable) takeoverRequest = undefined;
      for (const view of messages.values()) view.output?.setConnected(connectionAvailable);
      const session = currentSession();
      const latest = session && [...session.messages].reverse().find(message => message.role === 'assistant');
      if (session) updateChildWorkStatus(session);
      if (session && latest) {
        const index = session.messages.indexOf(latest);
        messages.get(latest.id || `${index}:${latest.role}`)?.output?.updateSubagents(subagentState(session));
      }
      if (!connectionAvailable) { paramsNeedInit ||= resolving; cancelParameterRequest(); dialogs.close(); }
      updateControls();
      updateMessageRetries(); syncTranscriptLayout();
      if (restored && state) { parameterCache.clear(); syncNavigation(); dispatchSubmissions(); paramsNeedInit = true; requestParams({ kind: 'init' }); }
      return;
    }
    if (message.type === 'error' && agentNavigation?.requestId === message.requestId) agentNavigation = undefined;
    if (message.type === 'error' && forkDialog.fail(message, message.message)) return;
    const forked = (message.type === 'conversation-forked' || message.type === 'agent-receipt') && message.forkSessionId;
    if (message.type === 'agent-opened' || forked) {
      if (forked && !forkDialog.matches(message)) return;
      const request = agentNavigation;
      if (!request || message.requestId !== request.requestId || (forked ? 'fork' : 'open') !== request.type) return;
      agentNavigation = undefined;
      // New-session replies can arrive before the next animation-frame render.
      if (pendingState) { const next = pendingState; pendingState = undefined; render(next); }
      if (state?.project.uri !== request.projectUri || state.activeId !== request.sessionId || message.projectUri !== request.projectUri
        || (message.type === 'agent-opened' ? message.sourceSessionId : message.sessionId) !== request.sessionId) return;
      const targetId = forked || message.sessionId;
      const target = state.sessions.find(session => session.id === targetId);
      if (forked) forkDialog.success(message, targetId);
      const matchesTarget = target && (message.type === 'conversation-forked'
        ? target.forkSource?.sessionId === request.sessionId
        : (target.agentOwnerId ?? target.id) === request.ownerId
          || target.forkSource?.agentOwnerId === request.ownerId && (!forked || target.forkSource.sessionId === request.sessionId));
      if (!matchesTarget) {
        if (forked) forkDialog.failOpening(targetId, t('The conversation was created, but opening it was not confirmed. Open it from conversation history.'));
        return;
      }
      navigate(targetId); return;
    }
    if (message.type === 'trace-navigate') { navigate(message.sessionId); return; }
    if (message.type === 'draft-saved' || message.type === 'error' && message.requestType === 'conversation-draft') {
      if (!state || message.projectUri !== state.project.uri) return;
      if (message.type === 'error') { draftWriter.fail(message.sessionId, message.requestId); return; }
      const update = draftWriter.acknowledge(message.sessionId, message.requestId);
      if (!update) return;
      if (update.create) localSessions.delete(update.id);
      if (message.deferred) readOnlyDrafts.add(update.id);
      else if (draftUpdates.get(update.id) === update) draftUpdates.delete(update.id);
      persist(); syncNavigation(); dispatchSubmissions(); updateControls(); reportChat();
      return;
    }
    if (message.type === 'navigated' && navigationRequest && navigationRequest.requestId === message.requestId) {
      forkDialog.opened(message.activeId);
      const refreshParameters = navigationRequest.refreshParameters;
      if (state && message.activeId === state.activeId && message.serverInstanceId === state.serverInstanceId && message.conversationAccess
        && typeof message.stateRevision === 'number' && message.stateRevision > (state.stateRevision ?? -1)) {
        selectionRevision = message.stateRevision;
        state.conversationAccess = message.conversationAccess;
        if (message.conversationAccess.readOnly === false) readOnlyDrafts.delete(message.activeId);
        else if (message.conversationAccess.reason !== 'pending') readOnlyDrafts.add(message.activeId);
      }
      const deferred = new Set<string>(message.deferredDraftIds);
      for (const update of navigationRequest.updates) {
        if (deferred.has(update.id)) readOnlyDrafts.add(update.id);
        else if (draftUpdates.get(update.id) === update) draftUpdates.delete(update.id);
        if (update.create) { localSessions.delete(update.id); }
      }
      navigationRequest = undefined; serverSessionId = message.activeId;
      navigationNeeded = state?.activeId !== message.activeId || !!state && localSessions.has(state.activeId);
      if (avoidOccupiedOnOpen && !pendingState && !navigationNeeded && state) {
        if (state.project.projectType !== 'bot' || embeddedConversation) {
          avoidOccupiedOnOpen = false;
        } else if (state.conversationAccess?.reason !== 'pending') {
          avoidOccupiedOnOpen = false;
          if (state.conversationAccess?.readOnly === true
            && (state.conversationAccess.reason === 'opened' || state.conversationAccess.reason === 'running')) {
            navigate();
            return;
          }
        }
      }
      persist(); syncNavigation(); dispatchSubmissions(); updateControls(); updateMessageRetries(); reportChat();
      if ((refreshParameters || paramsNeedInit) && navigationReady()) { paramsNeedInit = true; requestParams(pendingParameterTrigger ?? { kind: 'init' }); }
      return;
    }
    if (message.type === 'error' && message.requestType === 'navigate') {
      if (!navigationRequest || navigationRequest.requestId !== message.requestId) { return; }
      if (state) forkDialog.failOpening(state.activeId, message.message);
      if (!message.connectionError) {
        for (const entry of submissions.list()) {
          if (entry.projectUri === state?.project.uri && entry.phase === 'pending' && navigationRequest.updates.some(update => update.id === entry.sessionId && update.create)) submissions.fail(entry.input.id, message.message);
        }
        if (state) render(state, false);
        persist();
      }
      navigationRequest = undefined;
      if (!message.connectionError) { avoidOccupiedOnOpen = false; }
      updateControls(); updateMessageRetries();
      if (!message.connectionError) { showError(message.message); }
      else if (connectionAvailable) { syncNavigation(); }
      return;
    }
    if (message.type === 'sent' && message.requestId && state?.project.projectType === 'bot' && message.projectUri === state.project.uri) {
      const submission = submissions.get(message.requestId);
      if (submission?.sessionId === message.sessionId) {
        if (message.external) { submissions.acknowledgeExternal(message.requestId); render(state, false); }
        else submissions.accept(message.requestId, message.receiptId);
      }
      persist(); updateControls(); return;
    }
    if (message.type === 'error' && message.requestType === 'send' && message.requestId && state?.project.projectType === 'bot') {
      const submission = submissions.get(message.requestId);
      if (submission?.projectUri === state.project.uri && submission.sessionId === message.sessionId) {
        submissions.fail(message.requestId, message.message); render(state, false); persist();
      }
      return;
    }
    if (message.type === 'assistant-command') {
      document.querySelector<HTMLButtonElement>(message.command === 'new' ? '#new' : '#history-toggle')!.click();
      return;
    }
    if (message.type === 'conversation-retry' && embeddedConversation && state && !hostHistory()) {
      const submission = submissions.get(message.requestId);
      if (submission?.phase === 'failed' && submission.projectUri === state.project.uri && submission.sessionId === state.activeId && connectionAvailable) {
        submissions.retry(message.requestId); render(state, false); persist(); dispatchSubmissions();
      }
      return;
    }
    if (message.type === 'conversation-layout' && embeddedConversation) {
      document.documentElement.dataset.botLayout = message.mode;
      showMenu(message.mode === 'workspace' && !narrow.matches);
      return;
    }
    if (message.type === 'conversation-selected' && embeddedConversation) {
      preferredSessionId = message.id; initialConversation = undefined;
      return;
    }
    if (message.type === 'conversation-ui' && embeddedConversation) {
      embeddedUi = message.ui;
      if (state) render(state, false);
      conversationMentions.update(); return;
    }
    if (message.type === 'last-workdir-updated' && state && message.projectUri === state.project.uri) {
      if (pendingLastWorkdir && pendingLastWorkdir.requestId === message.requestId) {
        const resolved = typeof message.workdir === 'string' && message.workdir ? message.workdir : null;
        if (pendingLastWorkdir.value === null || resolved !== null) {
          const key = pendingLastWorkdir.projectKey;
          pendingLastWorkdir = undefined;
          serverLastWorkdirProject = key;
          serverLastWorkdir = resolved;
          setRememberedWorkdir(state.project, resolved);
          if (resolved && selectedWorkdir && selectedWorkdir !== resolved && !currentSession()?.messages.length && !currentSession()?.workdir) {
            selectedWorkdir = resolved;
            renderFolderSelection();
          }
          persist();
        }
      }
      return;
    }
    if (message.type === 'workspace-folder-selected' && state && message.projectUri === state.project.uri && message.sessionId === state.activeId) {
      if (typeof message.path === 'string') {
        if (!currentSession()?.messages.length) selectFolderSelection(message.path);
      } else if (message.message) showError(String(message.message));
      return;
    }
    if (message.type === 'workflow-host' && message.workspaceFolder && state) {
      const folder = message.workspaceFolder;
      if (folder.version !== 1 || !folderSelectionRequest || folder.requestId !== folderSelectionRequest) return;
      folderSelectionRequest = undefined;
      if (typeof folder.path === 'string' && !currentSession()?.messages.length) selectFolderSelection(folder.path);
      else if (folder.error) showError(String(folder.error));
      return;
    }
    if (message.type === 'state') {
      if (!stateRevisions.accept(message)) return;
      pendingState = message;
      if (!renderScheduled) {
        renderScheduled = true;
        requestAnimationFrame(() => { renderScheduled = false; if (pendingState) { render(pendingState); pendingState = undefined; } });
      }
    } else if (message.type === 'params' && state && message.projectUri === state.project.uri && message.sessionId === state.activeId && message.requestId === parameterRequest?.id) {
      const request = parameterRequest!;
      clearTimeout(request.timer); parameterRequest = undefined;
      resolving = false;
      if (message.stale) { paramsNeedInit = true; updateControls(); return; }
      if (request.signature !== parameterSignature()) {
        if (!inputTimer) { requestParams(pendingParameterTrigger ?? { kind: 'init' }); }
        updateControls(); return;
      }
      if (message.error) {
        authenticationRequired = /SteamHarness Server login is not configured|Unauthorized/.test(String(message.error));
        parameterError.show(String(message.error).includes('SteamHarness Server login is not configured') ? t("Sign in to SteamHarness Server, then refresh parameters.")
          : String(message.error).includes('Unauthorized') ? t("Sign-in expired. Sign in to SteamHarness Server again.") : message.error);
      } else {
        authenticationRequired = false;
        parameterOptionsStale = false;
        const patches = Object.fromEntries(Object.entries(message.params ?? {}).filter(([name]) => fields.has(name))) as Record<string, ParamState>;
        paramStates = mergeProjectParamStates(paramStates, patches);
        for (const [name, patch] of Object.entries(patches)) {
          if (patch.value === null) { values()[name] = projectParamValue(fields.get(name)!.field); }
          else if (patch.value !== undefined) { values()[name] = projectParamValue(fields.get(name)!.field, patch.value); }
        }
        updateFields();
        parametersReady = true;
        // Cache lives only in this page, scoped by project, conversation,
        // entrypoint, source definition, identity and configuration revision.
        parameterCache.delete(formKey);
        parameterCache.set(formKey, { signature: parameterSignature(), states: structuredClone(paramStates) });
        if (parameterCache.size > 32) { parameterCache.delete(parameterCache.keys().next().value!); }
        persist();
      }
      if (paramsNeedInit && !inputTimer) { requestParams(pendingParameterTrigger ?? { kind: 'init' }); }
      updateControls();
    } else if (message.type === 'files-selected' && pendingDrops.has(message.requestId)) {
      if (state && message.target === dropScope() && message.projectUri === state.project.uri && message.sessionId === state.activeId && !busy() && connectionAvailable && message.selection) {
        void applyFileImport(message.selection, message.requestId);
      } else { pendingDrops.delete(message.requestId); uploading = Math.max(0, uploading - 1); updateControls(); }
    } else if (message.type === 'paths-dropped' && message.target === advertisedDropTarget && Array.isArray(message.paths)) {
      void applyFileImport(captureHostPaths(message.paths));
    } else if (message.type === 'draft-file-preview' && state && message.target === dropScope() && typeof message.path === 'string' && message.file instanceof Blob) {
      draftStrip.remember(state.activeId, message.path, message.file); renderDraftAttachments();
    } else if (message.type === 'path-references' && state && message.projectUri === state.project.uri && message.sessionId === state.activeId) {
      const selected = pendingDrops.get(message.requestId);
      if (!pendingDrops.delete(message.requestId)) return;
      uploading = Math.max(0, uploading - 1);
      try {
        const incoming = pathReferences(message.references);
        draftReferences = pathReferences([...new Map([...draftReferences, ...incoming].map(reference => [reference.path, reference])).values()]);
        for (const [index, reference] of incoming.entries()) {
          const file = selected?.[index];
          if (file && reference.kind === 'file' && file.name.normalize() === reference.name.normalize() && (reference.size === undefined || file.size === reference.size)) {
            draftStrip.remember(state.activeId, reference.path, file);
          }
        }
        renderDraftAttachments(); saveDraft(); textarea.focus();
      } catch (error) { showError(t((error as Error).message)); }
      updateControls();
    } else if (message.type === 'attachment-cancelled' && message.sessionId === state?.activeId) {
      uploading = Math.max(0, uploading - 1); updateControls();
    } else if (message.type === 'attachments' && state && message.projectUri === state.project.uri && message.sessionId === state.activeId) {
      if (!message.messageId && !message.paramName && message.requestId && !pendingDrops.delete(message.requestId)) return;
      uploading = Math.max(0, uploading - 1);
      if (message.messageId) {
        const prompt = messages.get(message.messageId)?.prompt;
        if (prompt && prompt.request.requestId === message.requestId) {
          const field = prompt.request.params.find((field) => field.name === message.paramName);
          if (field) { prompt.fileValue(field.name, JSON.stringify((field.multiple ? message.files : message.files.slice(0, 1)).map(({ previewUrl: _, ...file }: Attachment) => file))); }
        }
      } else if (message.paramName) {
        const field = fields.get(message.paramName)?.field;
        if (field) {
          const files = field.multiple ? message.files : message.files.slice(0, 1);
          setFieldValue(message.paramName, JSON.stringify(files.map(({ previewUrl: _, ...file }: Attachment) => file)));
        }
      } else {
        const merged = [...new Map([...draftFiles, ...(message.files as Attachment[])].map(file => [file.id, file])).values()];
        if (merged.length > 32) showError(t('A message can contain up to 32 uploaded attachments.'));
        else { draftFiles = merged; renderDraftAttachments(); saveDraft(); }
      }
      updateControls();
    } else if (message.type === 'command-executed' && message.sessionId === state?.activeId) {
      submitting = false; updateControls();
    } else if (message.type === 'sent' && state && message.sessionId === state.activeId) {
      delete parameterEdits[formKey];
      submitting = false; conversationMentions.setText(''); draftFiles = []; draftReferences = []; editingQueueId = undefined; drafts[`${state.project.uri}:${state.activeId}`] = ''; sizeComposer(); persist();
      renderDraftAttachments(); updateControls(); textarea.focus();
    } else if (message.type === 'usage' && message.sessionId === state?.activeId) { dialogs.usageResult(message.requestId, message.usage); }
    else if (message.type === 'exported' && message.sessionId === state?.activeId) {
      finishMessageExport(message.messageId);
    } else if (message.type === 'error' && (!message.sessionId || message.sessionId === state?.activeId)) {
      if (message.requestType === 'export-message') {
        finishMessageExport(message.messageId);
        if (!message.silent) showError(message.message);
        return;
      }
      if (message.requestType === 'bot-credential-input') {
        const prompt = messages.get(message.messageId)?.prompt;
        if (prompt && prompt.request.requestId === message.requestId) prompt.credentialFailed(message.message);
        return;
      }
      if (message.requestType === 'set-last-workdir') {
        if (pendingLastWorkdir && pendingLastWorkdir.requestId === message.requestId) pendingLastWorkdir = undefined;
        return;
      }
      if ((['select-paths', 'resolve-paths', 'import-drop'].includes(message.requestType) || message.requestType === 'upload' && message.requestId && !message.messageId && !message.paramName) && !pendingDrops.delete(message.requestId)) return;
      if (message.requestType === 'usage') { dialogs.usageResult(message.requestId, undefined, message.message); return; }
      if (message.requestType === 'resume' && messages.get(message.messageId)?.prompt?.request.requestId !== message.requestId) { return; }
      submitting = false;
      if (message.requestType === 'retry') { retryingMessage = undefined; }
      uploading = Math.max(0, uploading - 1);
      if (message.requestType === 'resume') { messages.get(message.messageId)?.prompt?.setBusy(false, message.message); }
      updateControls();
      updateMessageRetries();
      if (!message.silent) {
        const view = message.messageId && messages.get(message.messageId);
        if (view && message.requestType === 'retry') { renderRequestError(view.error, message.message); }
        else { showError(message.message); }
      }
    }
  });
  vscode.postMessage({ type: 'ready' });
}

initialize();
