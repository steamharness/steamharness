import { MODEL_THINKING_LEVELS } from '@steamharness/project-configuration';
import { t } from './localization';
import { hydrateUserSettings } from './user-settings';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getUserSettings, parseBotCredentialSlot, parseUserSettings, type UserSettings } from 'steamharness';
import { conversationPrompt, isInlineConversationImage, type PathReference } from './conversation-paths';
import type { AgentSessionCommand, AgentSessionReceipt, AgentSessionSnapshot } from 'steamharness/agent';
import { confirmAgentCommand, retryableAgentCommandError } from './agent-command-retry';
import { credentialUnavailable, credentialUseSupported, parseBotCredentialUse, parseBotCredentialUseResult, parseCredentialCapture, type BotCredentialApproval, type BotCredentialHost } from './bot-credential-host';
import { credentialCaptureCard } from './bot-credential-capture-card';
import { HistoryUpdates } from './history-pins';
import { entryCardItem } from './resource-cards';
import {
  applyOutputChunk, outputText, validateProjectValues, projectParameters, projectParamArgs, projectParamValue, resolvedProjectValues, projectFormValue, sessionRunning, messageSettled, conversationModelName, conversationMessageRequestId, archivedConversation, compactionInput, compactionAccepted, compactionRunning,
  type ConversationSession, type ConversationMessage, type ConversationQueuedInput, type ConversationDraftUpdate, type Attachment,
  type Project, type Runtime, type Run, type ParamValues, type OutputItem,
  planHandoffActive, requirePlanDecision, type InputRequest, type ResolvedInput,
  type TimerRecord,
} from './workflow-types';

interface ControllerOptions {
  git?: import('./bot-git-review').BotGitReviews;
  historyCopy?: string;
  canRun?(session: ConversationSession): boolean;
  canStart?(): boolean;
  canDrain?(session: ConversationSession): boolean;
  configurationRevision?(): number;
  userSettings?(): UserSettings;
  folderBotProfile?(): Run['folderBotProfile'];
  credentialConversationHost?: BotCredentialHost;
  credentialAutomaticHost?: BotCredentialHost;
  credentialPermissionCeiling?: CredentialPolicy;
  independent?(session: ConversationSession): (() => void) | Promise<() => void>;
  /** Capture mutable inputs synchronously, before returning the save promise. */
  save(sessions: ConversationSession[], activeId: string): Promise<void>;
  saveNavigation?(updates: ConversationSession[], activeId?: string): Promise<void>;
  changed(sessionId?: string): void;
  log(message: string): void;
}
type CredentialPolicy = UserSettings['agent']['permissionPolicy'];
interface RunTask {
  sessionId: string; credentialInput?: true; credentialPolicy?: CredentialPolicy; credentialRequests?: Set<string>;
  cancelled: boolean; stopping?: boolean; retiring?: boolean; cancelConfirmed?: boolean; parking?: true; agentReady?: true;
  admittedInputs?: WeakSet<ConversationQueuedInput>;
  compactions?: Map<number, { requestId: string; taskId: number }>;
  finished: Promise<void>;
}
interface PendingSave { promise: Promise<void>; resolve(): void; reject(error: unknown): void }
const isLiveInput = (request?: InputRequest): boolean => !!(request?.credential || request?.credentialUse) || request?.metadata?.type === 'tool-approval' && request.metadata.live === true;
type ForkIsolation = { replacements: { from: string; to: string }[]; files: Attachment[]; empty?: true };
function pendingAgentInput(turn: AgentSessionSnapshot['turns'][number]): boolean {
  // Reports can remain queued after the parent's run has failed. They are saved
  // results, not an executing turn or a user input awaiting admission.
  return turn.status === 'placed' || turn.status === 'queued' && turn.mode !== 'report' && !turn.hiddenInput;
}
function agentWorkActive(owner: ConversationSession): boolean {
  const agent = owner.agent;
  return agent ? !!agent.tasks.length || agent.foreground || agent.turns.some(pendingAgentInput) || planHandoffActive(owner) : !!owner.activeRunId;
}
function hasAgentOwner(session: ConversationSession): boolean {
  // A worker may have restored previous input history and stopped before
  // submitting the current request. History alone has no worker to reattach.
  return !!session.agent?.turns.some(turn => turn.reason !== 'startup_failed');
}
function forkReferences<T>(value: T, result: ForkIsolation): T {
  const replacements = [...result.replacements].sort((a, b) => b.from.length - a.from.length);
  const files = new Map(result.files.map(file => [file.id, file]));
  const rewrite = (item: unknown): unknown => {
    if (typeof item === 'string') return replacements.reduce((text, pair) => text.split(pair.from).join(pair.to), item);
    if (Array.isArray(item)) return item.map(rewrite);
    if (!item || typeof item !== 'object') return item;
    const object = Object.fromEntries(Object.entries(item).map(([key, value]) => [key, rewrite(value)]));
    return typeof object.id === 'string' && typeof object.mimeType === 'string' && files.has(object.id) ? files.get(object.id) : object;
  };
  return rewrite(value) as T;
}

function forkSessionId(identity: unknown[]): string {
  const hash = createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 32);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20)}`;
}

function copyForkMessages(messages: ConversationMessage[], result: ForkIsolation): ConversationMessage[] {
  return forkReferences(messages, result).map(message => ({
    id: globalThis.crypto.randomUUID(), role: message.role, content: message.content,
    createdAt: message.createdAt, entryId: message.entryId, entrypointId: message.entrypointId, model: message.model, durationMs: message.durationMs,
    ...(message.role === 'assistant' ? { status: ['running', 'waiting_for_input', 'sending'].includes(message.status ?? '') ? 'failed' : message.status,
      error: message.error, items: message.items?.filter(item => item.metadata?.kind !== 'agent-session') } : message.status === 'steer' ? { status: 'steer' } : {}),
    attachments: message.attachments, references: message.references, files: message.files,
  }));
}

export class ConversationController {
  readonly sessions: ConversationSession[];
  activeId: string;
  private readonly historyUpdates = new HistoryUpdates();
  private readonly tasks = new Map<string, RunTask>();
  private readonly credentialPrompts = new Map<string, { runId: string; answer: ConversationMessage; request: InputRequest; abort: AbortController }>();
  private readonly credentialScopes = new Map<string, string>();
  private readonly hostCredentialStates = new WeakMap<InputRequest, 'processing' | 'waiting' | 'unavailable'>();
  private disposed = false;
  private readonly reloading = new Map<string, Promise<void>>();
  private readonly removing = new Set<string>();
  private readonly draining = new Map<string, { input: ConversationQueuedInput; done: Promise<void> }>();
  private readonly promoting = new Map<string, { id: string; done: Promise<void> }>();
  private readonly stopVersions = new WeakMap<ConversationSession, number>();
  private readonly sessionRevisions = new WeakMap<ConversationSession, number>();
  private readonly isolating = new Map<string, Promise<ForkIsolation | undefined>>();
  private readonly agentWaiters = new Map<string, { ownerId: string; targetId?: number; requestId: string; promise: Promise<AgentSessionReceipt>; resolve(receipt: AgentSessionReceipt): void; reject(error: Error): void }>();
  private agentSave?: ReturnType<typeof setTimeout>;
  private saving = false;
  private pendingSave?: PendingSave;

  constructor(readonly project: Project, private readonly runtime: Runtime, saved: { sessions?: ConversationSession[]; activeId?: string; selectionVersion?: number }, private readonly options: ControllerOptions) {
    this.sessions = (saved.sessions ?? []).filter((entry) => typeof entry.id === 'string' && typeof entry.title === 'string' && Array.isArray(entry.messages));
    if (!this.sessions.length) { this.sessions.push(this.blank()); }
    // Durable turns may have committed after the last Web message checkpoint.
    // Reconcile them before deciding which messages need execution recovery.
    this.restoreAgentState();
    this.restoreInterruptedSessions(this.sessions);
    // Legacy histories could retain the first ID even after navigating elsewhere.
    const latest = this.sessions.reduce((latest, entry) => entry.updatedAt! >= latest.updatedAt! ? entry : latest);
    this.activeId = saved.selectionVersion === 1 && this.sessions.some(entry => entry.id === saved.activeId) ? saved.activeId! : latest.id;
    if (archivedConversation(project, this.current)) {
      const next = this.blank();
      this.sessions.push(next);
      this.activeId = next.id;
    }
  }
  /** Called for persisted sessions that no live execution in this process owns. */
  restoreInterruptedSessions(sessions: ConversationSession[]): void {
    for (const entry of sessions) {
      entry.createdAt ??= entry.messages[0]?.createdAt ?? 0;
      entry.updatedAt ??= entry.messages.at(-1)?.createdAt ?? entry.createdAt;
      delete entry.activeRunId;
      if (archivedConversation(this.project, entry)) continue;
      entry.queuedInputs ??= [];
      if (entry.queuedInputs.length) entry.queuePaused = true;
      const agent = this.project.conversation?.durable?.enabled
        ? this.sessions.find(session => session.id === (entry.agentOwnerId ?? entry.id))?.agent : undefined;
      const interrupted = !!agent?.tasks.some(task => !task.kind.startsWith('pi.'));
      if (interrupted) {
        entry.agentInterrupted = true; entry.queuePaused = true;
        for (const input of entry.queuedInputs) input.hostQueued = true;
        for (const pending of entry.agentCommands ?? []) if (pending.command.type === 'submit') {
          const input = entry.agentInputs?.[pending.command.requestId];
          if (input && !entry.queuedInputs.some(item => item.id === input.id)) entry.queuedInputs.push({ ...input, hostQueued: true });
        }
        entry.agentCommands = [];
      }
      for (const message of entry.messages) {
        if (this.clearLiveInput(message) && !message.pendingInput && ['waiting_for_input', 'running'].includes(message.status ?? '')) {
          message.status = 'aborted'; message.recovering = false; message.error = t("Run interrupted");
        }
        if (message.planHandoffId && !message.cancelRequested && message.status === 'waiting_for_input') message.status = 'running';
        if (message.status === 'running') {
          if (interrupted) { message.status = 'aborted'; message.recovering = false; message.error = t('Run interrupted'); continue; }
          if (message.cancelRequested) { message.status = 'aborted'; message.pendingInput = undefined; }
          else if (this.project.conversation?.recovery?.enabled && (message.runId && message.args
            || agent?.turns.some(turn => turn.requestId === message.sessionRequestId
              && turn.conversationId === (message.sessionConversationId ?? entry.agentConversationId ?? agent.conversationId)
              && pendingAgentInput(turn)))) {
            message.recovering = true; message.error = undefined;
            if (this.project.conversation?.recovery?.startup === "manual") { entry.recoveryPaused = true; entry.queuePaused = true; }
          }
          else { message.status = message.pendingInput ? 'waiting_for_input' : 'aborted'; message.error = t("Run interrupted"); }
        }
      }
    }
  }
  replace(saved: { sessions?: ConversationSession[]; activeId?: string; selectionVersion?: number }): void {
    if (this.tasks.size) throw new Error('Stop executions before replacing runtime history.');
    const restored = new ConversationController(this.project, this.runtime, saved, this.options);
    this.credentialScopes.clear();
    this.sessions.splice(0, this.sessions.length, ...restored.sessions); this.activeId = restored.activeId;
  }
  get current(): ConversationSession { return this.sessions.find((entry) => entry.id === this.activeId)!; }
  get running(): boolean { return sessionRunning(this.current); }
  get hasRuns(): boolean { return this.tasks.size > 0; }
  get reloadBusy(): boolean {
    if (this.sessions.some(session => sessionRunning(session) || session.messages.some(message => message.pendingInput))) return true;
    if (!this.project.conversation?.durable?.enabled || !this.project.conversation.recovery?.enabled) return this.hasRuns;
    if (this.agentWaiters.size || this.draining.size || this.promoting.size || this.credentialPrompts.size) return true;

    for (const [runId, task] of this.tasks) if (!this.idleAgent(runId, task)) return true;
    return false;
  }
  private idleAgent(runId: string, task: RunTask): boolean {
    // An idle snapshot from storage is not proof that the new worker has settled.
    if (!task.agentReady || task.cancelled || task.stopping || task.parking) return false;
    const owner = this.sessions.find(session => session.id === task.sessionId);
    const agent = owner?.agent;
    const anchor = owner?.messages.find(message => message.runId === runId);
    if (!agent || !anchor || !messageSettled(anchor) || anchor.recovering) return false;
    if (agent.foreground || agent.contexts.some(context => context.foreground) || agent.tasks.length || agent.turns.some(pendingAgentInput)) return false;
    return !this.sessions.some(session => (session.agentOwnerId ?? session.id) === task.sessionId
      && (session.agentCommands?.length || this.admitted(session) || session.messages.some(message => message.pendingInput || message.submittingInput || message.cancelRequested || message.recovering)));
  }
  /** Park only idle, resumable workers. Their final save still needs the execution lease. */
  parkIdleAgent(id: string): Promise<void> | undefined {
    if (this.disposed || !this.runtime.suspend || !this.project.conversation?.durable?.enabled || !this.project.conversation.recovery?.enabled) return;
    const owner = this.sessions.find(session => session.id === id);
    const runId = owner?.activeRunId;
    if (!runId || owner.origin || this.reloading.has(id)) return;
    const task = this.tasks.get(runId);
    if (!task || !this.idleAgent(runId, task)) return;
    if ([...this.agentWaiters.values()].some(waiter => waiter.ownerId === id)
      || [...this.credentialPrompts.values()].some(prompt => prompt.runId === runId)
      || this.sessions.some(session => (session.agentOwnerId ?? session.id) === id && (session.queuedInputs?.length
        || this.draining.has(session.id) || this.promoting.has(session.id) || this.isolating.has(session.id) || this.removing.has(session.id)))) return;
    task.parking = true;
    this.runtime.suspend(runId);
    return task.finished;
  }
  get executingIds(): Set<string> { return new Set([...this.tasks.values()].map(task => task.sessionId)); }
  private blank(id: string = globalThis.crypto.randomUUID()): ConversationSession {
    const now = Date.now();
    return { id, ...(this.options.historyCopy && {historyCopy:this.options.historyCopy}), engine: this.project.conversation?.engine, title: t("New conversation"), createdAt: now, updatedAt: now, messages: [], parameterValues: {}, toolPermissionPolicies: {}, queuedInputs: [], draft: { text: '', attachments: [] } };
  }
  persist(): Promise<void> {
    if (!this.pendingSave) {
      let resolve!: () => void, reject!: (error: unknown) => void;
      const promise = new Promise<void>((done, failed) => { resolve = done; reject = failed; });
      this.pendingSave = { promise, resolve, reject };
    }
    const pending = this.pendingSave;
    if (!this.saving) void this.flushSaves();
    return pending.promise;
  }
  private async flushSaves(): Promise<void> {
    this.saving = true;
    while (this.pendingSave) {
      const pending = this.pendingSave; this.pendingSave = undefined;
      try {
        clearTimeout(this.agentSave); this.agentSave = undefined;
        // The writer captures only the sessions it can persist when ready.
        await this.options.save(this.sessions, this.activeId);
        pending.resolve();
      } catch (error) { pending.reject(error); }
    }
    this.saving = false;
  }
  recover(hostSession?: ConversationSession): void {
    if (!this.project.conversation?.recovery?.enabled || this.disposed || this.options.canStart?.() === false) return;
    for (const entry of this.sessions) {
      if (hostSession ? entry !== hostSession : entry.origin === 'host') continue;
      if (archivedConversation(this.project, entry) || entry.agentOwnerId || entry.recoveryPaused) continue;
      if (entry.agentInterrupted) continue;
      if (entry.activeRunId) continue;
      if (entry.messages.some(message => message.cancelRequested)) {
        if (!this.options.canRun || this.options.canRun(entry)) void this.stop(entry).catch(error => this.options.log(String(error)));
        continue;
      }
      // The durable tool is still present while parked. Only an explicit answer may resume it.
      if (entry.messages.some(message => message.pendingInput && !message.submittingInput)) continue;
      const answer = entry.messages.find(message => message.role === 'assistant' && message.status === 'running' && message.recovering && !message.cancelRequested);
      if (!answer) {
        const anchor = this.agentAnchor(entry);
        // Stored forks run through the history API. Resuming an executor while
        // its receipt is pending would race that API for the same Agent lease.
        const pendingCommands = this.sessions.some(session => (session.agentOwnerId ?? session.id) === entry.id
          && session.agentCommands?.some(({ command }) => command.type !== 'fork'));
        const activeAgent = entry.agent && (entry.agent.tasks.length || entry.agent.turns.some(pendingAgentInput));
        if (anchor && (activeAgent || pendingCommands) && (!this.options.canRun || this.options.canRun(entry))) this.start(entry, { id: anchor.id!, text: '', params: {}, attachments: [], createdAt: Date.now() }, anchor);
        continue;
      }
      // Durable replays the original stream under its stable output identities.
      const anchor = this.project.conversation?.durable?.enabled && hasAgentOwner(entry) ? this.agentAnchor(entry) : answer;
      if (anchor && (!this.options.canRun || this.options.canRun(entry))) this.start(entry, { id: anchor.id!, text: '', params: {}, attachments: [], createdAt: anchor.createdAt ?? Date.now() }, anchor);
    }
  }
  sessionRevision(session: ConversationSession): number { return this.sessionRevisions.get(session) ?? 0; }
  private bumpSession(session: ConversationSession): void {
    this.sessionRevisions.set(session, (this.sessionRevisions.get(session) ?? 0) + 1);
  }
  private changed(session?: ConversationSession): void {
    if (session) {
      this.bumpSession(session);
      if (!session.agentOwnerId) {
        for (const child of this.sessions) if (child.agentOwnerId === session.id) this.bumpSession(child);
      }
    } else {
      for (const entry of this.sessions) this.bumpSession(entry);
    }
    if (!this.disposed) { this.options.changed(session?.id); }
  }
  private currentUserSettings(): UserSettings { return parseUserSettings(this.options.userSettings?.() ?? getUserSettings()); }
  private runtimeUserSettings(settings: UserSettings): UserSettings {
    const models = settings.agent.models;
    const attributes = settings.agent.modelAttributes;
    let nextAttributes = attributes;
    if (attributes && models?.some(model => model.source === 'system' && attributes[model.id]?.cost !== undefined)) {
      // Match parseCustomModelAttributes() null-prototype maps so isDeepStrictEqual
      // does not treat hydrated parseUserSettings() output as changed.
      const stripped: Record<string, Readonly<import('steamharness').AgentModelAttributes>> = Object.create(null);
      for (const [id, entry] of Object.entries(attributes)) {
        const system = models.some(model => model.id === id && model.source === 'system');
        if (system && entry.cost !== undefined) {
          const { cost: _displayCost, ...rest } = entry;
          if (Object.keys(rest).length) stripped[id] = rest;
        } else {
          stripped[id] = entry;
        }
      }
      nextAttributes = Object.keys(stripped).length ? stripped : undefined;
    }
    if (!settings.agent.unavailableSystemModels && nextAttributes === attributes) return settings;
    const { unavailableSystemModels: _displayOnly, modelAttributes: _prevAttributes, ...agent } = settings.agent;
    return { ...settings, agent: { ...agent, ...(nextAttributes ? { modelAttributes: nextAttributes } : {}) } };
  }
  private settingsChanged(owner: ConversationSession, profile = this.options.folderBotProfile?.()): boolean {
    if (!owner.agentParameters) return false;
    if (!isDeepStrictEqual(owner.agentParameters.folderBotProfile, profile)) return true;
    const current = this.runtimeUserSettings(this.currentUserSettings());
    const saved = owner.agentParameters.userSettings && this.runtimeUserSettings(owner.agentParameters.userSettings);
    if (saved?.agent.models === undefined || current.agent.models === undefined) return !isDeepStrictEqual(saved, current);
    // Persisted history omits credentials. Restore the matching reference before
    // comparing so resuming an approval cannot retire an unchanged model owner.
    try {
      const previous = this.runtimeUserSettings(parseUserSettings(hydrateUserSettings(saved, current)));
      if (isDeepStrictEqual(previous, current)) return false;
      // A live worker keeps its snapshot until idle. Reordering the host catalog
      // must not block a parent input when the effective model is unchanged.
      if (!owner.activeRunId || !owner.agent || !agentWorkActive(owner) || previous.agent.permissionPolicy !== current.agent.permissionPolicy) return true;
      const { args, entrypointId } = owner.agentParameters;
      const field = projectParameters(this.project, entrypointId).fields.find(field => field.name === 'model' && field.userSetting?.key === 'agent.model');
      if (!field?.flag) return true;
      const index = args.indexOf(field.flag);
      const selected = (settings: UserSettings) => settings.agent.models?.find(model =>
        (this.project.agentModelPolicy?.allowThirdParty !== false || model.source === 'system') && (index < 0 || model.id === args[index + 1]));
      const model = selected(previous);
      return !model || !isDeepStrictEqual(model, selected(current))
        || !isDeepStrictEqual(previous.agent.modelAttributes?.[model.id], current.agent.modelAttributes?.[model.id]);
    }
    catch { return true; }
  }
  private inputConfigurationChanged(owner: ConversationSession, input: Pick<ConversationQueuedInput, 'allowBotArtifactPublish' | 'allowBotCredentialInput' | 'configurationSelection' | 'botOrigin'>,
    profile = this.options.folderBotProfile?.()): boolean {
    const previous = owner.agentParameters;
    return !!previous && (!isDeepStrictEqual(previous.botOrigin, input.botOrigin) || previous.allowBotArtifactPublish !== input.allowBotArtifactPublish
      || previous.allowBotCredentialInput !== input.allowBotCredentialInput || this.settingsChanged(owner, profile)
      || previous.configurationRevision !== this.options.configurationRevision?.()
      || !!input.configurationSelection && !isDeepStrictEqual(previous.configurationSelection, input.configurationSelection));
  }
  private workflowSettingsChanged(owner: ConversationSession, entrypointId: string | undefined, args: string[]): boolean {
    const previous = owner.agentParameters;
    return !!previous && (!isDeepStrictEqual(previous.args, args) || previous.entrypointId !== entrypointId
      || !isDeepStrictEqual(previous.policies, owner.toolPermissionPolicies ?? {}));
  }
  async create(force = false): Promise<void> {
    const blank = force ? undefined : this.sessions.find((entry) => !entry.origin && !archivedConversation(this.project, entry) && !entry.forkSource && !entry.agent && !entry.agentOwnerId && !entry.messages.length && !entry.activeRunId && !entry.queuedInputs?.length && !entry.draft?.text && !entry.draft?.attachments.length && !entry.draft?.references?.length);
    const next = blank ?? this.blank();
    next.updatedAt = Date.now();
    if (blank) { this.sessions.splice(this.sessions.indexOf(blank), 1); }
    this.sessions.push(next);
    this.activeId = next.id; this.changed(); await this.persist();
  }
  async select(id: string): Promise<void> {
    if (!this.sessions.some((entry) => entry.id === id)) { return; }
    this.activeId = id; this.changed(); await this.persist();
  }
  async navigate(id: string, updates: ConversationDraftUpdate[], select = true, origin?: ConversationSession['origin'], dependencyBinding?:string): Promise<void> {
    const known = new Set(this.sessions.map(entry => entry.id));
    for (const update of updates) {
      if (!known.has(update.id) && !update.create) { throw new Error(t("Conversation no longer exists.")); }
      known.add(update.id);
    }
    if (!known.has(id)) { throw new Error(t("Conversation no longer exists.")); }
    const changed: ConversationSession[] = [];
    const before = this.sessions.length;
    for (const update of updates) {
      let entry = this.sessions.find(entry => entry.id === update.id);
      // Client-assigned IDs make recovery safe when a navigation response was lost.
      if (!entry) { entry = { ...this.blank(update.id), ...(origin && { origin }), ...(dependencyBinding && {dependencyBinding}) }; this.sessions.push(entry); }
      entry.draft = { ...update.draft, attachments: [...update.draft.attachments] };
      this.bumpSession(entry);
      changed.push(entry);
    }
    if (select) this.activeId = id;
    if (this.sessions.length !== before) this.changed();
    if (this.options.saveNavigation) await this.options.saveNavigation(changed, select ? id : undefined);
    else await this.persist();
  }
  async rename(id: string, title: string): Promise<void> {
    const entry = this.sessions.find((entry) => entry.id === id);
    if (!entry || !title.trim()) { return; }
    entry.title = title.trim().slice(0, 160); this.changed(); await this.persist();
  }
  setPinned(id: string, pinned: boolean): Promise<void> {
    return this.historyUpdates.setPinned(() => {
      const session = this.sessions.find(entry => entry.id === id);
      if (!session) throw new Error(t('Conversation no longer exists.'));
      return session;
    }, pinned, () => this.persist(), () => this.changed());
  }
  async remove(id: string): Promise<void> {
    if (this.removing.has(id)) { return; }
    const index = this.sessions.findIndex((entry) => entry.id === id);
    if (index < 0) { return; }
    const entry = this.sessions[index];
    this.credentialScopes.delete(id);
    this.removing.add(id);
    try {
      // Upgrade old fork views before deleting either end of their shared host.
      await this.ensureIndependentFork(entry);
      for (const fork of this.sessions.filter(session => session.agentOwnerId === entry.id)) await this.ensureIndependentFork(fork);
      if (entry.agentOwnerId) {
        const owner = this.owner(entry);
        const descendants = new Set([entry.agentConversationId]);
        let count = -1;
        while (count !== descendants.size) {
          count = descendants.size;
          for (const conversation of owner.agent?.conversations ?? []) {
            if (conversation.parentId !== undefined && conversation.forkEntryId === undefined && descendants.has(conversation.parentId)) descendants.add(conversation.id);
          }
        }
        const views = this.sessions.filter(session => session.agentOwnerId === owner.id && descendants.has(session.agentConversationId));
        await this.agentCommand(entry.id, { type: 'delete', requestId: globalThis.crypto.randomUUID() });
        for (const view of views) {
          await this.runtime.deleteConversation(this.project, view.id);
          this.sessions.splice(this.sessions.indexOf(view), 1);
        }
        if (views.some(view => view.id === this.activeId)) this.activeId = owner.id;
        this.changed(); await this.persist(); return;
      }
      const task = entry.activeRunId && this.tasks.get(entry.activeRunId);
      // Offline deletion cancels persisted work directly; reopening a settled
      // workflow just to stop it can require unavailable models or approvals.
      if (task || entry.messages.some(message => message.pendingInput || message.cancelRequested || message.recovering)) await this.stop(entry, undefined, { terminateWorker: true });
      for (const child of this.sessions.filter(session => session.agentOwnerId === entry.id)) {
        await this.runtime.deleteConversation(this.project, child.id);
        this.sessions.splice(this.sessions.indexOf(child), 1);
      }
      await this.runtime.deleteConversation(this.project, id);
      this.sessions.splice(this.sessions.indexOf(entry), 1);
      if (!this.sessions.length) { this.sessions.push(this.blank()); }
      if (!this.sessions.some(session => session.id === this.activeId)) { this.activeId = this.sessions.at(-1)!.id; }
      this.changed(); await this.persist();
    } finally { this.removing.delete(id); }
  }
  async updateDraft(id: string, text: string, attachments: Attachment[], editingQueueId?: string, references?: PathReference[]): Promise<void> {
    const entry = this.sessions.find((entry) => entry.id === id);
    if (!entry) { return; }
    entry.draft = { text: text.slice(0, 100_000), attachments, ...(references?.length ? { references } : {}), editingQueueId: editingQueueId ?? entry.draft?.editingQueueId };
    this.bumpSession(entry);
    if (this.options.saveNavigation) await this.options.saveNavigation([entry]);
    else await this.persist();
  }
  async recordCommand(command: string, content: string, entry = this.current): Promise<void> {
    if (this.disposed || this.removing.has(entry.id) || !this.sessions.includes(entry)) { throw new Error(t("Conversation no longer exists.")); }
    await this.ensureIndependentFork(entry);
    const now = Date.now();
    entry.messages.push({ id: globalThis.crypto.randomUUID(), role: 'user', content: `/${command}`, createdAt: now },
      { id: globalThis.crypto.randomUUID(), role: 'assistant', content, status: 'success', createdAt: now });
    entry.updatedAt = now; this.changed(); await this.persist();
  }
  // Stop can arrive while a save or configuration change is still awaiting I/O,
  // before there is an Agent command waiter to reject.
  private stopGuard(entry: ConversationSession): () => void {
    const version = this.stopVersions.get(entry);
    return () => {
      if (this.stopVersions.get(entry) !== version) throw Object.assign(new Error(t('Stopped')), { code: 'AGENT_COMMAND_CANCELLED' });
    };
  }
  async send(input: Omit<ConversationQueuedInput, 'id' | 'createdAt'>, entry = this.current, preserveDraft = false, requestId?: string, mode: 'steer' | 'followUp' | 'reject' = 'followUp', editingQueueId?: string): Promise<void> {
    this.assertCurrentEngine(entry);
    if (this.options.canStart?.() === false) throw new Error(t('Project data is unavailable. Follow the Server setup guidance and choose Check again.'));
    const parameters = projectParameters(this.project, input.entrypointId);
    validateProjectValues(parameters.fields, input.params, input.states);
    if (this.disposed || this.removing.has(entry.id) || !this.sessions.includes(entry)) { throw new Error(t("Conversation no longer exists.")); }
    const checkStop = this.stopGuard(entry);
    const isolation = await this.ensureIndependentFork(entry);
    checkStop();
    const draining = this.draining.get(entry.id);
    const fromQueue = draining?.input === input;
    if (draining && !fromQueue && (draining.input.requestId ?? draining.input.id) === requestId) return draining.done;
    const promotion = this.promoting.get(entry.id);
    if (mode === 'followUp' && promotion && promotion.id === requestId) return promotion.done;
    if (isolation) input = forkReferences(input, isolation);
    if (this.project.projectType !== 'bot' && input.text) { this.rawArgs(input.text); }
    if (this.project.projectType === 'bot' && !input.text.trim() && !input.attachments.length && !input.references?.length) { return; }
    if (this.project.conversation?.folderSelection?.enabled) {
      if (entry.messages.length && input.workdir && input.workdir !== entry.workdir) {
        throw new Error(t('The conversation folder is already fixed. Start a new conversation to choose another folder.'));
      }
      if (!entry.messages.length && input.workdir) entry.workdir = input.workdir;
      if (entry.workdir) input = { ...input, workdir: entry.workdir };
    } else if (input.workdir) {
      delete input.workdir;
    }
    const id = requestId ?? globalThis.crypto.randomUUID();
    const queued: ConversationQueuedInput = { ...input, id, requestId: id, createdAt: Date.now(), params: { ...input.params }, attachments: [...input.attachments] };
    const compact = compactionInput(input);
    if (compactionAccepted(entry, queued, id) || entry.messages.some(message => message.id === id || message.sessionRequestId === id || message.input?.requestId === id)
      || entry.queuedInputs?.some(item => item.id === id || item.requestId === id) || this.admitted(entry, id)) return;
    const editingId = editingQueueId ?? (input.botOrigin ? undefined : entry.draft?.editingQueueId);
    if (editingId) {
      const original = entry.queuedInputs?.find(item => item.id === editingId);
      if (!original) throw new Error(t('Queued message no longer exists.'));
      if (compact && original.compactControl) queued.compactControl = original.compactControl;
    }
    if (this.project.conversation?.durable?.enabled && (entry.agent || entry.activeRunId || entry.agentOwnerId)) {
      const owner = this.owner(entry);
      if (owner.agentInterrupted) await this.agentCommand(owner.id, { type: 'snapshot', requestId: `interrupt:${id}` });
      checkStop();
      if (owner.messages.some(message => message.pendingInput)) throw new Error(t("Awaiting confirmation"));
      const folderBotProfile = this.options.folderBotProfile?.();
      const configChanged = this.inputConfigurationChanged(owner, input, folderBotProfile);
      delete queued.configurationPending;
      delete queued.hostQueued;
      if (mode === 'followUp' && (this.promoting.has(entry.id) || this.agentBusy(entry) || compact && agentWorkActive(owner)
        || !fromQueue && (draining || entry.queuedInputs?.length && (compact || editingId || this.queueCanContinue(entry))))) {
        if (!this.project.conversation?.inputQueue?.enabled) throw new Error(t('The current session is running.'));
        queued.hostQueued = true;
        if (configChanged) queued.configurationPending = true;
        const index = editingId ? entry.queuedInputs!.findIndex(item => item.id === editingId) : -1;
        if (index >= 0) { queued.id = entry.queuedInputs![index].id; entry.queuedInputs![index] = queued; }
        else (entry.queuedInputs ??= []).push(queued);
        // The edit can arrive before the separate draft save. Retire only the
        // submitted edit so that it cannot hold the queue or clear a new draft.
        if (!preserveDraft || editingId && entry.draft?.editingQueueId === editingId) entry.draft = { text: '', attachments: [] };
        this.changed(); await this.persist(); this.drain(entry); return;
      }
      const args = projectParamArgs(parameters.fields, input.params, input.states);
      if (configChanged) {
        if (agentWorkActive(owner)) {
          if (mode === 'reject' && this.promoting.has(entry.id)) throw new Error(t('Wait for active tasks before changing session settings.'));
          (entry.queuedInputs ??= []).push({ ...queued, hostQueued: true, configurationPending: true });
          if (!preserveDraft) entry.draft = { text: '', attachments: [] };
          this.changed(); await this.persist(); return;
        }
        await this.reloadConfiguration(owner, true);
        checkStop();
      }
      const planIndex = args.indexOf('--plan');
      const planning = planIndex >= 0 && args[planIndex + 1] !== 'false';
      const forkEffort = !planning && await this.configureForkEffort(entry, owner, input, args, id);
      checkStop();
      if (planning || (!forkEffort && this.workflowSettingsChanged(owner, input.entrypointId, args))) {
        if (!owner.agent || agentWorkActive(owner)) throw new Error(t('Wait for active tasks before changing session settings.'));
        if (entry !== owner) throw new Error(t('Change workflow settings in the main conversation.'));
        await this.retireAgentOwner(owner);
        checkStop();
        if (planning) {
          // Each Plan input needs a workflow that can pause, even after another Plan turn.
          if (!preserveDraft) entry.draft = { text: '', attachments: [] };
          this.start(entry, queued); await this.persist(); return;
        }
        owner.agentParameters = { userSettings: this.currentUserSettings(), folderBotProfile, configurationRevision: this.options.configurationRevision?.(), args, entrypointId: input.entrypointId, policies: JSON.parse(JSON.stringify(owner.toolPermissionPolicies ?? {})) };
      }
      if (owner.agentParameters) {
        owner.agentParameters.botOrigin = input.botOrigin;
        owner.agentParameters.configurationSelection = input.configurationSelection;
        owner.agentParameters.folderBotProfile = folderBotProfile;
        owner.agentParameters.allowBotArtifactPublish = input.allowBotArtifactPublish;
        owner.agentParameters.allowBotCredentialInput = input.allowBotCredentialInput;
      }
      if (compact) {
        await this.agentCommand(entry.id, { type: 'compact', requestId: queued.id }, undefined, input.configurationSelection);
      } else {
        // The running Agent transport takes image bytes only; other files remain readable by path.
        const { media, paths } = conversationAttachmentInputs(input.attachments, this.project.conversation?.attachments, true);
        (entry.agentInputs ??= {})[queued.id] = queued;
        const command = { type: 'submit' as const, requestId: queued.id, prompt: conversationPrompt(input.text, input.references, paths), mode };
        try {
          if (queued.botOrigin && mode === 'followUp' && !fromQueue) {
            // A project waits for the durable host command, not for user-defined
            // prepareInput in a resident Agent. Native sends still wait for Core.
            await new Promise<void>((resolve, reject) => {
              let stored = false;
              const committed = () => { stored = true; this.changed(); resolve(); };
              void this.agentCommand(entry.id, command, media.images, input.configurationSelection, undefined, committed)
                .then(() => resolve(), error => {
                  if (!stored) { reject(error); return; }
                  if (this.disposed || !this.sessions.includes(entry) || retryableAgentCommandError(error)) return;
                  this.failEntryInput(entry,queued,error);
                  this.changed(); return this.persist();
                }).catch(error => this.options.log(`Bot entry persistence: ${String(error)}`));
            });
          } else await this.agentCommand(entry.id, command, media.images, input.configurationSelection);
        }
        catch (error) {
          if (!entry.agentCommands?.some(item => item.command.requestId === queued.id)) { delete entry.agentInputs[queued.id]; await this.persist(); }
          throw error;
        }
      }
      if (!preserveDraft) entry.draft = { text: '', attachments: [] };
      this.changed(); await this.persist(); return;
    }
    // Manual startup pauses unfinished execution, not every later queue pause.
    // A failed bootstrap may have no Agent yet; explicit input must still start.
    const waiting = entry.recoveryPaused
      || entry.messages.some((message) => message.pendingInput || message.cancelRequested || message.recovering);
    if (entry.activeRunId || waiting || mode === 'followUp' && this.promoting.has(entry.id) || entry.queuedInputs?.length && (compact || editingId || this.queueCanContinue(entry))) {
      if (!this.project.conversation?.inputQueue?.enabled) { throw new Error(t("The current session is running.")); }
      if (editingId) {
        const index = entry.queuedInputs!.findIndex((item) => item.id === editingId);
        if (index >= 0) { queued.id = entry.queuedInputs![index].id; entry.queuedInputs![index] = queued; }
        else { entry.queuedInputs!.push(queued); }
      } else { (entry.queuedInputs ??= []).push(queued); }
      if (!preserveDraft || editingId && entry.draft?.editingQueueId === editingId) entry.draft = { text: '', attachments: [] };
      this.changed(); await this.persist();
      if (!entry.activeRunId && !waiting) { this.drain(entry); }
      return;
    }
    if (!preserveDraft) { entry.draft = { text: '', attachments: [] }; }
    this.start(entry, queued); await this.persist();
  }
  private start(entry: ConversationSession, input: ConversationQueuedInput, answer?: ConversationMessage): void {
    if (entry.activeRunId) return;
    this.assertCurrentEngine(entry);
    // Run IDs also key the worker and cancellation maps across conversations.
    const existing = this.tasks.get(answer?.runId ?? input.id);
    if (existing && existing.sessionId !== entry.id) throw new Error('The request ID is already running in another conversation.');
    if (this.options.canRun && !this.options.canRun(entry)) throw new Error(t('This conversation is open or running in another window. You can read it here or start a new conversation.'));
    const resumeConfiguration = !!answer && !input.configurationSelection;
    if (answer?.submittingInput?.request?.metadata?.type === 'agent-plan-approval' && this.project.conversation?.durable?.enabled) {
      answer.planHandoffId = answer.submittingInput.requestId;
    }
    const resumeAgent = !!answer && this.project.conversation?.durable?.enabled === true && hasAgentOwner(entry)
      && !answer.pendingInput && !answer.submittingInput && !answer.planHandoffId;
    const parameters = projectParameters(this.project, input.entrypointId);
    const args = projectParamArgs(parameters.fields, input.params, input.states);
    if (this.project.projectType === 'bot') {
      const { media, paths } = conversationAttachmentInputs(input.attachments, this.project.conversation?.attachments);
      args.push('--message', conversationPrompt(input.text, input.references, paths));
      for (const [flag, files] of [
        ['--images', media.images], ['--videos', media.videos], ['--files', media.files],
      ] as const) { if (files.length) { args.push(flag, JSON.stringify(files.map(({ previewUrl: _, ...reference }) => reference))); } }
    } else if (input.text) { args.push(...this.rawArgs(input.text)); }
    if (!answer) {
      const folderBotProfile = this.options.folderBotProfile?.();
      if (this.project.conversation?.durable?.enabled) entry.agentParameters = { userSettings: this.currentUserSettings(), folderBotProfile, allowBotArtifactPublish: input.allowBotArtifactPublish, allowBotCredentialInput: input.allowBotCredentialInput, configurationRevision: this.options.configurationRevision?.(), configurationSelection: input.configurationSelection, args: projectParamArgs(parameters.fields, input.params, input.states), entrypointId: input.entrypointId, policies: JSON.parse(JSON.stringify(entry.toolPermissionPolicies ?? {})) };
      // Titles for background invocations are supplied by their host.
      if (!entry.messages.length && entry.origin !== 'host') { entry.title = (input.text || input.attachments[0]?.name || input.references?.[0]?.name || t("Workflow run")).slice(0, 80); }
      entry.messages.push({ id: globalThis.crypto.randomUUID(), role: 'user', content: input.text || '', attachments: input.attachments, references: input.references, args, input, entrypointId: input.entrypointId, createdAt: Date.now() });
      answer = { userSettings: this.currentUserSettings(), folderBotProfile, allowBotArtifactPublish: input.allowBotArtifactPublish, allowBotCredentialInput: input.allowBotCredentialInput, id: input.id, role: 'assistant', content: '', items: [], status: 'running', createdAt: Date.now(), model: conversationModelName(input, parameters.fields), args, entrypointId: input.entrypointId, events: [] };
      if (input.requestId && input.requestId !== input.id) answer.sessionRequestId = input.requestId;
      answer.botOrigin = input.botOrigin;
      if (entry.agentParameters) entry.agentParameters.botOrigin = input.botOrigin;
      answer.runId = answer.id;
      answer.configurationSelection = input.configurationSelection;
      entry.messages.push(answer);
    }
    const configurationSelection = input.configurationSelection ?? (resumeAgent ? entry.agentParameters?.configurationSelection : answer.configurationSelection);
    const origin = resumeAgent && entry.agentParameters ? entry.agentParameters.botOrigin : answer.botOrigin;
    const request: Run = {
      entryCall: origin?.caller, entryChain: origin?.chain,
      userSettings: this.project.conversation?.durable?.enabled ? entry.agentParameters?.userSettings ?? answer.userSettings : answer.userSettings,
      folderBotProfile: resumeAgent && entry.agentParameters ? entry.agentParameters.folderBotProfile : answer.folderBotProfile,
      allowBotArtifactPublish: resumeAgent && entry.agentParameters ? entry.agentParameters.allowBotArtifactPublish : answer.allowBotArtifactPublish,
      allowBotCredentialInput: resumeAgent && entry.agentParameters ? entry.agentParameters.allowBotCredentialInput : answer.allowBotCredentialInput,
      resumeAgent,
      interruptAgent: entry.agentInterrupted === true,
      configurationSelection,
      resumeConfiguration,
      configurationRunId: this.project.conversation?.durable?.enabled ? `${answer.runId}:configuration:${entry.agentParameters?.configurationRevision ?? 0}${configurationSelection ? ':'+configurationSelection.id : ''}` : undefined,
      workdir: entry.workdir, ...(entry.gitWorktree && { gitWorktree: true }),
      project: this.project, conversationId: entry.id, args: resumeAgent && entry.agentParameters && answer.args?.includes('--message')
        ? [...entry.agentParameters.args, ...answer.args.slice(answer.args.indexOf('--message'))] : answer.args ?? args, runId: answer.runId,
      entrypointId: answer.entrypointId, toolPermissionPolicies: entry.toolPermissionPolicies,
      resolvedInputs: [...(answer.resolvedInputs ?? []), ...(answer.submittingInput ? [answer.submittingInput] : [])].map(({ resultCard: _display, ...receipt }) => receipt),
      resumeAfterRequestId: answer.submittingInput?.requestId ?? answer.planHandoffId,
      agentCommands: this.sessions.filter(session => (session.agentOwnerId ?? session.id) === entry.id).flatMap(session => session.agentCommands ?? []),
    };
    const settled = entry.agent?.turns.some(turn => turn.requestId === answer.sessionRequestId && (turn.status === 'done' || turn.status === 'unanswered'));
    if (!settled || answer.planHandoffId) { answer.status = 'running'; answer.error = undefined; delete answer.durationMs; }
    if (!answer.submittingInput) { answer.pendingInput = undefined; }
    entry.updatedAt = Date.now();
    entry.activeRunId = answer.runId;
    const task: RunTask = { sessionId: entry.id, credentialInput: request.allowBotCredentialInput,
      credentialPolicy: request.userSettings?.agent.permissionPolicy, cancelled: false, finished: Promise.resolve() };
    this.tasks.set(answer.runId!, task);
    this.changed();
    // Reattaching the durable owner is a control operation. Its bootstrap answer
    // identifies the worker, but an already settled reply is historical output.
    task.finished = this.execute(entry, answer, request, task, resumeAgent && !!settled).catch((error) => this.options.log(`Workflow persistence: ${String(error)}`));
  }
  private rawArgs(text: string): string[] {
    const raw: unknown = JSON.parse(text);
    if (!Array.isArray(raw) || !raw.every((arg) => typeof arg === 'string')) { throw new Error(t("Run arguments must be an array of strings.")); }
    return raw;
  }
  private cancelledRunError(task: RunTask): Error {
    if (task.retiring && !task.stopping && !this.disposed) {
      return Object.assign(new Error(t('Session settings changed while starting the agent. Retry sending the message.')), { code: 'AGENT_SESSION_RELOADED' });
    }
    if (this.disposed && !task.stopping) {
      return Object.assign(new Error(t('The session closed before the request started. Retry after reconnecting.')), { code: 'AGENT_SESSION_CLOSED' });
    }
    return Object.assign(new Error(t('Stopped')), { code: 'AGENT_COMMAND_CANCELLED' });
  }
  private async execute(entry: ConversationSession, answer: ConversationMessage, request: Run, task: RunTask, historical = false): Promise<void> {
    const pending = answer.pendingInput;
    let restart = false;
    try {
      await this.persist();
      if (task.cancelled || this.disposed) { throw this.cancelledRunError(task); }
      if (this.options.git && !historical && !request.entryCall && answer.id) {
        await this.options.git.begin(entry, answer.id);
        if (task.cancelled || this.disposed) throw this.cancelledRunError(task);
      }
      const llmBot = this.project.conversation?.engine === 'llm';
      let modelExecutionId: string | undefined;
      let modelRequests: NonNullable<ConversationMessage['modelRequest']> | undefined;
      // prepareInput can run before the durable session publishes its new assistant turn.
      const pendingCards = new Map<string,Map<string,OutputItem>>();
      const attachCards = () => {
        for (const [requestId,cards] of pendingCards) {
          const reply = entry.messages.find(item => item.role === 'assistant' && (item.sessionRequestId === requestId || item.id === requestId))
            ?? (!historical && requestId === answer.runId ? answer : undefined);
          if (!reply) continue;
          const items = reply.items ??= [];
          for (const item of cards.values()) {
            const index = items.findIndex(existing => existing.id === item.id);
            if (index >= 0) items[index] = item;
            else if (items.filter(existing => existing.metadata?.kind === 'entry-card').length < 32) items.push(item);
          }
          pendingCards.delete(requestId);
        }
      };
      const onEvent = (event: Record<string, unknown>) => {
        if (task.cancelled || this.disposed || this.tasks.get(answer.runId!) !== task) { return; }
        if (event.type === 'entry_presented') {
          if (entry.origin || event.runId !== request.runId || event.projectId !== this.project.id || event.entryId !== this.project.entryId) return;
          const item = entryCardItem(this.project,event.card,typeof event.requestId === "string" ? event.requestId : undefined);
          if (!item?.id || typeof event.requestId !== 'string' || event.requestId.length > 256) return;
          const cards = pendingCards.get(event.requestId) ?? new Map<string,OutputItem>();
          if ((!pendingCards.has(event.requestId) && pendingCards.size >= 32) || (!cards.has(item.id) && cards.size >= 32)) return;
          cards.set(item.id,item); pendingCards.set(event.requestId,cards);
          attachCards();
          this.changed();
          return;
        }
        const metadata = event.metadata as { type?: unknown; title?: unknown } | undefined;
        if (llmBot && event.type === 'node_started' && metadata?.type === 'llm-stream' && metadata.title === 'bot-llm-answer'
          && typeof event.executionId === 'string') { modelExecutionId = event.executionId; }
        const chunk = event.type === 'node_chunk' ? event.chunk as any : undefined;
        const sessionFrame = chunk?.item?.metadata?.kind === 'agent-session' || chunk?.itemId === 'agent-session';
        if (task.stopping) {
          if (event.type === 'agent_command_receipt') {
            this.acknowledgeAgent(entry, event.receipt as unknown as AgentSessionReceipt);
            this.changed(entry);
          } else if (event.type === 'agent_command_failed') {
            const id = String(event.requestId);
            const target = event.targetId ?? entry.agent?.conversationId;
            const error = Object.assign(new Error(String(event.message)), { code: event.code, status: event.status });
            if (!retryableAgentCommandError(error)) {
              for (const session of this.sessions.filter(session => (session.agentOwnerId ?? session.id) === entry.id)) session.agentCommands = session.agentCommands?.filter(item => item.command.requestId !== id || (item.command.targetId ?? entry.agent?.conversationId) !== target);
              for (const [key, waiter] of this.agentWaiters) if (waiter.ownerId === entry.id && waiter.requestId === id && (waiter.targetId ?? entry.agent?.conversationId) === target) {
                waiter.reject(error); this.agentWaiters.delete(key);
              }
            }
            this.changed(entry);
          } else if (event.type === 'node_chunk' && chunk?.type === 'output_item_start' && chunk.item?.metadata?.kind === 'agent-session') {
            const snapshot = chunk.item.content as AgentSessionSnapshot | undefined;
            if (snapshot && !snapshot.foreground && !snapshot.tasks.length && !snapshot.turns.some(pendingAgentInput)) {
              this.projectAgent(entry, snapshot);
              if (entry.agent === snapshot) task.agentReady = true;
              this.changed(entry);
            }
          }
          return;
        }
        // Full session frames already live in entry.agent; retaining each frame grows every saved trace.
        if (!sessionFrame && !historical) (answer.events ??= []).push(event);
        if (event.type === 'node_chunk' && !historical) answer.recovering = false;
        if (event.type === 'node_chunk') {
          if (chunk?.type === 'output_item_start' && chunk.item?.metadata?.kind === 'agent-session') {
            const snapshot = chunk.item.content;
            this.projectAgent(entry, snapshot);
            attachCards();
            if (snapshot && entry.agent === snapshot) task.agentReady = true;
          } else if (!historical && chunk?.itemId !== 'agent-session' && (!this.project.conversation?.durable?.enabled || !entry.agent || chunk?.item?.display)) {
            applyOutputChunk(answer.items ??= [], event.chunk); answer.content = outputText(answer.items);
          }
        }
        if (event.type === 'agent_command_receipt') this.acknowledgeAgent(entry, event.receipt as unknown as AgentSessionReceipt);
        if (event.type === 'agent_command_failed') {
          const id = String(event.requestId);
          const target = event.targetId ?? entry.agent?.conversationId;
          const error = Object.assign(new Error(String(event.message)), { code: event.code, status: event.status });
          if (!retryableAgentCommandError(error)) {
            for (const session of this.sessions.filter(session => (session.agentOwnerId ?? session.id) === entry.id)) session.agentCommands = session.agentCommands?.filter(item => item.command.requestId !== id || (item.command.targetId ?? entry.agent?.conversationId) !== target);
            for (const [key, waiter] of this.agentWaiters) if (waiter.ownerId === entry.id && waiter.requestId === id && (waiter.targetId ?? entry.agent?.conversationId) === target) {
              waiter.reject(error); this.agentWaiters.delete(key);
            }
          }
        }
        if (event.type === 'conversation_title_updated' && entry.origin !== 'host' && typeof event.title === 'string') { entry.title = event.title.slice(0, 160); }
        if (event.type === 'token_usage_updated' && !this.project.conversation?.durable?.enabled) {
          answer.tokenUsage = { enabled: true, display: true, run: event.usage as Record<string, unknown> };
        }
        if (event.type === 'user_input_requested') this.receiveUserInput(entry, answer, event as unknown as InputRequest);
        if (event.type === 'user_input_resolved') {
          this.resolveUserInput(entry, answer, event as unknown as ResolvedInput);
          void this.persist().catch(error => this.options.log(`Workflow persistence: ${String(error)}`));
        }
        if (event.type === 'file_created') { (answer.files ??= []).push(event.file as unknown as Attachment); }
        if (event.type === 'timer_started' || event.type === 'timer_finished') {
          const timer = event.timer as TimerRecord;
          answer.timers = [...(answer.timers ?? []).filter((entry) => entry.timerId !== timer.timerId), timer];
        }
        this.changed(entry);
      };
      const report = await (llmBot ? this.runtime.run(request, onEvent, snapshot => {
        if (this.disposed || this.tasks.get(answer.runId!) !== task || !modelExecutionId) return;
        // Keep all calls in one tool turn, but replace the trace on retry only
        // once a new dispatch actually happens.
        const previous = modelRequests?.executionId === modelExecutionId ? [...(modelRequests.previous ?? []), modelRequests.snapshot] : undefined;
        answer.modelRequest = modelRequests = { executionId: modelExecutionId, snapshot, ...(previous && { previous }) };
        this.changed();
      }) : this.runtime.run(request, onEvent));
      if (task.parking) return;
      if (task.cancelled || this.disposed) { throw this.cancelledRunError(task); }
      for (const resolved of report.resolvedUserInputs ?? []) this.resolveUserInput(entry, answer, resolved);
      if (report.status === 'waiting_for_input' && report.pendingUserInput) {
        const target = this.bindUserInput(entry, answer, report.pendingUserInput);
        if (target !== answer) { target.report = report; entry.queuePaused = true; return; }
      }
      if (historical) {
        if (report.status === 'failed') {
          const error = new Error(report.result?.error?.message ?? report.error?.message ?? t("Run failed"));
          this.failAgentTurns(entry, error.message);
          this.rejectAgentWaiters(entry.id, error);
          this.options.log(`Agent reconnection: ${error.message}`);
        }
        return;
      }
      const primaryDone = !answer.planHandoffId && entry.agent?.turns.some(turn => turn.requestId === answer.sessionRequestId && turn.status === 'done');
      answer.report = report; answer.status = primaryDone && report.status !== 'waiting_for_input' && report.status !== 'failed' ? 'success' : report.status;
      // A durable owner can outlive many replies; its report measures the
      // worker lifetime, while each projected turn already owns its duration.
      if (!entry.agent) answer.durationMs = report.durationMs;
      answer.recovering = false;
      // Paused reports omit unfinished streams; resumed reports can omit earlier input stages.
      const items = (report.output?.items ?? []).filter(item => item.metadata?.kind !== 'agent-session');
      if ((!entry.agent || report.status === 'waiting_for_input') && report.output && (report.status === 'success' || !answer.items?.length || (report.status !== 'waiting_for_input' && items.length))) {
        const preceding = new Set([...(answer.resolvedInputs ?? []), ...(answer.submittingInput ? [answer.submittingInput] : [])].flatMap(input => input.precedingOutputItemIds ?? []));
        const history = (answer.items ?? []).filter((item, index) => item.metadata?.kind === 'entry-card' || preceding.has(item.id ?? String(index)));
        const historyIds = new Set(history.map(item => item.id));
        const current = new Map(items.filter(item => item.id).map(item => [item.id, item]));
        answer.items = [...history.map(item => current.get(item.id) ?? item), ...items.filter(item => !item.id || !historyIds.has(item.id))];
        answer.content = outputText(answer.items);
      }
      answer.pendingInput = report.status === 'waiting_for_input' ? report.pendingUserInput : undefined;
      if (answer.submittingInput && report.status === 'success') { this.confirmInput(entry, answer, answer.submittingInput); }
      answer.files = [...new Map([...(answer.files ?? []), ...(report.files ?? [])].map((file) => [file.id, file])).values()];
      if (!this.project.conversation?.durable?.enabled) answer.tokenUsage = report.tokenUsage ?? answer.tokenUsage;
      answer.timers = report.timers ?? answer.timers;
      if (report.status === 'failed') {
        const data = report.result?.data;
        answer.error = report.result?.error?.message || (data && typeof data === 'object' && 'errMessage' in data && typeof data.errMessage === 'string' ? data.errMessage : t("Run failed"));
      }
      if (!primaryDone && (report.status === 'aborted' || report.status === 'timed_out')) { answer.error = report.status === 'aborted' ? t("Stopped") : t("Run timed out"); }
      if (answer.submittingInput && pending && report.status === 'failed') { answer.status = 'waiting_for_input'; answer.pendingInput = pending; }
      if (!answer.content && !answer.items?.length && report.status === 'success') { answer.content = report.result?.data === undefined ? t("Completed") : JSON.stringify(report.result.data, null, 2); }
    } catch (error) {
      if (task.parking) return;
      const setupRequired = (error as { code?: string }).code === 'PROJECT_SERVER_SETUP_REQUIRED';
      const interrupted = this.project.conversation?.recovery?.enabled && !task.cancelled
        && (this.disposed || (error as { code?: string }).code === 'STEAMHARNESS_WORKER_INTERRUPTED');
      if (setupRequired && !task.cancelled) {
        const message = error instanceof Error ? error.message : String(error);
        const recovering = !!this.project.conversation?.recovery?.enabled;
        if (historical) this.failAgentTurns(entry, message, recovering, recovering ? 'running' : 'failed');
        else { answer.status = recovering ? 'running' : 'failed'; answer.recovering = recovering; answer.error = message; }
      } else if (interrupted) {
        const managed = entry.agent?.tasks.some(task => !task.kind.startsWith('pi.'));
        answer.recoveryAttempts = (answer.recoveryAttempts ?? 0) + (this.disposed ? 0 : 1);
        // Only an unexpected worker exit under this live host resumes the
        // existing durable tree. Reopening a dead host still requires input.
        restart = !this.disposed && answer.recoveryAttempts <= 3;
        for (const session of this.sessions.filter(session => (session.agentOwnerId ?? session.id) === entry.id)) session.queuePaused = true;
        const settled = entry.agent?.turns.some(turn => turn.requestId === answer.sessionRequestId && (turn.status === 'done' || turn.status === 'unanswered'));
        if (!historical && (!settled || answer.planHandoffId)) {
          answer.status = managed && !restart ? 'aborted' : this.disposed || restart ? 'running' : 'failed';
          answer.recovering = restart || !managed;
          answer.error = restart || this.disposed ? undefined : t("Run interrupted");
        }
        if (historical && !restart && !this.disposed) this.failAgentTurns(entry, t("Run interrupted"), !managed);
      } else if (historical) {
        if (!task.cancelled) this.failAgentTurns(entry, error instanceof Error ? error.message : String(error));
        this.rejectAgentWaiters(entry.id, error instanceof Error ? error : new Error(String(error)));
        if (!task.cancelled) this.options.log(`Agent reconnection: ${String(error)}`);
      } else {
        answer.recovering = false;
        answer.error = error instanceof Error ? error.message : String(error);
        const primaryDone = !answer.planHandoffId && entry.agent?.turns.some(turn => turn.requestId === answer.sessionRequestId && turn.status === 'done');
        answer.status = task.cancelled && primaryDone ? 'success' : task.cancelled ? 'aborted' : answer.submittingInput && pending ? 'waiting_for_input' : 'failed';
        if (task.cancelled && primaryDone) answer.error = undefined;
        if (answer.status === 'waiting_for_input') { answer.pendingInput = pending; }
        else if (task.cancelled) { answer.pendingInput = undefined; }
        this.options.log(`Workflow run: ${answer.error}`);
      }
    } finally {
      if (answer.runId) this.abortCredentialPrompts(answer.runId);
      for (const reply of entry.messages) {
        if (reply !== answer && (!answer.runId || reply.runId !== answer.runId)) continue;
        if (this.clearLiveInput(reply) && !reply.pendingInput && reply.status === 'waiting_for_input') {
          reply.status = 'aborted'; reply.recovering = false; reply.error = task.stopping ? t('Stopped') : t('Run interrupted');
          this.finishDuration(reply);
        }
      }
      if (!historical) {
        if (!this.project.conversation?.durable?.enabled) {
          if (!task.cancelled && !this.disposed && answer.status === 'success') delete entry.queuePaused;
          else entry.queuePaused = true;
        } else if (this.disposed || answer.status === 'failed' || (task.cancelled && !task.retiring)) {
          entry.queuePaused = true;
        }
      }
      if (!historical && answer.status !== 'running' && answer.status !== 'failed') answer.recovering = false;
      if (!historical && answer.status !== 'running' && !answer.recovering) this.finishDuration(answer);
      if (!historical && answer.status !== 'waiting_for_input' && answer.status !== 'running') {
        answer.timers = answer.timers?.map((timer) => timer.status === 'running'
          ? { ...timer, status: 'cleared', endedAt: new Date().toISOString(), durationMs: Math.max(0, Date.now() - new Date(timer.startedAt).getTime()) }
          : timer);
      }
      if (!historical && answer.status !== 'running' && !answer.recovering) {
        delete answer.submittingInput;
        delete answer.planHandoffId;
      }
      if (task.cancelled && answer.cancelRequested) {
        try {
          if (this.project.conversation?.recovery?.enabled && !task.cancelConfirmed) await this.runtime.cancelConversation(this.project, entry.id);
          delete answer.cancelRequested;
        } catch (error) { if (!historical) answer.error = String(error); this.options.log(`Workflow cancellation: ${String(error)}`); }
      }
      if (!historical && !restart && !task.parking && !this.disposed && messageSettled(answer)) {
        await this.options.git?.finish(entry, answer, () => this.changed(entry));
      }
      if (entry.activeRunId === answer.runId) { delete entry.activeRunId; }
      if (!restart && task.stopping && entry.agent) this.settleStoppedAgent(entry);
      else if (!restart && entry.agent?.tasks.some(task => !task.kind.startsWith('pi.'))) this.pauseInterruptedAgent(entry);
      if (!restart) this.rejectAgentWaiters(entry.id, Object.assign(new Error(t('The agent session disconnected before confirming the request. Retry sending the message.')), { code: 'STEAMHARNESS_WORKER_INTERRUPTED' }));
      this.changed();
      try { await this.persist(); }
      finally { if (this.tasks.get(answer.runId!) === task) this.tasks.delete(answer.runId!); this.changed(); }
      if (restart) this.recover();
      else if (!task.cancelled && answer.status === 'success' && !this.disposed && !this.removing.has(entry.id) && !answer.pendingInput && !answer.cancelRequested) { this.drain(entry); }
    }
  }
  private owner(entry: ConversationSession): ConversationSession {
    const owner = this.sessions.find(session => session.id === (entry.agentOwnerId ?? entry.id));
    if (!owner) throw new Error(t("Conversation no longer exists."));
    return owner;
  }
  async forkConversation(source: ConversationSession, requestId: string, check: () => void): Promise<string> {
    if (!this.project.conversation?.durable?.enabled || !this.runtime.isolateAgentConversation) throw new Error(t('Conversation forking is unavailable.'));
    this.assertCurrentEngine(source);
    const id = forkSessionId(['snapshot', source.id, requestId]);
    const existing = this.sessions.find(session => session.id === id);
    if (existing) {
      if (existing.forkSource?.sessionId !== source.id) throw new Error(t('Conversation forking is unavailable.'));
      return id;
    }
    const owner = this.owner(source);
    // An unopened independent fork already has its own durable root but no live Agent snapshot.
    const targetId = source.agentConversationId ?? owner.agent?.conversationId ?? 1;
    const turns = (owner.agent?.turns ?? []).filter(turn => turn.conversationId === targetId && turn.entryId !== undefined);
    const admitted = new Set(turns.map(turn => turn.requestId));
    const history = source.messages.filter(message => {
      if (message.role === 'assistant') return message.entryId !== undefined;
      const inputId = message.sessionRequestId ?? message.input?.requestId
        ?? (message.id?.startsWith('session:') ? conversationMessageRequestId(message) : undefined);
      // Imported history has no live input identity. Keep it when branching again.
      return !inputId || admitted.has(inputId);
    });
    const fork: ConversationSession = {
      ...this.blank(id), historyCopy:source.historyCopy, origin:owner.origin, title: `${source.title} · ${t('Fork')}`, forkSource: { sessionId: source.id },
      ...(source.workdir && { workdir: source.workdir, gitWorktree: source.gitWorktree }),
      parameterValues: structuredClone(source.parameterValues ?? {}), toolPermissionPolicies: structuredClone(source.toolPermissionPolicies ?? {}),
    };
    const release = await this.options.independent?.(fork);
    try {
      check();
      const fileIds = [...new Set(JSON.stringify(history).match(/wf_[a-f0-9]{32}/g) ?? [])];
      // Export reads committed storage while the source owner keeps its writer and scheduler.
      const allowEmptySource = !owner.agent && (!owner.forkSource || !owner.messages.length);
      const result = await this.runtime.isolateAgentConversation(this.project, owner.id, id, targetId, false, fileIds, allowEmptySource);
      check();
      fork.messages = result.empty ? [] : copyForkMessages(history, result);
      this.sessions.push(fork);
      try { await this.persist(); }
      catch (error) {
        const index = this.sessions.indexOf(fork);
        if (index >= 0) this.sessions.splice(index, 1);
        throw error;
      }
      this.changed();
      return id;
    } finally { release?.(); }
  }
  private async ensureIndependentFork(entry: ConversationSession): Promise<ForkIsolation | undefined> {
    const existing = this.isolating.get(entry.id);
    if (existing) return existing;
    if (!entry.agentOwnerId || !this.runtime.isolateAgentConversation) return;
    const owner = this.owner(entry), info = owner.agent?.conversations.find(item => item.id === entry.agentConversationId)
      ?? (entry.forkSource && entry.agentConversationId ? { id: entry.agentConversationId, forkEntryId: entry.forkSource.entryId } : undefined);
    if (info?.forkEntryId === undefined) return; // Managed agents remain views of their owner.
    const operation = (async () => {
      const targetId = info.id;
      if (owner.activeRunId && sessionRunning(entry)) await this.runtime.agentControl!(owner.activeRunId,
        { type: 'cancel', targetId, scope: 'all', requestId: `isolate-stop:${entry.id}` }, entry.id);
      const fileIds = [...new Set(JSON.stringify([entry.messages, entry.queuedInputs, entry.draft]).match(/wf_[a-f0-9]{32}/g) ?? [])];
      const result = await this.runtime.isolateAgentConversation!(this.project, owner.id, entry.id, targetId, !owner.activeRunId, fileIds);
      const history = copyForkMessages(entry.messages, result);
      if (owner.activeRunId) await this.runtime.agentControl!(owner.activeRunId,
        { type: 'delete', targetId, requestId: `isolate-retire:${entry.id}` }, entry.id);
      const previous = { ...entry };
      entry.messages = history;
      entry.forkSource = { sessionId: entry.forkSource?.sessionId ?? owner.id, entryId: entry.forkSource?.entryId ?? info.forkEntryId!,
        agentOwnerId: owner.id, agentConversationId: targetId };
      delete entry.agentOwnerId; delete entry.agentConversationId; delete entry.agent;
      delete entry.agentParameters; delete entry.agentInputs; delete entry.agentCommands; delete entry.agentInterrupted;
      let release: (() => void) | undefined;
      try { release = await this.options.independent?.(entry); }
      catch (error) { Object.assign(entry, previous); throw error; }
      // Never replay source controls or send a copied queue just by opening a branch.
      if (entry.queuedInputs?.length) {
        entry.queuedInputs = forkReferences(entry.queuedInputs, result);
        for (const input of entry.queuedInputs) input.hostQueued = true;
        entry.queuePaused = true;
      }
      if (entry.draft) entry.draft = forkReferences(entry.draft, result);
      try {
        if (!this.sessions.includes(entry)) this.sessions.push(entry);
        await this.persist(); this.changed(); return result;
      } finally { release?.(); }
    })().finally(() => this.isolating.delete(entry.id));
    this.isolating.set(entry.id, operation);
    return operation;
  }
  private async configureForkEffort(entry: ConversationSession, owner: ConversationSession, input: Omit<ConversationQueuedInput, 'id' | 'createdAt'>, args: string[], requestId: string): Promise<boolean> {
    const previous = owner.agentParameters;
    const fork = owner.agent?.conversations.find(conversation => conversation.id === entry.agentConversationId && conversation.forkEntryId !== undefined);
    const field = projectParameters(this.project, input.entrypointId).fields.find(field => field.name === 'effort' && field.flag === '--effort' && field.type === 'string');
    if (!fork || !field || !previous || previous.entrypointId !== input.entrypointId || !isDeepStrictEqual(previous.policies, owner.toolPermissionPolicies)) return false;
    const withoutEffort = (values: string[]) => {
      const index = values.indexOf('--effort');
      return index < 0 ? values : [...values.slice(0, index), ...values.slice(index + 2)];
    };
    if (!isDeepStrictEqual(withoutEffort(previous.args), withoutEffort(args))) return false;
    // Forks share a worker, but own their Agent configuration. Changing effort
    // must not restart that worker or rewrite the original conversation's args.
    if (input.states?.[field.name]?.visible === false) return true;
    const value = projectParamValue(field, input.params[field.name]);
    const effort = value === '' ? 'off' : value === 'ultra' ? 'max' : value;
    if (typeof effort !== 'string' || !MODEL_THINKING_LEVELS.some(level => level === effort)) return false;
    const key = createHash('sha256').update(requestId).digest('hex');
    let configuration = owner.agent?.contexts.find(context => context.conversationId === fork.id)?.configuration;
    if (!configuration) {
      await this.agentCommand(entry.id, { type: 'snapshot', requestId: `effort-state:${key}` }, undefined, input.configurationSelection);
      configuration = owner.agent?.contexts.find(context => context.conversationId === fork.id)?.configuration;
      if (!configuration) throw new Error(t('Task state changed. Refresh the trace and try again.'));
    }
    if (configuration.effort !== effort) {
      if (sessionRunning(entry)) throw new Error(t('Wait for active tasks before changing session settings.'));
      await this.agentCommand(entry.id, { type: 'configure', expectedVersion: configuration.version, effort,
        requestId: `effort:${key}` }, undefined, input.configurationSelection);
    }
    return true;
  }
  private agentAnchor(owner: ConversationSession): ConversationMessage | undefined {
    const anchors = owner.messages.filter(message => message.role === 'assistant' && message.runId && message.args);
    // A rejected bootstrap has no admitted turn and must never become the
    // historical input used to reconnect an existing durable owner.
    return [...anchors].reverse().find(message => owner.agent?.turns.some(turn => turn.reason !== 'startup_failed' && turn.entryId !== undefined && (turn.requestId === (message.agentAnchorRequestId ?? message.runId) || turn.requestId.startsWith(`${message.agentAnchorRequestId ?? message.runId}:`))))
      ?? anchors.find(message => message.status !== 'failed') ?? anchors[0];
  }
  async openAgentConversation(sessionId: string, conversationId: number): Promise<string> {
    const entry = this.sessions.find(session => session.id === sessionId);
    if (!entry) throw new Error(t("Conversation no longer exists."));
    this.assertCurrentEngine(entry);
    const owner = this.owner(entry);
    const isolated = this.sessions.find(session => session.forkSource?.agentOwnerId === owner.id && session.forkSource.agentConversationId === conversationId);
    if (isolated) return isolated.id;
    const info = owner.agent?.conversations.find(conversation => conversation.id === conversationId);
    if (!info) throw new Error('The conversation is not part of this agent session.');
    if (conversationId === owner.agent?.conversationId) return owner.id;
    let source = entry;
    if (info.forkEntryId !== undefined && info.parentId !== undefined) {
      const parent = info.parentId === owner.agent?.conversationId ? owner
        : this.sessions.find(session => session.agentOwnerId === owner.id && session.agentConversationId === info.parentId);
      if (parent) source = parent;
      else if (owner.agent?.conversations.some(conversation => conversation.id === info.parentId)) {
        const parentId = await this.openAgentConversation(owner.id, info.parentId);
        source = this.sessions.find(session => session.id === parentId)!;
      }
    }
    const existing = this.sessions.find(session => session.agentOwnerId === owner.id && session.agentConversationId === conversationId);
    if (existing) { await this.ensureIndependentFork(existing); return existing.id; }
    const child = this.createAgentView(owner, source, info);
    if (owner.agent) this.projectAgent(owner, owner.agent, true);
    await this.ensureIndependentFork(child);
    this.changed(); await this.persist(); return child.id;
  }
  private createAgentView(owner: ConversationSession, source: ConversationSession, info: AgentSessionSnapshot['conversations'][number]): ConversationSession {
    const id = this.runtime.isolateAgentConversation && info.forkEntryId !== undefined ? forkSessionId([owner.id, info.id]) : undefined;
    const inheritedWorkdir = source.workdir ?? owner.workdir;
    const child = { ...this.blank(id), historyCopy:owner.historyCopy, origin: owner.origin, title: info.title, agentOwnerId: owner.id, agentConversationId: info.id, agent: owner.agent,
      ...(inheritedWorkdir && { workdir: inheritedWorkdir, gitWorktree: source.gitWorktree ?? owner.gitWorktree }),
      parameterValues: JSON.parse(JSON.stringify(source.parameterValues ?? {})), toolPermissionPolicies: JSON.parse(JSON.stringify(source.toolPermissionPolicies ?? {})) };
    if (info.forkEntryId !== undefined) {
      child.forkSource = { sessionId: source.id, entryId: info.forkEntryId };
      const boundary = source.messages.findIndex(message => message.entryId === info.forkEntryId);
      child.messages = boundary < 0 ? [] : JSON.parse(JSON.stringify(source.messages.slice(0, boundary + 1)));
    }
    if (!this.runtime.isolateAgentConversation || info.forkEntryId === undefined) this.sessions.push(child);
    return child;
  }
  private acknowledgeAgent(owner: ConversationSession, receipt: AgentSessionReceipt): void {
    const task = owner.activeRunId && this.tasks.get(owner.activeRunId);
    for (const session of this.sessions) if ((session.agentOwnerId ?? session.id) === owner.id) {
      // A durable receipt can precede the first snapshot of the new turn. Keep
      // this worker busy until projection consumes its exact input metadata.
      const input = session.agentInputs?.[receipt.requestId];
      if (task && receipt.submissionId !== undefined && input && (session.agentConversationId ?? owner.agent?.conversationId) === receipt.conversationId) {
        (task.admittedInputs ??= new WeakSet()).add(input);
      }
      // A compact receipt only acknowledges scheduling. The background task can
      // appear in a later snapshot, or already have finished in this one.
      if (task && receipt.status === 'accepted' && receipt.taskId !== undefined && session.agentCommands?.some(({ command }) =>
        command.type === 'compact' && command.requestId === receipt.requestId &&
        (command.targetId ?? owner.agent?.conversationId) === receipt.conversationId)) {
        (task.compactions ??= new Map()).set(receipt.conversationId, { requestId: receipt.requestId, taskId: receipt.taskId });
        this.settleCompaction(session, task, receipt.conversationId);
      }
      session.agentCommands = session.agentCommands?.filter(item => item.command.requestId !== receipt.requestId || (item.command.targetId ?? owner.agent?.conversationId ?? receipt.conversationId) !== receipt.conversationId);
    }
    for (const [key, waiter] of this.agentWaiters) if (waiter.ownerId === owner.id && waiter.requestId === receipt.requestId && (waiter.targetId ?? owner.agent?.conversationId ?? receipt.conversationId) === receipt.conversationId) {
      waiter.resolve(receipt); this.agentWaiters.delete(key);
    }
  }
  private settleCompaction(entry: ConversationSession, task: RunTask, conversationId: number): void {
    const pending = task.compactions?.get(conversationId);
    if (!pending) return;
    const finished = entry.agent?.history.find(item => item.conversationId === conversationId
      && item.id === pending.taskId && item.kind === 'pi.compaction');
    if (!finished) return;
    task.compactions?.delete(conversationId);
    if (finished.status !== 'completed') entry.queuePaused = true;
    // A fast task can first appear in the same snapshot as its receipt,
    // while the pending command still prevents the normal idle check.
    else if (entry.queuedInputs?.length) queueMicrotask(() => this.drain(entry));
  }
  restoreAgentState(sessions = this.sessions): void {
    for (const entry of sessions) if (!archivedConversation(this.project, entry) && !entry.agentOwnerId && entry.agent) this.projectAgent(entry, entry.agent, true);
  }
  private projectAgent(owner: ConversationSession, snapshot: AgentSessionSnapshot, restore = false): void {
    if (snapshot?.version !== 1 || !Number.isSafeInteger(snapshot.revision)) return;
    if (!restore && owner.agent?.ownerId === snapshot.ownerId && owner.agent.revision >= snapshot.revision) return;
    for (const entry of this.sessions.filter(session => (session.agentOwnerId ?? session.id) === owner.id)) {
      const previous = entry.agent;
      entry.agent = snapshot;
      entry.agentConversationId ??= snapshot.conversationId;
      // Explicitly starting a later queued input can change execution order.
      // Entry positions keep live projection and stale-checkpoint recovery aligned.
      const turns = snapshot.turns.filter(turn => turn.conversationId === entry.agentConversationId)
        .sort((left, right) => (left.entryId ?? Number.MAX_SAFE_INTEGER) - (right.entryId ?? Number.MAX_SAFE_INTEGER));
      const anchors = entry === owner ? entry.messages.filter(message => message.role === 'assistant' && message.runId) : [];
      const hostQueue = (entry.queuedInputs ?? []).filter(input => {
        const turn = turns.find(turn => turn.requestId === (input.requestId ?? input.id));
        // Older hosts saved local queues without an ownership marker. A row
        // with no admitted turn still belongs to this host.
        return !turn || turn.status === 'unanswered' && turn.entryId === undefined
          || (input.hostQueued || input.configurationPending) && turn.status === 'queued';
      }).map(input => {
        const cancelled = turns.some(turn => turn.requestId === (input.requestId ?? input.id) && turn.status === 'unanswered' && turn.entryId === undefined);
        // Core request identities are idempotent, including cancelled inputs.
        // Retain never-placed input under a fresh identity for its next send.
        return { ...input, hostQueued: true, ...(cancelled ? { requestId: globalThis.crypto.randomUUID() } : {}) };
      });
      const hostIds = new Set(hostQueue.map(input => input.requestId ?? input.id));
      entry.queuedInputs = [...turns.filter(turn => turn.status === 'queued' && turn.mode !== 'report' && !turn.hiddenInput && !hostIds.has(turn.requestId)).map(turn => entry.agentInputs?.[turn.requestId]
        ?? { id: turn.requestId, text: turn.prompt, params: {}, attachments: [], createdAt: entry.updatedAt ?? Date.now() }), ...hostQueue];
      const answersByTurn = new Map<string, ConversationMessage>();
      for (const turn of turns) {
        const input = entry.agentInputs?.[turn.requestId];
        const oldTurn = previous?.turns.find(item => item.requestId === turn.requestId && item.conversationId === turn.conversationId);
        if (!restore && turn.mode !== 'report' && !turn.hiddenInput && oldTurn?.status !== turn.status && ['done', 'unanswered'].includes(turn.status)) {
          if (turn.status === 'done' && !entry.agentInterrupted) {
            delete entry.queuePaused;
          } else entry.queuePaused = true;
        }
        if (turn.status === 'unanswered' && entry.agentInputs) delete entry.agentInputs[turn.requestId];
        if (turn.status === 'queued' || turn.status === 'unanswered' && !turn.entryId) continue;
        // Plan revisions and Build resumes belong to the original workflow answer.
        const continuation = anchors.find(message => turn.requestId === (message.agentAnchorRequestId ?? message.runId) || turn.requestId.startsWith(`${message.agentAnchorRequestId ?? message.runId}:`));
        const outputTurns = continuation ? turns.filter(part => (part.requestId === (continuation.agentAnchorRequestId ?? continuation.runId) || part.requestId.startsWith(`${continuation.agentAnchorRequestId ?? continuation.runId}:`)) && part.status !== 'queued' && (part.status !== 'unanswered' || part.entryId !== undefined)) : [turn];
        if (turn !== outputTurns.at(-1)) continue;
        if (continuation?.planHandoffId) {
          // A completed plan is not evidence that its approved Build or revision ran.
          if (!outputTurns.some(part => part.requestId.endsWith(`:plan:${continuation.planHandoffId}`))) continue;
          delete continuation.planHandoffId;
        }
        let answer = continuation ?? entry.messages.find(message => message.role === 'assistant' && message.sessionRequestId === turn.requestId);
        if (continuation) continuation.sessionRequestId = turn.requestId;
        if (!answer && turn.mode !== 'steer') {
          const id = `session:${turn.conversationId}:${turn.requestId}`;
          const pending = entry.agentCommands?.find(item => item.command.requestId === turn.requestId);
          if (!turn.hiddenInput) entry.messages.push({ id: `${id}:input`, role: 'user', content: input?.text ?? turn.prompt, createdAt: input?.createdAt ?? turn.startedAt ?? Date.now(), contextEpoch: turn.epoch,
            attachments: input?.attachments ?? pending?.attachments, references: input?.references, ...(input ? { input } : {}) });
          answer = { id, role: 'assistant', content: '', items: [], createdAt: turn.startedAt ?? Date.now(), sessionRequestId: turn.requestId, sessionConversationId: turn.conversationId,
            model: input ? conversationModelName(input, projectParameters(this.project, input.entrypointId).fields) : undefined };
          entry.messages.push(answer);
        }
        if (turn.mode === 'steer' && !turn.hiddenInput) {
          const id = `steer:${turn.requestId}`;
          let message = entry.messages.find(message => message.id === id);
          if (!message) {
            message = { id, role: 'user', content: input?.text ?? turn.prompt, status: 'steer', createdAt: turn.startedAt ?? Date.now(), attachments: input?.attachments, references: input?.references };
            entry.messages.push(message);
          }
          // The display ID is distinct from the durable request identity. Repair
          // older checkpoints as well so previews and replays can acknowledge it.
          message.sessionRequestId = turn.requestId;
          message.sessionConversationId = turn.conversationId;
          if (input) message.input = input;
        }
        if (entry.agentInputs) delete entry.agentInputs[turn.requestId];
        if (!answer) continue;
        for (const part of outputTurns) answersByTurn.set(part.requestId, answer);
        const startedAt = outputTurns[0]?.startedAt;
        if (startedAt !== undefined) answer.createdAt = startedAt;
        answer.sessionConversationId = turn.conversationId;
        answer.contextEpoch = turn.epoch;
        answer.entryId = turn.answerId;
        const usages = outputTurns.flatMap(part => part.usage ? [part.usage] : []);
        if (usages.length) {
          const run: Record<string, unknown> = {};
          for (const usage of usages) for (const [name, value] of Object.entries(usage)) run[name] = typeof value === 'number' ? Number(run[name] ?? 0) + value : value;
          answer.tokenUsage = { enabled: true, display: this.project.tokenUsage?.enabled !== false && this.project.tokenUsage?.display !== false, run };
        }
        // Older hosts could write a configuration-startup failure onto this
        // completed bootstrap reply. Durable output proves it already finished;
        // unrelated execution failures must remain visible.
        const configurationFailure = answer.status === 'failed' && turn.status === 'done' && !!continuation
          && [
            'The selected AI model is no longer configured. Select a model again.',
            'Add a model in Project configurations before running the Agent.',
            'This system AI model is unavailable. Check your subscription in Project configurations.',
          ].includes(answer.error ?? '');
        if (configurationFailure) { delete answer.report; delete answer.durationMs; answer.recovering = false; }
        const terminal = turn.status === 'done' || turn.status === 'unanswered';
        // A completed worker anchor can still host a later unscoped approval.
        // Retire input only when it belongs to the completed turn, or on restore.
        const inputTurn = (answer.pendingInput ?? answer.submittingInput?.request ?? this.activeCredentialPrompt(answer)?.request)?.metadata?.botRequestId;
        const clearedLiveInput = terminal && (restore || outputTurns.some(part => part.requestId === inputTurn)) && this.clearLiveInput(answer);
        if (configurationFailure || answer.status !== 'failed' && (!restore || answer.status === undefined || terminal && (answer.status === 'running' || clearedLiveInput))) {
          const stopped = turn.reason === 'aborted';
          answer.status = isLiveInput(answer.pendingInput) ? 'waiting_for_input'
            : turn.status === 'done' ? 'success' : turn.status === 'unanswered' ? stopped ? 'aborted' : 'failed' : 'running';
          answer.error = turn.detail ?? (turn.status === 'unanswered' ? stopped ? t('Stopped') : turn.reason : undefined);
          if (terminal) answer.recovering = false;
          // Only live transitions can establish elapsed time. Replaying an old
          // terminal snapshot must not count the time since it was saved.
          if (!restore && oldTurn?.status !== turn.status) {
            delete answer.durationMs;
            if (terminal) this.finishDuration(answer);
          }
        }
        if (!restore) answer.recovering = false;
        // Authoritative spans repair views first opened mid-run and completed
        // turns first opened later, including older Web checkpoints.
        if (startedAt !== undefined && turn.endedAt !== undefined && terminal) answer.durationMs = Math.max(0, turn.endedAt - startedAt);
        const extras = answer.items?.filter(item => item.display || item.metadata?.kind === 'entry-card') ?? [];
        answer.items = [...outputTurns.flatMap(part => part.items), ...extras]; answer.content = outputText(answer.items);
        if (answer.pendingInput) answer.status = 'waiting_for_input';
        if (!restore && terminal && oldTurn?.status !== turn.status && messageSettled(answer)) {
          void this.options.git?.finish(entry, answer, () => {
            if (this.disposed || !this.sessions.includes(entry)) return;
            this.changed(entry);
            void this.persist().catch(error => this.options.log(String(error)));
          });
        }
      }
      const run = owner.activeRunId && this.tasks.get(owner.activeRunId);
      if (run && run.compactions) this.settleCompaction(entry, run, entry.agentConversationId);
      // An answer can commit one snapshot before its worker goes idle. Recheck
      // the queue on the idle snapshot even when no turn changed status.
      if (!restore && entry.queuedInputs?.length && !this.agentBusy(entry)) queueMicrotask(() => this.drain(entry));
      // Steered input joins an existing answer instead of creating a new one.
      // Keep its bubble before that answer as it streams, including when
      // repairing checkpoints that previously appended the bubble at the end.
      const steered = turns.filter(turn => turn.mode === 'steer' && !turn.hiddenInput && turn.entryId !== undefined && turn.status !== 'queued')
        .sort((left, right) => left.entryId! - right.entryId!);
      for (const turn of steered) {
        const source = turns.filter(part => part.mode !== 'steer' && part.entryId !== undefined && part.entryId < turn.entryId!
          && (part.answerId === undefined || part.answerId > turn.entryId!))
          .sort((left, right) => right.entryId! - left.entryId!)[0];
        const answer = source && answersByTurn.get(source.requestId);
        const index = entry.messages.findIndex(message => message.id === `steer:${turn.requestId}`);
        if (!answer || index < 0) continue;
        const [message] = entry.messages.splice(index, 1);
        entry.messages.splice(entry.messages.indexOf(answer), 0, message);
      }
    }
    for (const receipt of snapshot.receipts) this.acknowledgeAgent(owner, receipt);
    if (!restore) this.configurationChanged();
    // Progress is already durable in the Agent store. Checkpoint the Web
    // projection at most once a second; inputs and control boundaries persist
    // immediately through their explicit persist() calls.
    if (!restore && !this.agentSave) this.agentSave = setTimeout(() => {
      this.agentSave = undefined; void this.persist().catch(error => this.options.log(String(error)));
    }, 1000);
  }
  async agentCommand(sessionId: string, command: AgentSessionCommand, attachments?: Attachment[], configurationSelection?: Run['configurationSelection'], expectedRunId?: string,
    committed?: () => void): Promise<AgentSessionReceipt> {
    if (!this.project.conversation?.durable?.enabled || !this.runtime.agentControl) throw new Error('Durable session control is unavailable.');
    const entry = this.sessions.find(session => session.id === sessionId);
    if (!entry || this.disposed) throw new Error(t("Conversation no longer exists."));
    this.assertCurrentEngine(entry);
    const previousTarget = entry.agentConversationId ?? (this.isolating.has(entry.id) ? entry.forkSource?.agentConversationId : undefined);
    const checkStop = command.type === 'cancel' ? undefined : this.stopGuard(entry);
    const isolation = await this.ensureIndependentFork(entry);
    checkStop?.();
    if (isolation) {
      command = { ...forkReferences(command, isolation), ...(command.targetId === previousTarget ? { targetId: undefined } : {}) };
      if (attachments) attachments = forkReferences(attachments, isolation);
    }
    const stopping = command.type === 'cancel' && command.scope !== 'task';
    if (stopping) entry.queuePaused = true;
    const owner = this.owner(entry);
    const cancellingRunId = stopping ? owner.activeRunId : undefined;
    const stored = entry.agentCommands?.find(item => item.command.requestId === command.requestId);
    const prepared = { ...command, targetId: command.targetId ?? stored?.command.targetId ?? entry.agentConversationId };
    if (stored && !isDeepStrictEqual(stored.command, prepared)) throw new Error('The requestId was used for another command.');
    if (!stored && command.type === 'compact' && entry.agent && this.project.conversation.inputQueue?.enabled) {
      const conversationId = entry.agentConversationId ?? entry.agent.conversationId;
      const id = command.requestId;
      const draining = this.draining.get(entry.id)?.input;
      const dispatching = (draining?.requestId ?? draining?.id) === id || this.promoting.get(entry.id)?.id === id;
      if (!dispatching && (prepared.targetId ?? conversationId) === conversationId &&
        (agentWorkActive(owner) || this.agentBusy(entry) || draining || entry.queuedInputs?.length)) {
        if (entry.messages.some(message => message.pendingInput)) throw new Error(t('Awaiting confirmation'));
        const previous = entry.agent.receipts.find(receipt => receipt.conversationId === conversationId && receipt.requestId === id);
        if (previous) return previous;
        if (!entry.queuedInputs?.some(item => (item.requestId ?? item.id) === id) && !this.admitted(entry, id)) {
          (entry.queuedInputs ??= []).push({ id, requestId: id, text: '/compact', params: {}, attachments: [],
            hostQueued: true, createdAt: Date.now(), compactControl: { instructions: command.instructions } });
          this.changed(entry); await this.persist(); this.drain(entry);
        }
        return { requestId: id, status: 'accepted', conversationId };
      }
    }
    if (!stored) (entry.agentCommands ??= []).push({ command: prepared, scopeId: entry.id, attachments });
    await this.persist();
    checkStop?.();
    committed?.();
    const key = JSON.stringify([owner.id, prepared.targetId ?? null, command.requestId]);
    const existingWaiter = this.agentWaiters.get(key);
    if (existingWaiter) return existingWaiter.promise;
    let resolve!: (receipt: AgentSessionReceipt) => void, reject!: (error: Error) => void;
    const confirmed = new Promise<AgentSessionReceipt>((done, fail) => { resolve = done; reject = fail; });
    void confirmed.catch(() => undefined);
    let terminated = false;
    this.agentWaiters.set(key, { ownerId: owner.id, targetId: prepared.targetId, requestId: command.requestId, promise: confirmed, resolve,
      reject: error => { terminated = true; reject(error); } });
    const timeoutError = () => Object.assign(new Error(command.type === 'fork'
      ? t('Fork creation was not confirmed. Reconnect and check your conversations before trying again.')
      : t('Agent command confirmation could not be recovered. Retry to check the same request.')), { code: 'AGENT_COMMAND_TIMEOUT' });
    const trackSubmission = this.options.git && prepared.type === 'submit' && prepared.mode !== 'steer'
      && !entry.agentInputs?.[prepared.requestId]?.botOrigin && !stored;
    const apply = async (): Promise<AgentSessionReceipt> => {
      if (expectedRunId && owner.activeRunId !== expectedRunId) throw Object.assign(new Error('The agent owner disconnected.'), { code: 'AGENT_SESSION_ENDED' });
      if (owner.activeRunId) return this.runtime.agentControl!(owner.activeRunId, prepared, entry.id, attachments);
      if (cancellingRunId) throw Object.assign(new Error('The agent owner disconnected.'), { code: 'AGENT_SESSION_ENDED' });
      if (prepared.type === 'fork') {
        if (!this.runtime.forkAgentConversation) throw new Error('Stored conversation forking is unavailable.');
        return this.runtime.forkAgentConversation(this.project, owner.id, prepared);
      }
      const anchor = this.agentAnchor(owner);
      if (!anchor) throw new Error('The agent has no resumable owner.');
      this.start(owner, { id: anchor.id!, text: '', params: {}, attachments: [], createdAt: Date.now(), configurationSelection }, anchor);
      return confirmed;
    };
    try {
      if (trackSubmission) {
        await this.options.git!.begin(entry, prepared.requestId);
        checkStop?.();
      }
      const receipt = await confirmAgentCommand({ confirmed, terminated: () => terminated || this.disposed, timeoutError,
        apply: async () => {
          const receipt = await apply();
          // Receipts from earlier attempts remain authoritative after a timeout.
          if (!terminated && !this.disposed) this.acknowledgeAgent(owner, receipt);
          return receipt;
        },
        retry: attempt => this.options.log(`Agent command confirmation retry ${attempt}/3: ${command.type}`),
      });
      this.acknowledgeAgent(owner, receipt);
      if (stopping) entry.queuePaused = true;
      if (owner.agentInterrupted) for (const session of this.sessions.filter(session => (session.agentOwnerId ?? session.id) === owner.id)) delete session.agentInterrupted;
      if (receipt.forkId !== undefined) {
        const fork = this.sessions.find(session => session.agentOwnerId === owner.id && session.agentConversationId === receipt.forkId
          || session.forkSource?.agentOwnerId === owner.id && session.forkSource.agentConversationId === receipt.forkId);
        if (!fork) {
          const info = { id: receipt.forkId, title: `${entry.title} · ${t("Fork")}`, background: false, parentId: receipt.conversationId,
            ...(command.type === 'fork' ? { forkEntryId: command.entryId } : {}) };
          if (owner.agent && !owner.agent.conversations.some(conversation => conversation.id === receipt.forkId)) {
            const agent = { ...owner.agent, conversations: [...owner.agent.conversations, info] };
            for (const session of this.sessions.filter(session => (session.agentOwnerId ?? session.id) === owner.id)) session.agent = agent;
          }
          const source = this.sessions.find(session => (session.agentOwnerId ?? session.id) === owner.id && session.agentConversationId === receipt.conversationId) ?? entry;
          const child = this.createAgentView(owner, source, info);
          await this.ensureIndependentFork(child);
        }
      }
      this.changed(); await this.persist(); return receipt;
    } catch (error) {
      const retry = retryableAgentCommandError(error);
      if (retry && command.type === 'compact' && this.project.conversation.inputQueue?.enabled
        && entry.agentCommands?.some(item => item.command.requestId === command.requestId)
        && (prepared.targetId ?? owner.agent?.conversationId) === (entry.agentConversationId ?? owner.agent?.conversationId)
        && !this.admitted(entry, command.requestId)) {
        // A retained compact command blocks the queue that must retry it.
        // Keep one durable copy with the same request ID so a late receipt
        // remains idempotent and withdrawing the row cancels future retries.
        const id = command.requestId;
        entry.agentCommands = entry.agentCommands?.filter(item => item.command.requestId !== id);
        const draining = this.draining.get(entry.id)?.input;
        if ((draining?.requestId ?? draining?.id) !== id && !this.promoting.has(entry.id)
          && !entry.queuedInputs?.some(input => (input.requestId ?? input.id) === id)) {
          (entry.queuedInputs ??= []).unshift({ id, requestId: id, text: '/compact', params: {}, attachments: [],
            hostQueued: true, createdAt: Date.now(), compactControl: { instructions: command.instructions } });
          entry.queuePaused = true;
          this.changed(entry);
          await this.persist();
        }
      } else if (!retry) {
        if (trackSubmission) this.options.git?.discard(entry, prepared.requestId);
        entry.agentCommands = entry.agentCommands?.filter(item => item.command.requestId !== command.requestId);
        await this.persist();
      }
      throw error;
    } finally { if (this.agentWaiters.get(key)?.promise === confirmed) this.agentWaiters.delete(key); }
  }
  configurationChanged(): void {
    if (this.disposed || !this.project.conversation?.durable?.enabled) return;
    for (const owner of this.sessions.filter(entry => !entry.agentOwnerId && !archivedConversation(this.project, entry))) {
      if (owner.agentParameters && (this.settingsChanged(owner) || owner.agentParameters.configurationRevision !== this.options.configurationRevision?.())) {
        void this.reloadConfiguration(owner).catch(error => this.options.log(String(error)));
      }
    }
  }
  private reloadConfiguration(owner: ConversationSession, force = false): Promise<void> {
    const existing = this.reloading.get(owner.id);
    if (existing) return existing;
    if (this.disposed || !owner.agent || !owner.agentParameters || !force && !this.settingsChanged(owner) && owner.agentParameters.configurationRevision === this.options.configurationRevision?.()
      || agentWorkActive(owner)
      || !force && ([...this.agentWaiters.values()].some(waiter => waiter.ownerId === owner.id)
        || !!owner.activeRunId && this.sessions.some(entry => (entry.agentOwnerId ?? entry.id) === owner.id && !!entry.agentCommands?.length))
      || this.sessions.some(entry => (entry.agentOwnerId ?? entry.id) === owner.id && (this.admitted(entry) || entry.messages.some(message => message.pendingInput)))) return Promise.resolve();
    // Defer cancellation until the snapshot's receipts have been acknowledged.
    const reload = Promise.resolve().then(async () => {
      await this.retireAgentOwner(owner);
      if (this.disposed || !this.sessions.includes(owner)) return;
      owner.agentParameters!.configurationRevision = this.options.configurationRevision?.();
      owner.agentParameters!.userSettings = this.currentUserSettings();
      // Keep the owner stopped until the next input supplies resolved parameters.
      // The old model ID may have been removed from the new configuration.
      await this.persist();
    }).finally(() => { if (this.reloading.get(owner.id) === reload) this.reloading.delete(owner.id); });
    this.reloading.set(owner.id, reload);
    void reload.then(async () => {
      if (this.disposed) return;
      for (const entry of this.sessions.filter(entry => (entry.agentOwnerId ?? entry.id) === owner.id)) {
        this.drain(entry);
      }
    }).catch(error => this.options.log(String(error)));
    return reload;
  }
  private rejectAgentWaiters(ownerId: string, error: Error): void {
    for (const [id, waiter] of this.agentWaiters) if (waiter.ownerId === ownerId) { waiter.reject(error); this.agentWaiters.delete(id); }
  }
  private pauseInterruptedAgent(owner: ConversationSession): void {
    for (const entry of this.sessions.filter(session => (session.agentOwnerId ?? session.id) === owner.id)) {
      entry.agentInterrupted = true; entry.queuePaused = true;
      for (const input of entry.queuedInputs ?? []) input.hostQueued = true;
      for (const pending of entry.agentCommands ?? []) if (pending.command.type === 'submit') {
        const input = entry.agentInputs?.[pending.command.requestId];
        if (input && !entry.queuedInputs?.some(item => item.id === input.id)) (entry.queuedInputs ??= []).push({ ...input, hostQueued: true });
      }
      entry.agentCommands = [];
    }
  }
  private failAgentTurns(owner: ConversationSession, error: string, recovering = false, status = 'failed'): void {
    for (const entry of this.sessions.filter(session => (session.agentOwnerId ?? session.id) === owner.id)) {
      for (const answer of entry.messages) {
        const turn = entry.agent?.turns.find(turn => turn.requestId === answer.sessionRequestId && turn.conversationId === answer.sessionConversationId);
        if (answer.role === 'assistant' && turn?.status === 'placed') {
          answer.status = status; answer.error = error; answer.recovering = recovering;
          if (!recovering) this.finishDuration(answer);
        }
      }
    }
  }
  private settleStoppedAgent(owner: ConversationSession): void {
    const snapshot = owner.agent;
    if (snapshot && (snapshot.foreground || snapshot.tasks.length || snapshot.turns.some(pendingAgentInput))) {
      this.pauseInterruptedAgent(owner);
    } else {
      for (const session of this.sessions.filter(entry => (entry.agentOwnerId ?? entry.id) === owner.id)) {
        session.queuePaused = true; delete session.agentInterrupted;
      }
    }
    this.failAgentTurns(owner, t('Stopped'), false, 'aborted');
    for (const session of this.sessions) if ((session.agentOwnerId ?? session.id) === owner.id) {
      for (const input of Object.values(session.agentInputs ?? {})) {
        if (input.botOrigin && !session.queuedInputs?.some(item => item.id === input.id)) this.failEntryInput(session,input);
      }
    }
  }
  private failEntryInput(entry: ConversationSession, input: ConversationQueuedInput, error?: unknown): void {
    if (!entry.agent || entry.agentInputs?.[input.id] !== input || entry.messages.some(item => conversationMessageRequestId(item) === input.id)) return;
    const aborted = !error || (error as {code?:string}).code === 'AGENT_COMMAND_CANCELLED';
    const reply = this.appendAgentInput(entry,input.id,input);
    reply.status = aborted ? 'aborted' : 'failed';
    reply.error = aborted ? t('Stopped') : error instanceof Error ? error.message : String(error);
    delete entry.agentInputs[input.id];
    entry.updatedAt = Date.now(); entry.queuePaused = true;
  }
  private finishDuration(answer: ConversationMessage): void {
    if (answer.durationMs === undefined && answer.createdAt !== undefined) answer.durationMs = Math.max(0, Date.now() - answer.createdAt);
  }
  private async retireAgentOwner(owner: ConversationSession): Promise<void> {
    const runId = owner.activeRunId;
    if (!runId) return;
    const task = this.tasks.get(runId);
    if (!task) return;
    // Switching settings retires an idle worker without stopping its queue.
    task.cancelled = true;
    task.retiring = true;
    this.abortCredentialPrompts(runId);
    this.runtime.cancel(runId);
    await task.finished;
  }
  private resolveUserInput(entry: ConversationSession, anchor: ConversationMessage, receipt: ResolvedInput): void {
    // The worker keeps its original reply as an anchor, but later turns own
    // their own cards and submit state. Match the request, not the worker's reply.
    const replies = entry.messages.filter(reply => reply === anchor || !!anchor.runId && reply.runId === anchor.runId);
    const logicalId = receipt.request?.metadata?.botRequestId;
    const target = replies.find(reply => reply.pendingInput?.requestId === receipt.requestId || reply.submittingInput?.requestId === receipt.requestId)
      ?? replies.find(reply => reply.resolvedInputs?.some(input => input.requestId === receipt.requestId))
      ?? (typeof logicalId === 'string' ? replies.find(reply => reply.role === 'assistant' && (reply.sessionRequestId === logicalId || reply.id === logicalId)) : undefined)
      ?? anchor;
    this.confirmInput(entry, target, receipt);
    if (target.pendingInput?.requestId !== receipt.requestId) return;
    if (isLiveInput(target.pendingInput) && target.status === 'waiting_for_input') target.status = 'running';
    delete target.pendingInput;
  }

  private clearLiveInput(reply: ConversationMessage): boolean {
    const pending = isLiveInput(reply.pendingInput) ? reply.pendingInput : undefined;
    const submitting = reply.submittingInput;
    const credential = this.activeCredentialPrompt(reply);
    credential?.abort.abort();
    if (pending) {
      delete reply.pendingInput;
    }
    if (submitting && (submitting.requestId === pending?.requestId || isLiveInput(submitting.request))) { delete reply.submittingInput; return true; }
    return !!(pending || credential);
  }

  private confirmInput(entry: ConversationSession, answer: ConversationMessage, resolved: ResolvedInput): void {
    const existing = answer.resolvedInputs?.find((input) => input.requestId === resolved.requestId);
    const previous = existing
      ?? (answer.submittingInput?.requestId === resolved.requestId ? answer.submittingInput : undefined);
    // Only the host's matching submission can attach a presentation to a receipt.
    const { resultCard: _display, ...receipt } = resolved;
    const confirmed = { ...previous, ...receipt, request: resolved.request ?? previous?.request ??
      (answer.pendingInput?.requestId === resolved.requestId ? answer.pendingInput : undefined),
      precedingOutputItemIds: previous?.precedingOutputItemIds ?? resolved.precedingOutputItemIds };
    answer.resolvedInputs = [...(answer.resolvedInputs ?? []).filter((input) => input.requestId !== resolved.requestId), confirmed];
    if (answer.submittingInput?.requestId === resolved.requestId) { delete answer.submittingInput; }
    if (existing || !confirmed.request) { return; }
    const updates: ParamValues = {};
    for (const effect of this.project.conversation?.userInput?.effects ?? []) {
      const { when } = effect;
      if (when.type !== undefined && when.type !== confirmed.request.metadata?.type ||
          when.nodeName !== undefined && when.nodeName !== confirmed.nodeName ||
          Object.entries(when.values ?? {}).some(([name, value]) => JSON.stringify(confirmed.values[name]) !== JSON.stringify(value))) { continue; }
      Object.assign(updates, effect.params);
    }
    if (!Object.keys(updates).length) { return; }
    const key = answer.entrypointId ?? '';
    (entry.parameterValues ??= {})[key] = { ...entry.parameterValues[key], ...updates };
    const revision = globalThis.crypto.randomUUID();
    entry.parameterRevisions = { ...entry.parameterRevisions, [key]: { ...entry.parameterRevisions?.[key],
      ...Object.fromEntries(Object.keys(updates).map(name => [name, revision])) } };
  }
  private queueCanContinue(entry: ConversationSession): boolean {
    if (entry.queuePaused !== undefined) return !entry.queuePaused;
    for (let index = entry.messages.length - 1; index >= 0; --index) {
      if (entry.messages[index].role === 'assistant') return entry.messages[index].status === 'success';
    }
    return false;
  }
  admitted(entry: ConversationSession, id?: string): boolean {
    const owner = this.owner(entry);
    const task = owner.activeRunId ? this.tasks.get(owner.activeRunId) : undefined;
    const scope = entry.agentConversationId ?? owner.agent?.conversationId;
    const compact = scope === undefined ? undefined : task?.compactions?.get(scope);
    if (compact && (id === undefined || compact.requestId === id)) return true;
    if (!entry.agentInputs) return false;
    if (id !== undefined && entry.agentInputs[id]?.botOrigin && entry.agentCommands?.some(item => item.command.type === 'submit' && item.command.requestId === id)) return true;
    const inputs = task?.admittedInputs;
    return !!inputs && (id === undefined ? Object.values(entry.agentInputs).some(input => inputs.has(input)) : inputs.has(entry.agentInputs[id]));
  }
  private compacting(entry: ConversationSession): boolean {
    const owner = this.owner(entry);
    const id = entry.agentConversationId ?? owner.agent?.conversationId;
    return compactionRunning(entry) || !!(owner.activeRunId && id !== undefined && this.tasks.get(owner.activeRunId)?.compactions?.has(id))
      || !!entry.agentCommands?.some(({ command }) => command.type === 'compact' && (command.targetId ?? id) === id);
  }
  private agentBusy(entry: ConversationSession): boolean {
    const owner = this.owner(entry), agent = owner.agent;
    if (!agent) return !!owner.activeRunId;
    if (planHandoffActive(owner)) return true;
    const id = entry.agentConversationId ?? agent.conversationId;
    return (agent.contexts.find(context => context.conversationId === id)?.foreground ?? (id === agent.conversationId && agent.foreground))
      || this.compacting(entry)
      || agent.turns.some(turn => turn.conversationId === id && pendingAgentInput(turn)) || this.admitted(entry)
      || !!entry.agentCommands?.some(({ command }) => command.type === 'submit' && (command.targetId ?? id) === id
        && !agent.turns.some(turn => turn.conversationId === id && turn.requestId === command.requestId && ['done', 'unanswered'].includes(turn.status)));
  }
  private async dispatchQueued(input: ConversationQueuedInput, entry: ConversationSession, mode: 'followUp' | 'reject') {
    const requestId = input.requestId ?? input.id;
    if (input.compactControl && compactionInput(input)) {
      await this.agentCommand(entry.id, { type: 'compact', requestId, instructions: input.compactControl.instructions });
    } else {
      await this.send(input, entry, true, requestId, mode);
    }
  }
  private drain(entry: ConversationSession, explicit = false): void | Promise<void> {
    if (archivedConversation(this.project, entry) || this.options.canStart?.() === false || !explicit && (this.options.canDrain?.(entry) === false || !this.queueCanContinue(entry)) || this.draining.has(entry.id) || this.promoting.has(entry.id)
      || entry.agentInterrupted || (this.project.conversation?.durable?.enabled ? this.agentBusy(entry) : entry.activeRunId)
      || entry.messages.some((message) => message.pendingInput || message.cancelRequested || message.recovering) || entry.draft?.editingQueueId || this.disposed || this.removing.has(entry.id)) { return; }
    // A completed parent may still have children running. Do not repeatedly
    // dequeue and requeue a message that needs the next configuration snapshot.
    const next = entry.queuedInputs?.[0];
    if (next && this.project.conversation?.durable?.enabled) {
      const owner = this.owner(entry);
      if (agentWorkActive(owner) && (compactionInput(next) || this.inputConfigurationChanged(owner, next)
        || owner === entry && this.workflowSettingsChanged(owner, next.entrypointId,
          projectParamArgs(projectParameters(this.project, next.entrypointId).fields, next.params, next.states)))) return;
    }
    const input = entry.queuedInputs?.shift();
    if (input) {
      if (this.project.conversation?.durable?.enabled) {
        // Explicit Resume may start with a compact task. It has no user turn
        // to replace the preceding failed answer or clear the previous pause.
        if (explicit && compactionInput(input)) entry.queuePaused = false;
        const queued = { ...input, hostQueued: true }; delete input.hostQueued; delete input.configurationPending;
        const done = this.dispatchQueued(input, entry, 'followUp').catch(error => {
          if (entry.messages.some(message => conversationMessageRequestId(message) === (queued.requestId ?? queued.id))) return;
          if (!entry.queuedInputs?.some(item => item.id === queued.id)) (entry.queuedInputs ??= []).unshift(queued);
          entry.queuePaused = true; throw error;
        }).finally(() => { this.draining.delete(entry.id); this.changed(); void this.persist().catch(error => this.options.log(String(error))); this.drain(entry); });
        this.draining.set(entry.id, { input, done });
        // Background draining logs a failure. An overlapping Send now needs the original rejection.
        return done.catch(error => this.options.log(String(error)));
      }
      try { this.start(entry, input); }
      catch (error) { entry.queuedInputs!.unshift(input); this.options.log(String(error)); this.changed(); }
    }
  }
  async stop(entry = this.current, requestId: string = globalThis.crypto.randomUUID(), options?: { terminateWorker?: boolean }): Promise<void> {
    for (const session of this.sessions) {
      if (session !== entry && session.agentOwnerId !== entry.id) continue;
      this.stopVersions.set(session, (this.stopVersions.get(session) ?? 0) + 1);
    }
    return this.stopRun(entry, requestId, options);
  }
  private async stopRun(entry: ConversationSession, requestId: string = globalThis.crypto.randomUUID(), options?: { terminateWorker?: boolean }): Promise<void> {
    if (archivedConversation(this.project, entry)) return;
    // Root cancellation must mark the run synchronously, before late chunks
    // or completion events can land in the same turn of the event loop.
    if (entry.agentOwnerId || this.isolating.has(entry.id)) await this.ensureIndependentFork(entry);
    entry.queuePaused = true; entry.recoveryPaused = false;
    const commandOwner = this.owner(entry);
    const runId = entry.activeRunId;
    const task = runId && this.tasks.get(runId);
    const canDurableControl = this.project.conversation?.durable?.enabled === true && !!entry.agent
      && (entry !== commandOwner || sessionRunning(entry))
      && !planHandoffActive(commandOwner) && !entry.messages.some(message => message.pendingInput)
      && (entry !== commandOwner || !task || !!task.agentReady);
    if (task) {
      task.stopping = true;
      if (!canDurableControl || options?.terminateWorker === true) task.cancelled = true;
      this.abortCredentialPrompts(runId!);
      const answer = entry.messages.find(message => message.runId === runId);
      if (answer) answer.cancelRequested = true;
      this.changed(entry);
    }
    const stoppedSessions = this.sessions.filter(session => session.id === entry.id
      || entry === commandOwner && (session.agentOwnerId ?? session.id) === entry.id);
    for (const session of stoppedSessions) {
      const pending = session.agentCommands?.filter(item => item.command.type !== 'cancel') ?? [];
      for (const item of pending) for (const [key, waiter] of this.agentWaiters) {
        if (waiter.ownerId === commandOwner.id && waiter.requestId === item.command.requestId
          && waiter.targetId === item.command.targetId) {
          waiter.reject(Object.assign(new Error(t('Stopped')), { code: 'AGENT_COMMAND_CANCELLED' })); this.agentWaiters.delete(key);
        }
      }
      session.agentCommands = session.agentCommands?.filter(item => item.command.type === 'cancel');
    }
    let controlError: unknown;
    let controlCompleted = false;
    if (entry === commandOwner && entry.agent && !commandOwner.activeRunId) {
      // Cancelling stored work must remain possible after credentials expire;
      // it does not require restarting the model that owned the last turn.
      await this.runtime.cancelConversation(this.project, entry.id);
      // A confirmation checkpoint can outlive its worker. No callback remains to retire it after cancel.
      for (const session of stoppedSessions) for (const answer of session.messages) {
        if (!answer.pendingInput && !answer.submittingInput && !answer.cancelRequested && !answer.planHandoffId) continue;
        delete answer.pendingInput; delete answer.submittingInput; delete answer.cancelRequested; delete answer.planHandoffId;
        answer.status = 'aborted'; answer.error = t('Stopped'); answer.recovering = false;
        this.finishDuration(answer);
      }
      this.settleStoppedAgent(entry);
      this.changed(entry); await this.persist(); return;
    }
    if (canDurableControl) {
      const owner = this.owner(entry);
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        const control = this.agentCommand(entry.id, { type: 'cancel', requestId, scope: 'all' }, undefined, undefined, task && entry === owner ? runId : undefined)
          .then(receipt => { controlCompleted = true; return receipt; });
        // Root Stop owns this worker. Give its durable cancellation a short
        // head start, then interrupt it even if its command line is stalled.
        // A child Stop must keep the shared owner's other conversations alive.
        if (task && entry === owner) await Promise.race([control, new Promise<void>(resolve => { deadline = setTimeout(resolve, 1000); })]);
        else await control;
      }
      catch (error) {
        if (entry !== owner) throw error;
        if ((error as { code?: string })?.code !== 'AGENT_SESSION_ENDED') controlError = error;
      }
      finally { clearTimeout(deadline); }
      if (entry !== owner) return;
      // If durable cancel settled the whole ownership tree cleanly, keep the
      // warm worker idle so the next turn starts immediately without cold spawn.
      if (controlCompleted && !controlError && !options?.terminateWorker && task && runId
        && this.tasks.get(runId) === task && entry.activeRunId === runId && !this.disposed && !agentWorkActive(entry)) {
        task.stopping = false;
        for (const session of stoppedSessions) for (const message of session.messages) {
          delete message.cancelRequested;
          if (message.status === 'running' && message.runId === runId) {
            message.status = 'aborted'; message.error = t('Stopped'); message.recovering = false;
            this.finishDuration(message);
          }
        }
        this.settleStoppedAgent(entry);
        this.changed(entry); await this.persist(); return;
      }
    }
    if (task && runId) {
      task.cancelled = true;
      if (controlCompleted && !controlError) task.cancelConfirmed = true;
      const saved = this.persist();
      this.runtime.cancel(runId);
      try { await saved; }
      finally { await task.finished; }
    }
    else {
      const answer = entry.messages.find(message => message.pendingInput || message.cancelRequested || message.recovering);
      if (!answer) { if (controlError) throw controlError; return; }
      answer.cancelRequested = true; answer.recovering = false; answer.status = 'aborted'; answer.error = t("Stopped");
      this.finishDuration(answer);
      entry.activeRunId = answer.runId;
      const cancellation: RunTask = { sessionId: entry.id, cancelled: true, finished: Promise.resolve() };
      if (answer.runId) this.tasks.set(answer.runId, cancellation);
      cancellation.finished = (async () => {
        this.changed();
        try {
          try { await this.persist(); }
          finally {
            if (this.project.conversation?.recovery?.enabled) await this.runtime.cancelConversation(this.project, entry.id);
            delete answer.cancelRequested; delete answer.pendingInput; delete answer.submittingInput; delete answer.planHandoffId;
          }
        } finally {
          delete entry.activeRunId; this.changed();
          try { await this.persist(); }
          finally { if (answer.runId && this.tasks.get(answer.runId) === cancellation) this.tasks.delete(answer.runId); this.changed(); }
        }
      })();
      await cancellation.finished;
    }
    if (entry.agent && (!entry.activeRunId || entry.activeRunId === runId)) {
      // The worker can exit after acknowledging cancel and before its final
      // snapshot arrives. Preserve completed replies and settle the active
      // follow-ups locally; the next explicit resume refreshes persisted state.
      this.settleStoppedAgent(entry);
      this.changed(); await this.persist();
    }
    if (controlError) throw controlError;
  }
  private appendAgentInput(entry: ConversationSession, requestId: string, input: ConversationQueuedInput): ConversationMessage {
    const conversationId = entry.agentConversationId ?? entry.agent!.conversationId;
    const id = `session:${conversationId}:${requestId}`;
    const reply: ConversationMessage = {id,role:'assistant',content:'',items:[],createdAt:Date.now(),sessionRequestId:requestId,
      sessionConversationId:conversationId,model:conversationModelName(input,projectParameters(this.project,input.entrypointId).fields)};
    entry.messages.push({id:`${id}:input`,role:'user',content:input.text,createdAt:input.createdAt,
      input,attachments:input.attachments,references:input.references},reply);
    return reply;
  }
  private bindUserInput(entry: ConversationSession, owner: ConversationMessage, request: InputRequest, visible = true): ConversationMessage {
    const logicalId = request.metadata?.botRequestId;
    let target = typeof logicalId === 'string' && this.project.conversation?.durable?.enabled
      ? entry.messages.find(message => message.role === 'assistant' && (message.sessionRequestId === logicalId || message.id === logicalId)) : undefined;
    const input = typeof logicalId === 'string' ? entry.agentInputs?.[logicalId] : undefined;
    if (!target && input && entry.agent) {
      target = this.appendAgentInput(entry,logicalId as string,input);
    }
    target ??= owner;
    if (target !== owner) {
      target.agentAnchorRequestId = logicalId as string;
      target.runId = owner.runId; target.args = owner.args ? [...owner.args] : undefined;
      target.userSettings = owner.userSettings; target.entrypointId = owner.entrypointId;
      target.allowBotCredentialInput = owner.allowBotCredentialInput;
      target.configurationSelection = owner.configurationSelection;
      if (owner.pendingInput?.requestId === request.requestId) delete owner.pendingInput;
      if (entry.agent?.turns.some(turn => turn.requestId === owner.sessionRequestId && turn.status === 'done')) owner.status = 'success';
    }
    if (visible) { target.pendingInput = request; target.status = 'waiting_for_input'; target.recovering = false; delete target.error; }
    return target;
  }

  private credentialUsePolicy(request: InputRequest, task: RunTask): CredentialPolicy {
    const current = this.currentUserSettings().agent.permissionPolicy;
    const ceiling = this.options.credentialPermissionCeiling;
    if (current === 'read-only' || task.credentialPolicy === 'read-only' || ceiling === 'read-only') return 'read-only';
    return ceiling !== 'workspace' && current === 'auto' && task.credentialPolicy === 'auto' && request.metadata?.credentialUsePolicy === 'auto' ? 'auto' : 'workspace';
  }

  private localCredentialTurn(entry: ConversationSession, request: InputRequest, runId: string): boolean {
    if (!request.credentialUse || request.credential || entry.origin || entry.agentOwnerId
      || this.removing.has(entry.id) || !this.tasks.get(runId)?.credentialInput) return false;
    if (this.project.conversation?.durable?.enabled) {
      // A background child or another entry can share a worker, but not a locally admitted chat turn.
      const logicalId = request.metadata?.botRequestId;
      if (typeof logicalId !== 'string') return false;
      const turn = entry.agent?.turns.find(item => item.requestId === logicalId);
      if (turn && (turn.conversationId !== (entry.agentConversationId ?? entry.agent?.conversationId) || turn.hiddenInput || turn.mode === 'report'
        || turn.status === 'done' || turn.status === 'unanswered')) return false;
      const initial = logicalId === runId || logicalId === `${runId}:agent:build`;
      const input = Object.hasOwn(entry.agentInputs ?? {}, logicalId) ? entry.agentInputs![logicalId] : undefined;
      if (!initial && !input?.allowBotCredentialInput && !entry.messages.some(message => message.role === 'user' && message.input?.allowBotCredentialInput
        && (message.input.requestId === logicalId || message.sessionRequestId === logicalId))) return false;
    }
    return true;
  }

  private conversationCredentialScope(entry: ConversationSession, request: InputRequest, runId: string, create: boolean): string | undefined {
    if (!this.options.credentialConversationHost || !this.localCredentialTurn(entry, request, runId)) return;
    return this.credentialScope(entry.id, create);
  }

  private credentialScope(id: string, create: boolean): string | undefined {
    let scope = this.credentialScopes.get(id);
    if (!scope && create) this.credentialScopes.set(id, scope = globalThis.crypto.randomUUID());
    return scope;
  }

  private receiveUserInput(entry: ConversationSession, anchor: ConversationMessage, request: InputRequest): void {
    const runId = entry.activeRunId;
    if (runId && this.credentialPrompts.has(JSON.stringify([runId, request.requestId]))) return;
    const task = runId && this.tasks.get(runId);
    if (request.credentialUse && task && runId && anchor.runId === runId) {
      // Sending live input only acknowledges IPC. The Worker may report the same
      // request again before or after its resolution event. Never repeat a host action.
      const seen = task.credentialRequests ??= new Set();
      if (seen.has(request.requestId)) return;
      seen.add(request.requestId);
      if (request.credentialUse.connector !== 'host') {
        // Older Workers accept a bare failure for retired connectors. They still
        // need a reply to unblock; never forward the legacy arguments to a host.
        void this.failCredentialUse(runId, task, request);
        return;
      }
    }
    if (entry.origin === 'host' || !request.credentialUse || !runId || !task || anchor.runId !== runId) { this.bindUserInput(entry, anchor, request); return; }
    const target = this.bindUserInput(entry, anchor, request, false);
    const resolve = (host: BotCredentialHost, approval?: BotCredentialApproval) => this.resolveCredential(target, request, host, entry, approval, true);
    const unavailable: BotCredentialHost = async () => ({ status: 'failed', reason: 'storage-unavailable' });
    const { credentialAutomaticHost, credentialConversationHost } = this.options;
    void (async () => {
      if (!this.localCredentialTurn(entry, request, runId)) {
        await resolve(async () => ({ status: 'denied', reason: 'blocked-policy' })); return;
      }
      const host = credentialConversationHost ?? credentialAutomaticHost;
      const policy = this.credentialUsePolicy(request, task);
      if (policy === 'read-only' || !host) { await resolve(unavailable); return; }
      if (request.credentialUse!.operation === 'vault.list') { await resolve(host); return; }
      if (policy === 'auto') {
        if (!credentialAutomaticHost) { await resolve(unavailable); return; }
        if (await resolve(credentialAutomaticHost, { mode: 'auto' })) return;
      }
      const scope = this.conversationCredentialScope(entry, request, runId, false);
      if (scope && await resolve(host, { scopeId: scope, mode: 'reuse' })) return;
      const scopeId = this.conversationCredentialScope(entry, request, runId, true);
      await resolve(host, scopeId ? { scopeId, mode: 'prompt' } : undefined);
    })().catch(() => this.failCredentialUse(runId, task, request));
  }
  private async failCredentialUse(runId: string, task: RunTask, request: InputRequest): Promise<void> {
    const active = () => !this.disposed && !task.cancelled && !task.stopping && this.tasks.get(runId) === task;
    if (!active()) return;
    try {
      if (!this.runtime.resolveLiveInput) throw credentialUnavailable();
      await this.runtime.resolveLiveInput(runId, { requestId: request.requestId, nodeName: request.nodeName,
        values: { status: 'failed' }, submittedAt: new Date().toISOString() });
    } catch { if (active()) this.runtime.cancel(runId); } // No live channel remains to wake the Worker.
  }
  async resume(messageId: string, requestId: string, values: Record<string, unknown>, entry = this.current): Promise<void> {
    this.assertCurrentEngine(entry);
    await this.ensureIndependentFork(entry);
    const answer = entry.messages.find((message) => message.id === messageId && message.pendingInput?.requestId === requestId);
    if (!answer?.pendingInput) { return; }
    const request = answer.pendingInput;
    if (request.credential || request.credentialUse) throw credentialUnavailable();
    const live = isLiveInput(request);
    if (live ? !entry.activeRunId || entry.activeRunId !== answer.runId || !this.runtime.resolveLiveInput
        || this.tasks.get(entry.activeRunId)?.cancelled || this.tasks.get(entry.activeRunId)?.stopping || !!answer.submittingInput : !!entry.activeRunId) return;
    requirePlanDecision(request, values);
    const allowed = Object.fromEntries(request.params.map((field) => [field.name, values[field.name] ?? request.defaultValues?.[field.name] ?? field.defaultValue ?? '']));
    const form: ParamValues = Object.fromEntries(request.params.map((field) => [field.name, projectFormValue(field, allowed[field.name])]));
    const typedValues = resolvedProjectValues(request.params, form);
    const resolved = { requestId, nodeName: request.nodeName, values: typedValues, submittedAt: new Date().toISOString(), request,
      precedingOutputItemIds: (answer.items ?? []).map((item, index) => item.id ?? String(index)) };
    answer.submittingInput = resolved;
    if (live) {
      this.changed();
      try { await this.runtime.resolveLiveInput!(entry.activeRunId!, resolved); }
      catch (error) { if (answer.submittingInput === resolved) delete answer.submittingInput; this.changed(); throw error; }
      return;
    }
    try {
      this.start(entry, { id: messageId, text: '', params: {}, entrypointId: answer.entrypointId, attachments: [], createdAt: Date.now() }, answer);
    } catch (error) {
      delete answer.submittingInput; delete answer.planHandoffId;
      throw error;
    }
    await this.persist();
  }

  private abortCredentialPrompts(runId: string): void {
    for (const prompt of this.credentialPrompts.values()) if (prompt.runId === runId) prompt.abort.abort();
  }
  private activeCredentialPrompt(answer: ConversationMessage) {
    return [...this.credentialPrompts.values()].find(prompt => prompt.answer === answer);
  }

  async captureCredential(messageId: string, requestId: string, host: BotCredentialHost, entry: ConversationSession): Promise<void> {
    const answer = entry.messages.find(message => message.id === messageId && message.pendingInput?.requestId === requestId);
    const request = answer?.pendingInput;
    if (!request?.credential || !answer || !entry.activeRunId || answer.runId !== entry.activeRunId) throw credentialUnavailable();
    await this.resolveCredential(answer, request, host, entry);
  }

  /** Start at most one native interaction without blocking the private host control pipe. */
  processHostCredential(entry: ConversationSession, answer: ConversationMessage, request: InputRequest, host: BotCredentialHost) {
    const runId = entry.activeRunId, task = runId && this.tasks.get(runId);
    if (entry.origin !== 'host' || entry.agentOwnerId || !task || !task.credentialInput || task.cancelled || task.stopping || answer.runId !== runId
      || answer.pendingInput !== request || !!request.credential === !!request.credentialUse) return 'unavailable';
    if (this.project.conversation?.durable?.enabled) {
      const id = answer.sessionRequestId ?? answer.id;
      const logicalId = request.metadata?.botRequestId;
      if (typeof logicalId === 'string') {
        if (logicalId !== id && !(id === runId && logicalId === `${runId}:agent:build`)) return 'unavailable';
        const turn = entry.agent?.turns.find(item => item.requestId === logicalId);
        if (turn && (turn.conversationId !== (entry.agentConversationId ?? entry.agent?.conversationId) || turn.hiddenInput || turn.mode === 'report'
          || turn.status === 'done' || turn.status === 'unanswered')) return 'unavailable';
      } else if (!request.credential || id !== runId || entry.agent) {
        // A root input node can run before the durable session is created. Unattributed agent input cannot.
        return 'unavailable';
      }
    }
    if (answer.submittingInput) return 'processing';
    const state = this.hostCredentialStates.get(request);
    if (state) return state;

    this.hostCredentialStates.set(request, 'processing');
    const resolve = (approval?: BotCredentialApproval) => this.resolveCredential(answer, request, host, entry, approval, false, true);
    void (async () => {
      const policy = request.credentialUse && this.credentialUsePolicy(request, task);
      if (policy === 'read-only') { await resolve(); return; }
      if (request.credentialUse?.connector === 'host' && request.credentialUse.operation === 'vault.list' && await resolve()) return;
      const scopeId = policy && this.credentialScope(entry.id, true);
      if (policy === 'auto' && await resolve({ mode: 'auto' })) return;
      if (scopeId && await resolve({ scopeId, mode: 'reuse' })) return;
      this.hostCredentialStates.set(request, 'waiting');
      await resolve(scopeId ? { scopeId, mode: 'prompt' } : undefined);
    })().catch(() => { this.hostCredentialStates.set(request, 'unavailable'); });
    return this.hostCredentialStates.get(request)!;
  }

  hostCredentialState(answer: ConversationMessage, request: InputRequest) {
    return answer.submittingInput?.requestId === request.requestId ? 'processing' : this.hostCredentialStates.get(request);
  }

  private async resolveCredential(answer: ConversationMessage, request: InputRequest, host: BotCredentialHost, entry: ConversationSession, approval?: BotCredentialApproval, silent = false, hosted = false): Promise<boolean> {
    const { requestId, credential: slot, credentialUse: use } = request;
    const runId = entry.activeRunId;
    const task = runId ? this.tasks.get(runId) : undefined;
    const authorized = answer.allowBotCredentialInput === true || this.owner(entry).agentParameters?.allowBotCredentialInput === true;
    if (!authorized || !!slot === !!use || use && !credentialUseSupported || !runId || answer.runId !== runId || !task || task.cancelled || task.stopping
      || this.disposed || (hosted ? entry.origin !== 'host' : !!entry.origin) || !this.runtime.resolveLiveInput || !silent && (answer.submittingInput || answer.pendingInput !== request)) throw credentialUnavailable();
    const promptKey = JSON.stringify([runId, requestId]);
    if (this.credentialPrompts.has(promptKey)) throw new Error(t('A secure credential prompt is already open. Try again after closing it.'));
    const abort = new AbortController();
    this.credentialPrompts.set(promptKey, { runId, answer, request, abort });
    try {
      const operation = use && parseBotCredentialUse(use);
      const policy = operation && this.credentialUsePolicy(request, task);
      let reply: Awaited<ReturnType<BotCredentialHost>>;
      if (policy === 'read-only') reply = { status: 'failed', reason: 'blocked-policy' };
      else if (approval?.mode === 'auto' && policy !== 'auto') return false;
      else {
        try { reply = await host(this.project.entryId, operation ? { action: 'use', use: operation, ...(approval && { approval }) } : { action: 'capture', slot: parseBotCredentialSlot(slot) }, abort.signal); }
        catch (error) {
          if (!operation) throw error;
          reply = { status: 'failed', reason: 'storage-unavailable' };
        }
      }
      if (abort.signal.aborted || task.cancelled || task.stopping || this.disposed || this.tasks.get(runId) !== task || entry.activeRunId !== runId
        || !silent && answer.pendingInput !== request) throw credentialUnavailable();
      if ((approval?.mode === 'auto' || approval?.mode === 'reuse') && reply === 'approval-required') {
        if (approval.mode === 'reuse' || this.credentialUsePolicy(request, task) !== 'auto') return false;
        // Older hosts may ask for interaction on an unsupported operation; Auto Approve does not open a prompt.
        reply = { status: 'denied', reason: 'blocked-policy' };
      }
      const queryResult = operation && (parseBotCredentialUseResult(reply, operation) ?? { status: 'failed', reason: 'invalid-response' });
      const capture = !operation ? parseCredentialCapture(reply) : undefined;
      const receipt = operation ? queryResult : capture;
      if (!receipt) throw credentialUnavailable();
      const resolved = { requestId, nodeName: request.nodeName, values: { ...receipt }, submittedAt: new Date().toISOString(), request };
      const resultCard = slot && capture && credentialCaptureCard(slot, capture);
      const submitting = resultCard ? { ...resolved, resultCard, precedingOutputItemIds: (answer.items ?? []).map((item, index) => item.id ?? String(index)) } : resolved;
      if (!operation) { answer.submittingInput = submitting; this.changed(); }
      try { await this.runtime.resolveLiveInput(runId, resolved); }
      catch (error) { if (answer.submittingInput === submitting) { delete answer.submittingInput; this.changed(); } throw error; }
      return true;
    } finally { this.credentialPrompts.delete(promptKey); }
  }
  async editQueued(id: string, entry = this.current): Promise<void> {
    const input = entry.queuedInputs?.find((input) => input.id === id);
    if (!input) { return; }
    entry.draft = { text: input.text, attachments: input.attachments, references: input.references, editingQueueId: id };
    (entry.parameterValues ??= {})[input.entrypointId ?? ''] = input.params;
    this.changed(); await this.persist();
  }
  async removeQueued(id: string, entry = this.current, requestId: string = globalThis.crypto.randomUUID()): Promise<void> {
    await this.ensureIndependentFork(entry);
    const input = entry.queuedInputs?.find(input => input.id === id || input.requestId === id);
    if (!input) return;
    const turn = this.queuedAgentTurn(entry, input);
    if (turn) await this.agentCommand(entry.id, { type: 'withdraw', requestId, inputId: turn.requestId });
    entry.queuedInputs = (entry.queuedInputs ?? []).filter(item => item !== input && item.id !== input.id);
    if (entry.draft?.editingQueueId === input.id) { entry.draft = { text: '', attachments: [] }; }
    this.changed(); await this.persist();
    this.drain(entry);
  }
  async cancelQueueEdit(entry = this.current): Promise<void> {
    entry.draft = { text: '', attachments: [] }; this.changed(); await this.persist(); this.drain(entry);
  }
  async runQueued(entry = this.current): Promise<void> {
    await this.ensureIndependentFork(entry);
    if (entry.recoveryPaused) { entry.recoveryPaused = false; this.recover(entry.origin === 'host' ? entry : undefined); }
    if (this.owner(entry).agentInterrupted) await this.agentCommand(entry.id, { type: 'snapshot', requestId: globalThis.crypto.randomUUID() });
    const draining = this.drain(entry, true);
    if (entry.origin === 'host') await draining;
    await this.persist();
  }
  async reorderQueued(ids: string[], entry = this.current): Promise<void> {
    const queue = entry.queuedInputs ?? [];
    if (ids.length !== queue.length || new Set(ids).size !== queue.length || ids.some((id) => !queue.some((input) => input.id === id))) { return; }
    entry.queuedInputs = ids.map((id) => queue.find((input) => input.id === id)!); this.changed(); await this.persist();
  }
  async promoteQueued(id: string, entry = this.current, requestId: string = globalThis.crypto.randomUUID()): Promise<void> {
    this.assertCurrentEngine(entry);
    const draining = this.draining.get(entry.id);
    if (draining && (draining.input.id === id || draining.input.requestId === id)) return draining.done;
    const active = this.promoting.get(entry.id);
    if (active) {
      if (active.id === id) return active.done;
      throw new Error(t('The current session is running.'));
    }
    const done = this.sendQueuedNow(id, entry, requestId);
    this.promoting.set(entry.id, { id, done });
    try { await done; }
    finally { this.promoting.delete(entry.id); }
    this.drain(entry);
  }
  private async sendQueuedNow(id: string, entry: ConversationSession, requestId: string): Promise<void> {
    const checkStop = this.stopGuard(entry);
    await this.ensureIndependentFork(entry);
    checkStop();
    const findInput = () => entry.queuedInputs?.find(input => input.id === id || input.requestId === id);
    const selected = findInput();
    const inputId = selected?.requestId ?? selected?.id ?? id;
    const alreadySent = () => entry.messages.some(message => conversationMessageRequestId(message) === inputId);
    if (!selected) {
      if (alreadySent() || this.admitted(entry, inputId)) return;
      throw new Error(t('Queued message no longer exists.'));
    }
    if (this.options.canStart?.() === false) throw new Error(t('Project data is unavailable. Follow the Server setup guidance and choose Check again.'));
    const durable = this.project.conversation?.durable?.enabled;
    const owner = this.owner(entry), agent = owner.agent;
    if (this.compacting(entry) || compactionInput(selected) && (sessionRunning(entry) || durable && agentWorkActive(owner))) {
      throw new Error(t('The current session is running.'));
    }
    if (durable && agent) {
      const targetId = entry.agentConversationId ?? agent.conversationId;
      const generation = agent.tasks.find(task => task.conversationId === targetId && task.kind === 'pi.generation' && !task.background);
      // A child outlives cancellation of this generation. Check host-held
      // input first so an incompatible change cannot stop the current reply.
      if (generation && owner === entry && !this.queuedAgentTurn(entry, selected)
        && agent.tasks.some(task => task.background || task.conversationId !== targetId)) {
        const args = projectParamArgs(projectParameters(this.project, selected.entrypointId).fields, selected.params, selected.states);
        if (this.inputConfigurationChanged(owner, selected) || this.workflowSettingsChanged(owner, selected.entrypointId, args)) {
          throw new Error(t('Wait for active tasks before changing session settings.'));
        }
      }
      // Abort just this reply, without withdrawing durably queued inputs or stopping the owner.
      if (generation) await this.agentCommand(entry.id, { type: 'cancel', scope: 'task', targetId,
        taskId: generation.id, requestId: `promote-stop:${requestId}:${generation.id}` }, undefined, undefined, owner.activeRunId);
    } else if (entry.activeRunId || entry.messages.some(message => message.pendingInput || message.cancelRequested || message.recovering)) {
      await this.stopRun(entry);
    }
    checkStop();
    if (this.disposed || this.removing.has(entry.id) || !this.sessions.includes(entry)) throw new Error(t('Conversation no longer exists.'));
    // Cancellation can stream new snapshots, replacing the queue array or admitting this input.
    const input = findInput();
    if (!input) {
      if (alreadySent()) return;
      throw new Error(t('Queued message no longer exists.'));
    }
    const turn = this.queuedAgentTurn(entry, input);
    if (turn) {
      await this.agentCommand(entry.id, { type: 'promote', requestId, inputId: turn.requestId });
      return;
    }
    const queue = entry.queuedInputs!;
    const index = queue.indexOf(input);
    queue.splice(index, 1);
    try {
      if (durable) {
        await this.dispatchQueued(input, entry, 'reject');
      } else {
        if (entry.draft?.editingQueueId) entry.draft = { text: '', attachments: [] };
        this.start(entry, { ...input, requestId: input.requestId ?? input.id });
      }
    } catch (error) {
      if (alreadySent()) return;
      // A previous success must not silently retry this failed manual submission as a follow-up.
      entry.queuePaused = true;
      const latest = entry.queuedInputs ??= [];
      if (!latest.some(item => item.id === input.id)) latest.splice(Math.min(index, latest.length), 0, input);
      this.changed(); await this.persist(); throw error;
    }
    await this.persist();
  }
  private queuedAgentTurn(entry: ConversationSession, input: ConversationQueuedInput) {
    if (!this.project.conversation?.durable?.enabled) return;
    const agent = this.owner(entry).agent, conversationId = entry.agentConversationId ?? agent?.conversationId;
    return agent?.turns.find(turn => turn.conversationId === conversationId && turn.requestId === (input.requestId ?? input.id));
  }
  async retry(id: string, entry = this.current, allowBotArtifactPublish?: true, allowBotCredentialInput?: true): Promise<void> {
    this.assertCurrentEngine(entry);
    const index = entry.messages.findIndex((message) => message.id === id && message.role === 'assistant');
    if (index < 0) return;
    await this.ensureIndependentFork(entry);
    const answer = entry.messages[index];
    if (answer?.recovering && !entry.activeRunId && !answer.cancelRequested) {
      const anchor = this.project.conversation?.durable?.enabled ? this.agentAnchor(this.owner(entry)) : undefined;
      if (!allowBotArtifactPublish && (anchor?.allowBotArtifactPublish || answer.allowBotArtifactPublish || entry.agentParameters?.allowBotArtifactPublish)) {
        throw new Error(t('Resume this delivery turn from the local Studio conversation.'));
      }
      if (!allowBotCredentialInput && (anchor?.allowBotCredentialInput || answer.allowBotCredentialInput || entry.agentParameters?.allowBotCredentialInput)) throw credentialUnavailable();
      if (anchor) anchor.recoveryAttempts = 0;
      entry.recoveryPaused = false; answer.recoveryAttempts = 0; answer.status = 'running'; this.recover(); await this.persist(); return;
    }
    const user = [...entry.messages.slice(0, index)].reverse().find((message) => message.role === 'user' && message.status !== 'steer');
    if (!user || entry.activeRunId && !entry.agent) { return; }
    // A failed bootstrap has a durable input checkpoint but no Agent receipt.
    // Retrying that row must reuse its identity. A later follow-up gets a new
    // request ID and imports the original input as unanswered history.
    const bootstrap = this.project.conversation?.durable?.enabled && !entry.agent && !entry.agentOwnerId &&
      !entry.activeRunId && entry.messages.at(-1) === answer && !answer.sessionRequestId && answer.status === 'failed';
    if ((this.project.conversation?.engine === 'llm' || bootstrap) && answer?.runId && user.input) {
      if (answer.status !== 'failed' && answer.status !== 'aborted' && answer.status !== 'timed_out') return;
      const prior = { ...answer };
      const parameters = entry.agentParameters;
      answer.items = []; answer.content = ''; answer.recovering = false;
      answer.userSettings = this.currentUserSettings();
      answer.folderBotProfile = this.options.folderBotProfile?.();
      answer.allowBotArtifactPublish = allowBotArtifactPublish;
      answer.allowBotCredentialInput = allowBotCredentialInput;
      if (bootstrap && parameters) {
        entry.agentParameters = { ...parameters, userSettings: answer.userSettings,
          folderBotProfile: answer.folderBotProfile, allowBotArtifactPublish, allowBotCredentialInput };
      }
      try { this.start(entry, { ...user.input, id: answer.id!, createdAt: user.createdAt ?? Date.now() }, answer); }
      catch (error) { Object.assign(answer, prior); entry.agentParameters = parameters; throw error; }
      await this.persist(); return;
    }
    if (user.input) { await this.send({ ...user.input, allowBotArtifactPublish, allowBotCredentialInput }, entry, true); return; }
    const parameters = projectParameters(this.project, user.entrypointId);
    const params: ParamValues = { ...entry.parameterValues?.[user.entrypointId ?? ''] };
    for (const field of parameters.fields) { const index = user.args?.indexOf(field.flag ?? '') ?? -1; if (index >= 0) { params[field.name] = user.args![index + 1]; } }
    await this.send({ text: user.content, params, entrypointId: user.entrypointId, attachments: user.attachments ?? [], references: user.references, allowBotArtifactPublish, allowBotCredentialInput }, entry, true);
  }
  private assertCurrentEngine(entry: ConversationSession): void {
    if (archivedConversation(this.project, entry)) throw new Error(t('This conversation belongs to a different Bot engine.'));
  }
  async idle(): Promise<void> { while (this.tasks.size) { await Promise.all([...this.tasks.values()].map((task) => task.finished)); } }
  dispose(): void {
    for (const prompt of this.credentialPrompts.values()) prompt.abort.abort();
    this.credentialScopes.clear();
    this.disposed = true;
    clearTimeout(this.agentSave); this.agentSave = undefined;
    void this.persist().catch(error => this.options.log(String(error)));
    for (const owner of this.sessions.filter(session => !session.agentOwnerId)) this.rejectAgentWaiters(owner.id, Object.assign(new Error('The agent host closed.'), { code: 'STEAMHARNESS_WORKER_INTERRUPTED' }));
    if (!this.project.conversation?.recovery?.enabled) for (const entry of this.sessions) void this.stop(entry, undefined, { terminateWorker: true }).catch(error => this.options.log(String(error)));
  }
}

export { sessionRunning } from './workflow-types';

function conversationAttachmentInputs(attachments: Attachment[], inline: NonNullable<Project['conversation']>['attachments'] = { images: true }, imagesOnly = false) {
  const media: Record<'images' | 'videos' | 'files', Attachment[]> = { images: [], videos: [], files: [] };
  const paths: string[] = [];
  for (const file of attachments) {
    const channel = file.kind === 'image' ? 'images' : file.mimeType.startsWith('video/') ? 'videos' : 'files';
    if (inline?.[channel] && (channel === 'images' ? isInlineConversationImage(file.mimeType, file.size) : !imagesOnly)) media[channel].push(file);
    else if (file.path) paths.push(file.path);
    else throw new Error(t('Attachment file is unavailable: {0}', file.name));
  }
  return { media, paths };
}
