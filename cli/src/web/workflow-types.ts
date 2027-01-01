import { t } from './localization';
import { isEffortSelector, projectParamArgs as baseProjectParamArgs, projectParamValue, projectParamEffectiveValue, validateProjectValues as validateForm } from '@steamharness/kanban-project';
export { projectFormValue, projectParamEffectiveValue, projectParamValue } from '@steamharness/kanban-project';
import { offersPersistentReasoning, readModelCost, resolveModelContextWindowOptions, type AgentModelCost } from '@steamharness/project-configuration';
import type { KanbanArtifactConfig, KanbanBridgeCall } from '@steamharness/kanban-project';
import type { ProjectDependencies } from '@steamharness/project-manifest';
import type { ProjectInfoContract } from '@steamharness/project-info';
import type { LLMBotModelRequestSnapshot } from 'steamharness';
import type { AgentSessionCommand, AgentSessionReceipt, AgentSessionSnapshot } from 'steamharness/agent';
import type { PathReference } from './conversation-paths';

export type ProjectKind = 'bot' | 'workflow' | 'kanban';

export interface Field {
  name: string;
  flag?: string;
  shortFlag?: string;
  type: string;
  control?: string;
  panel?: string;
  label?: string;
  description?: string;
  command?: string;
  required?: boolean;
  defaultValue?: string;
  fixedValue?: string;
  userSetting?: import("steamharness").UserSettingParamBinding;
  /** Current host value for display only; inherited values are never serialized as overrides. */
  userSettingValue?: string;
  /** Public display metadata only. Model credentials never enter parameter fields. */
  userModelSources?: Record<string, 'system' | 'third-party'>;
  userPersistentModels?: string[];
  userModelContextWindows?: Record<string, { defaultWindow?: number; options: number[] }>;
  userModelCosts?: Record<string, AgentModelCost>;
  userUnavailableModels?: { model: string; name: string; temporarilyUnavailable?: true }[];
  multiple?: boolean;
  resolveOnInput?: boolean;
  options?: { value: string; label?: string; description?: string; command?: string }[];
  accept?: string[];
  format?: 'json';
  step?: number;
  audio?: { maxDurationSeconds?: number; maxBytes?: number };
  image?: import("steamharness").ImageParamOptions;
  range?: { min: number; max: number; step: number };
}

export interface ParamLayout {
  actions: (
    | { kind: 'quick' | 'auxiliary'; id: string; label: string; icon?: string; summary?: string[]; params: string[] }
    | { kind: 'mode'; name: string }
    | { kind: 'slash'; name: string }
  )[];
}

export type ParamValue = string | string[];
export type ParamValues = Record<string, ParamValue>;
export interface ParamState {
  value?: ParamValue | null;
  visible?: boolean;
  disabled?: boolean;
  resolvedOptions?: Field['options'] | null;
  options?: Record<string, { visible?: boolean; disabled?: boolean }>;
}

export interface Parameters {
  fields: Field[];
  paramLayout?: ParamLayout;
  paramResolver?: { enabled: true };
  tools?: Tool[];
  tokenUsage?: { enabled: boolean; display?: boolean };
}

export interface Execution {
  kind: 'sequence';
  children: ExecutionItem[];
}
export type ExecutionItem =
  | { kind: 'node'; nodeId: string; callId: string; standardName?: string; [key: string]: unknown }
  | { kind: 'branch'; branchId: string; label?: string; condition?: string; decision?: Extract<ExecutionItem, { kind: 'node' }>; branches: { label?: string; condition?: string; kind: string; children: ExecutionItem[] }[] }
  | { kind: 'loop'; loopId: string; label?: string; condition?: string; decision?: Extract<ExecutionItem, { kind: 'node' }>; children: ExecutionItem[] };

export interface Entrypoint extends Parameters {
  readOnly?: boolean;
  id: string;
  title?: string;
  description?: string;
  group?: { id: string; title: string; order?: number };
  execution?: Execution;
}

export interface ParamRequest {
  draftText: string;
  args: string[];
  inputMode: 'form' | 'raw';
  trigger: { kind: 'init' | 'input' } | { kind: 'param'; paramName: string };
}

export interface Project extends Parameters, ProjectDependencies {
  distribution?: 'source' | 'release';
  sourceUri?: string;
  releasePreview?: boolean;
  agentModelPolicy?: { allowThirdParty?: boolean };
  entryId: string;
  aggregateName: string;
  entries: import("@steamharness/project-manifest").ProjectEntry[];
  defaultEntry: string;
  entryRoot: string;
  projectCard?: import('@steamharness/project-card-metadata').ProjectCardMetadata;
  aggregateProjectCard?: import('@steamharness/project-card-metadata').ProjectCardMetadata;
  id: string;
  uri: string;
  folderPath: string;
  name: string;
  manifest?: { name?: string; version?: string; description?: string };
  projectType: ProjectKind;
  entrypoints: Entrypoint[];
  execution?: Execution;
  definitions?: { nodes: Record<string, { name?: string; standardName?: string; [key: string]: unknown }>; [key: string]: unknown };
  diagnostics?: { warnings?: { message: string }[]; violations?: { message: string }[] };
  defaultEntrypoint?: string;
  artifactEntry?: string;
  kanban?: KanbanArtifactConfig;
  projectInfo?: ProjectInfoContract;
  requiresLogin?: boolean;
  assistant?: { workdir: string; roots: AssistantWorkspaceFolder[]; standalone?: boolean; storageScope?: 'managed-project'; workspaceBound?: true };
  conversation?: {
    engine?: 'agent' | 'llm';
    collapseIntermediate?: boolean;
    commands?: ConversationCommandDefinition[];
    footer?: ConversationFooterItem[];
    userInput?: {
      hideComposer?: boolean;
      effects?: {
        when: { type?: string; nodeName?: string; values?: Record<string, string | number | boolean | string[]> };
        params: ParamValues;
      }[];
    };
    folderSelection?: { enabled: true; options?: ConversationWorkspaceOption[]; lastWorkdir?: string | null };
    attachments?: { images?: boolean; videos?: boolean; files?: boolean };
    inputQueue?: { enabled?: boolean };
    recovery?: { enabled: true; startup?: "automatic" | "manual" };
    durable?: { enabled: true };
  };
}

export interface ConversationWorkspaceOption {
  id: string;
  name: string;
  path: string;
  managed?: true;
}

export interface ConversationCommandDefinition {
  command: string;
  label: string;
  description?: string;
  localizedLabel?: Record<string, string>;
  localizedDescription?: Record<string, string>;
  action: { kind: 'prompt'; text: string } | { kind: 'export' };
}

export interface ConversationFooterItem {
  text?: string;
  localizedText?: Record<string, string>;
  param?: string;
  when?: { param: string; value: string };
}

export interface AssistantWorkspaceFolder { uri: string; folderPath: string; name: string }

export interface Tool { name: string; label?: string; description?: string; enabled?: boolean; autoApprove?: boolean }
export type ToolPolicies = Record<string, { enabled?: boolean; autoApprove?: boolean }>;
export interface Attachment {
  id: string; name: string; mimeType: string; size: number; kind: 'image' | 'file';
  storage: 'local' | 'server'; projectId?: string; conversationId?: string; createdAt: string;
  path?: string; url?: string; previewUrl?: string;
}
export interface Upload { name: string; mimeType?: string; data?: string; path?: string }
export interface InputRequest {
  requestId: string; nodeName: string; title: string; description?: string; params: Field[];
  credential?: import('steamharness').BotCredentialSlot;
  credentialUse?: import('steamharness').BotCredentialUse;
  defaultValues?: Record<string, unknown>; createdAt?: string;
  metadata?: { type?: string; toolName?: string; toolArguments?: unknown; [key: string]: unknown };
}
type ResultCell = string | number;
export interface ResultCard {
  title: string;
  status: { label: string; tone: 'success' | 'warning' | 'danger' };
  fields?: { label: string; value: ResultCell }[];
  message?: string;
  table?: { columns: string[]; rows: ResultCell[][] };
}

export interface ResolvedInput { requestId: string; nodeName: string; values: Record<string, unknown>; submittedAt: string; request?: InputRequest; precedingOutputItemIds?: string[]; resultCard?: ResultCard }

export interface OutputItem {
  id?: string;
  title?: string;
  content: unknown;
  contentType?: string;
  display?: { type: 'ring'; placement?: 'inline' | 'composer-right' };
  collapsed?: boolean;
  metadata?: Record<string, unknown>;
}

export interface TimerRecord {
  timerId: string; title: string; startedAt: string; endedAt?: string; durationMs?: number;
  status: 'running' | 'success' | 'failed' | 'cleared'; message?: string;
}

export interface Report {
  status: string;
  durationMs?: number;
  output?: { items?: OutputItem[] };
  error?: { message?: string; metadata?: Record<string, unknown> };
  result?: { success?: boolean; data?: unknown; error?: { message?: string; metadata?: Record<string, unknown> } };
  runId?: string;
  pendingUserInput?: InputRequest;
  resolvedUserInputs?: ResolvedInput[];
  tokenUsage?: { enabled: true; display: boolean; run: Record<string, unknown> };
  nodes?: Record<string, unknown>[];
  logs?: string;
  files?: Attachment[];
  timers?: TimerRecord[];
  [key: string]: unknown;
}

export interface Run {
  readOnly?: boolean;
  /** Local host cancellation; never serialized to project workers. */
  abortSignal?: AbortSignal;
  entryCall?: import('steamharness').EntryCallSource;
  entryChain?: string[];
  transientCall?: true;
  userSettings?: import('steamharness').UserSettings;
  /** Reattach the durable owner without resubmitting a historical input. */
  resumeAgent?: boolean;
  interruptAgent?: boolean;
  configurationRunId?: string;
  configurationSelection?: {id:string;profileKey:string;subject:string};
  resumeConfiguration?: boolean;
  agentCommands?: { command: AgentSessionCommand; scopeId: string; attachments?: Attachment[] }[];
  project: Project;
  conversationId: string;
  args: string[];
  entrypointId?: string;
  runId?: string;
  resolvedInputs?: ResolvedInput[];
  resumeAfterRequestId?: string;
  toolPermissionPolicies?: ToolPolicies;
  /** Internal host admission; never read from browser or model arguments. */
  allowBotSettings?: true;
  allowEntryCalls?: true;
  allowBotArtifactPublish?: true;
  allowBotCredentialInput?: true;
  allowBotCredentialStructured?: true;
  allowBotCredentialUse?: true;
  botCredentialUseOperations?: readonly import('steamharness').BotCredentialUseOperation[];
  botCredentialScopedOperations?: readonly import('steamharness').BotCredentialUseOperation[];
  folderBotProfile?: import('steamharness').FolderBotProfile;
  /** Set only for a linked checkout created by this host. */
  gitWorktree?: true;
  /** Host-resolved execution directory for a folder-selection session. */
  workdir?: string;
}

export interface Runtime {
  openConversationView?: import("./conversation-view").OpenConversationView;
  listSkills?(project: Project, entrypointId?: string): Promise<import('steamharness').AgentSkillGuide[]>;
  readSkill?(project: Project, skillId: string, entrypointId?: string): Promise<import('steamharness').AgentSkillPreview>;
  agentControl?(runId: string, command: AgentSessionCommand, scopeId: string, attachments?: Attachment[]): Promise<AgentSessionReceipt>;
  forkAgentConversation?(project: Project, conversationId: string, command: Extract<AgentSessionCommand, { type: 'fork' }>): Promise<AgentSessionReceipt>;
  isolateAgentConversation?(project: Project, sourceConversationId: string, conversationId: string, targetId: number, retireSource: boolean, fileIds: string[], allowEmptySource?: boolean): Promise<{ replacements: { from: string; to: string }[]; files: Attachment[]; empty?: true }>;
  available: boolean;
  kanbanBridge?(project: Project, call: KanbanBridgeCall, signal?: AbortSignal, viaBoard?: string): Promise<unknown>;
  inspect(paths: string[], entryId?: string): Promise<{ projects: Omit<Project, 'uri'>[]; errors: string[] }>;
  resolveParams(project: Project, request: ParamRequest, entrypointId?: string): Promise<{ params?: Record<string, ParamState> }>;
  run(request: Run, onEvent: (event: Record<string, unknown>) => void, onModelRequest?: (request: LLMBotModelRequestSnapshot) => void): Promise<Report>;
  resolveLiveInput?(runId: string, input: ResolvedInput): Promise<void>;
  uploadFiles(project: Project, conversationId: string, files: Upload[]): Promise<Attachment[]>;
  readFile(project: Project, id: string): Promise<{ reference: Attachment; path: string }>;
  deleteFiles(project: Project, conversationId: string, ids: string[]): Promise<void>;
  deleteConversation(project: Project, conversationId: string): Promise<void>;
  cancelConversation(project: Project, conversationId: string): Promise<void>;
  cancel(runId?: string): void;
  suspend?(runId: string): void;
  dispose(): void;
}

export interface ConversationMessage {
  /** The host keeps hunks in local history. Pages request them only when a review is opened. */
  gitReview?: import('./bot-git-types').GitReview;
  botOrigin?: BotOrigin;
  userSettings?: import('steamharness').UserSettings;
  folderBotProfile?: Run['folderBotProfile'];
  allowBotArtifactPublish?: true;
  allowBotCredentialInput?: true;
  configurationSelection?: Run['configurationSelection'];
  contextEpoch?: number;
  sessionRequestId?: string;
  /** Logical turn owning a resumed durable worker; runId remains the worker identity. */
  agentAnchorRequestId?: string;
  sessionConversationId?: number;
  entryId?: number;
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  items?: OutputItem[];
  error?: string;
  status?: string;
  recovering?: boolean;
  cancelRequested?: boolean;
  recoveryAttempts?: number;
  durationMs?: number;
  createdAt?: number;
  /** Model display name captured for this answer, independent of the selection ID. */
  model?: string;
  attachments?: Attachment[];
  references?: PathReference[];
  args?: string[];
  entrypointId?: string;
  runId?: string;
  pendingInput?: InputRequest;
  resolvedInputs?: ResolvedInput[];
  submittingInput?: ResolvedInput;
  /** Keep the submitted decision recoverable until the durable continuation is admitted. */
  planHandoffId?: string;
  tokenUsage?: Report['tokenUsage'];
  report?: Report;
  /** Private local diagnostics. Strip from browser state and exports. */
  modelRequest?: { executionId: string; snapshot: LLMBotModelRequestSnapshot; previous?: LLMBotModelRequestSnapshot[] };
  modelRequestExecutionId?: string;
  modelRequestCount?: number;
  events?: Record<string, unknown>[];
  input?: Omit<ConversationQueuedInput, 'id' | 'createdAt'>;
  files?: Attachment[];
  timers?: TimerRecord[];
}

interface BotOrigin { caller: import('steamharness').EntryCallSource; chain: string[] }
export interface ConversationQueuedInput {
  /** Trace commands target the existing owner without submitting new project parameters. */
  compactControl?: { instructions?: string };
  botOrigin?: BotOrigin; entrySubmission?: { params: ParamValues; fileKeys?: string[] }; configurationSelection?: Run['configurationSelection']; configurationPending?: boolean; hostQueued?: boolean; allowBotArtifactPublish?: true; allowBotCredentialInput?: true; id: string; requestId?: string; text: string; params: ParamValues; states?: Record<string, ParamState>; entrypointId?: string; attachments: Attachment[]; references?: PathReference[]; workdir?: string; createdAt: number;
}

export interface ConversationSession {
  dependencyBinding?: string;
  historyCopy?: string;
  origin?: 'host';
  engine?: NonNullable<Project['conversation']>['engine'];
  agentParameters?: { botOrigin?: BotOrigin; userSettings?: import('steamharness').UserSettings; folderBotProfile?: Run['folderBotProfile']; allowBotArtifactPublish?: true; allowBotCredentialInput?: true; configurationRevision?: number; configurationSelection?: Run['configurationSelection']; args: string[]; entrypointId?: string; policies: unknown };
  /** New checkouts start detached. Older records identify the worktree by its generated branch. */
  gitWorktree?: { source: string; baseRef?: string; baseCommit?: string } & ({ id: string } | { branch: string });
  /** Fixed after the first message when folder selection is enabled. */
  workdir?: string;
  agent?: AgentSessionSnapshot;
  agentOwnerId?: string;
  agentConversationId?: number;
  forkSource?: { sessionId: string; entryId?: number; agentOwnerId?: string; agentConversationId?: number };
  agentCommands?: { command: AgentSessionCommand; scopeId: string; attachments?: Attachment[] }[];
  /** Presentation metadata only; Harness owns input scheduling and consumption. */
  agentInputs?: Record<string, ConversationQueuedInput>;
  id: string;
  title: string;
  pinnedAt?: number;
  createdAt?: number;
  updatedAt?: number;
  messages: ConversationMessage[];
  parameterValues?: Record<string, ParamValues>;
  parameterRevisions?: Record<string, Record<string, string>>;
  toolPermissionPolicies?: ToolPolicies;
  queuedInputs?: ConversationQueuedInput[];
  /** Preserved across restarts; only a successful run resumes automatic sending. */
  queuePaused?: boolean;
  recoveryPaused?: boolean;
  agentInterrupted?: boolean;
  draft?: { text: string; attachments: Attachment[]; references?: PathReference[]; editingQueueId?: string };
  activeRunId?: string;
}

export function archivedConversation(project: Project, session?: ConversationSession): boolean {
  const engine = project.conversation?.engine;
  return !!session && engine !== undefined && (session.engine ?? 'agent') !== engine;
}

export interface ConversationDraftUpdate { id: string; create?: boolean; draft: NonNullable<ConversationSession['draft']> }

export function conversationModelName(input: Pick<ConversationQueuedInput, 'params' | 'states'>, fields: Field[] = []): string | undefined {
  const field = fields.find(field => field.name === 'model');
  const raw = input.params.model ?? input.states?.model?.value ?? field?.defaultValue;
  const model = field ? projectParamEffectiveValue(field, raw === null ? undefined : raw) : raw;
  if (typeof model !== 'string' || !model) return;
  const options = input.states?.model?.resolvedOptions ?? field?.options;
  return options?.find(option => option.value === model)?.label?.trim() || model;
}

export function messageSettled(message: ConversationMessage): boolean {
  return !['sending', 'running', 'waiting_for_input'].includes(message.status ?? '')
    && !message.pendingInput && !message.submittingInput && !message.cancelRequested;
}

export function conversationMessageRequestId(message: ConversationMessage): string | undefined {
  const agentInput = message.role === 'user' ? message.id?.match(/^session:\d+:(.+):input$/)?.[1] : undefined;
  return message.sessionRequestId ?? message.input?.requestId ?? agentInput ?? message.id?.replace(/^steer:/, '');
}

export function compactionInput(input: Pick<ConversationQueuedInput, 'text' | 'attachments' | 'references'>): boolean {
  return !input.references?.length && !input.attachments.length && (input.text === '/compact' || input.text === '/summarize');
}

export function compactionCommand(command: ConversationCommandDefinition): boolean {
  return command.action.kind === 'prompt' && compactionInput({ text: command.action.text, attachments: [] });
}

export function compactionRunning(session: ConversationSession): boolean {
  const id = session.agentConversationId ?? session.agent?.conversationId;
  return !!session.agent?.tasks.some(task => task.kind === 'pi.compaction' && task.conversationId === id);
}

// Idle compaction appends its summary to the last answer. The controller puts
// display widgets and entry cards after the turn, regardless of creation order.
export function hasFreshCompaction(session: ConversationSession): boolean {
  const last = session.messages.at(-1);
  if (last?.role !== 'assistant' || compactionRunning(session)) return false;
  const items = last.items ?? last.report?.output?.items ?? [];
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.display || item.metadata?.kind === 'entry-card') continue;
    if (item.metadata?.kind !== 'agent-part' || item.metadata.partType !== 'compaction') return false;
    const content = item.content as { status?: unknown; summary?: unknown } | undefined;
    return (item.metadata.status ?? content?.status) === 'success'
      && typeof content?.summary === 'string' && content.summary.trim().length > 0;
  }
  return false;
}

// Compaction creates a task, not a user message and assistant reply.
export function compactionAccepted(session: ConversationSession, input: ConversationQueuedInput, id: string): boolean {
  const agent = session.agent;
  return !!agent && compactionInput(input) && agent.receipts.some(receipt => receipt.requestId === id
    && receipt.conversationId === (session.agentConversationId ?? agent.conversationId)
    && receipt.status === 'accepted' && receipt.taskId !== undefined && receipt.submissionId === undefined);
}

export function planHandoffActive(session: ConversationSession): boolean {
  return !!session.activeRunId && session.messages.some(message => message.runId === session.activeRunId && message.planHandoffId);
}

export function conversationHistoryStatus(session: ConversationSession): string | undefined {
  if (session.messages.some(message => message.pendingInput)) return 'waiting_for_input';
  if (sessionRunning(session)) return 'running';
  const context = session.agent?.contexts.find(context => context.conversationId === (session.agentConversationId ?? session.agent?.conversationId));
  if (context?.backgroundCount ?? session.agent?.backgroundCount) return 'background';
  return session.messages.at(-1)?.status;
}

export function sessionRunning(session: ConversationSession): boolean {
  if (session.agentInterrupted || session.recoveryPaused) return false;
  if (!session.agent) return !!session.activeRunId;
  if (planHandoffActive(session)) return true;
  const id = session.agentConversationId ?? session.agent.conversationId;
  const context = session.agent.contexts.find(context => context.conversationId === id);
  if (context?.foreground ?? (id === session.agent.conversationId ? session.agent.foreground
    : session.agent.turns.some(turn => turn.conversationId === id && turn.status === 'placed'))) return true;
  const owned = new Set([id]);
  let size = 0;
  while (size !== owned.size) {
    size = owned.size;
    for (const child of session.agent.conversations) {
      if (child.parentId !== undefined && child.forkEntryId === undefined && owned.has(child.parentId)) owned.add(child.id);
    }
  }
  return session.agent.tasks.some(task => owned.has(task.conversationId));
}

export const projectTypeLabels: Record<ProjectKind, string> = {
  get bot() { return t("Bot"); },
  get workflow() { return t("Workflow"); },
  get kanban() { return t("Kanban"); },
};

export function projectParameters(project: Project, entrypointId?: string): Parameters {
  return project.entrypoints.find((entry) => entry.id === entrypointId) ?? project;
}

// Older Bot descriptors include empty and "off" choices. Keep the web picker,
// restored drafts and submitted arguments on the same reasoning level.
export function projectParamOptions(field: Field, state?: ParamState) {
  const options = state?.resolvedOptions ?? field.options ?? [];
  return isEffortSelector(field) ? options.filter(option => option.value !== '' && option.value !== 'off') : options;
}

export function projectWithUserSettings(project: Project, settings: import('steamharness').UserSettings): Project {
  const models = (settings.agent.models ?? []).filter(model => project.agentModelPolicy?.allowThirdParty !== false || model.source === 'system');
  const sources = Object.fromEntries(models.map(model => [model.id, model.source]));
  const persistentModels = models.filter(model =>
    offersPersistentReasoning(model, settings.agent.modelAttributes?.[model.id])).map(model => model.id);
  const modelContextWindows: Record<string, { defaultWindow?: number; options: number[] }> = {};
  const modelCosts: Record<string, AgentModelCost> = {};
  for (const model of models) {
    const attributes = settings.agent.modelAttributes?.[model.id];
    const resolved = resolveModelContextWindowOptions(attributes);
    if (resolved.options.length > 0 || resolved.defaultWindow !== undefined) {
      modelContextWindows[model.id] = resolved;
    }
    const cost = readModelCost(attributes?.cost);
    if (cost) modelCosts[model.id] = cost;
  }
  const executableSystemModels = new Set(models.filter(model => model.source === 'system').map(model => model.model));
  const unavailableModels = (settings.agent.unavailableSystemModels ?? [])
    .filter(item => !executableSystemModels.has(item.model))
    .map(item => ({ model: item.model, name: item.name, ...(item.temporarilyUnavailable ? { temporarilyUnavailable: true as const } : {}) }));
  // The composer can open during a run, when background parameter resolution is paused.
  const modelOptions = models.map(model => ({ value: model.id, label: model.name, description: model.model }));
  const fields = (parameters: Parameters) => parameters.fields.map(field => {
    if (!field.userSetting) return field;
    if (field.userSetting.key === 'agent.model' && settings.agent.models === undefined) {
      // Standalone CLI Web has no settings editor. The resolver supplies project models.
      const { userSetting: _binding, userSettingValue: _value, userModelSources: _sources, userPersistentModels: _persistent, userModelContextWindows: _contextWindows, userModelCosts: _costs, userUnavailableModels: _unavailable, ...fallback } = field;
      return fallback;
    }
    return field.userSetting.key === 'agent.model'
      ? { ...field, options: modelOptions, userModelSources: sources, userSettingValue: models[0]?.id ?? '',
        ...(parameters.fields.some(f => isEffortSelector(f) && f.options?.some(o => o.value === 'persistent'))
          && { userPersistentModels: persistentModels }),
        ...(Object.keys(modelContextWindows).length ? { userModelContextWindows: modelContextWindows } : {}),
        ...(Object.keys(modelCosts).length ? { userModelCosts: modelCosts } : {}),
        ...(unavailableModels.length ? { userUnavailableModels: unavailableModels } : {}) }
      : { ...field, userSettingValue: settings.agent.permissionPolicy };
  });
  return { ...project, fields: fields(project), entrypoints: project.entrypoints.map(entry => ({ ...entry, fields: fields(entry) })) };
}

export interface ModelContextWindowState {
  modelField?: Field;
  defaultWindow?: number;
  options: number[];
  effectiveWindow?: number;
  explicitWindow?: number;
}

export function modelContextWindowState(fields: readonly Field[], values: ParamValues): ModelContextWindowState {
  const modelField = fields.find(field => field.name === 'model' && field.userModelContextWindows);
  if (!modelField?.userModelContextWindows) return { options: [] };
  const selected = projectParamEffectiveValue(modelField, values.model);
  const entry = typeof selected === 'string' ? modelField.userModelContextWindows[selected] : undefined;
  if (!entry) return { modelField, options: [] };
  const options = entry.options;
  const defaultWindow = entry.defaultWindow ?? options[0];
  const raw = typeof values.contextWindow === 'string' ? values.contextWindow.trim() : '';
  const parsed = /^\d+$/.test(raw) ? Number(raw) : undefined;
  const explicitWindow = parsed !== undefined && options.includes(parsed) ? parsed : undefined;
  const effectiveWindow = explicitWindow ?? defaultWindow;
  return {
    modelField,
    ...(defaultWindow !== undefined ? { defaultWindow } : {}),
    options,
    ...(effectiveWindow !== undefined ? { effectiveWindow } : {}),
    ...(explicitWindow !== undefined ? { explicitWindow } : {}),
  };
}

export function projectParamArgs(fields: Field[], values: ParamValues, states: Record<string, ParamState> = {}): string[] {
  const args = baseProjectParamArgs(fields, values, states);
  if (!fields.some(field => field.name === 'contextWindow' || field.flag === '--context-window')) {
    const context = modelContextWindowState(fields, values);
    if (context.explicitWindow !== undefined) {
      args.push('--context-window', String(context.explicitWindow));
    }
  }
  return args;
}


export function applyOutputChunk(items: OutputItem[], value: unknown): void {
  if (!value || typeof value !== 'object') { return; }
  const chunk = value as { type?: string; item?: OutputItem; itemId?: string; delta?: unknown };
  if (chunk.type === 'output_item_start' && chunk.item) {
    const index = items.findIndex((item) => item.id && item.id === chunk.item?.id);
    if (index >= 0) { items[index] = { ...chunk.item }; }
    else { items.push({ ...chunk.item }); }
  } else if (chunk.type === 'output_item_delta') {
    const item = items.find((entry) => entry.id === chunk.itemId);
    if (item) {
      if (chunk.item) {
        const { metadata, ...patch } = chunk.item;
        Object.assign(item, patch);
        if (metadata !== undefined) { item.metadata = { ...item.metadata, ...metadata }; }
      }
      if (typeof chunk.delta === 'string') {
        const combined = `${typeof item.content === 'string' ? item.content : ''}${chunk.delta}`;
        const maxLength = item.metadata?.maxContentLength;
        if (typeof maxLength === 'number' && Number.isSafeInteger(maxLength) && maxLength > 0 && combined.length > maxLength) {
          const start = combined.length - maxLength;
          const newline = combined.indexOf('\n', start);
          item.content = newline >= start && newline - start <= Math.min(2048, Math.floor(maxLength / 4))
            ? combined.slice(newline + 1)
            : combined.slice(start);
        } else {
          item.content = combined;
        }
      }
      else if (Array.isArray(item.content) && Array.isArray(chunk.delta)) { item.content = [...item.content, ...chunk.delta]; }
      else if (item.content !== null && typeof item.content === 'object' && chunk.delta !== null && typeof chunk.delta === 'object') {
        item.content = { ...item.content, ...chunk.delta };
      }
      else if (chunk.delta !== undefined) { item.content = chunk.delta; }
    }
  }
}

export function outputText(items: OutputItem[]): string {
  return items.filter((item) => !item.collapsed && item.metadata?.plan !== true && ['text', 'markdown', undefined].includes(item.contentType))
    .map((item) => typeof item.content === 'string' ? item.content : '').filter(Boolean).join('\n\n');
}

export function validateProjectValues(fields: Field[], values: ParamValues, states: Record<string, ParamState> = {}): void {
  validateForm(fields,values,states,t);
}

export function validateConversationCommandStates(fields: Field[], states: Record<string, ParamState>, definitions: ConversationCommandDefinition[] = []): void {
  const commands = definitions.map(definition => definition.command);
  for (const field of fields.filter(field => field.panel === 'slash')) {
    commands.push(...(field.type === 'boolean' ? [field.command ?? field.name]
      : (states[field.name]?.resolvedOptions ?? field.options ?? []).map(option =>
          option.command ?? field.options?.find(original => original.value === option.value)?.command ?? option.value)));
  }
  const seen = new Set<string>();
  for (const command of commands) {
    if (!/^[a-z][a-z0-9_-]*$/.test(command) || seen.has(command)) { throw new Error(t("Slash command \"{0}\" must be unique and use lowercase letters, digits, underscores or hyphens.", command)); }
    seen.add(command);
  }
}

export function mergeProjectParamStates(states: Record<string, ParamState>, patches: Record<string, ParamState> = {}): Record<string, ParamState> {
  const next = { ...states };
  for (const [name, patch] of Object.entries(patches)) {
    const options: NonNullable<ParamState['options']> = patch.resolvedOptions === undefined ? { ...states[name]?.options } : {};
    for (const [value, option] of Object.entries(patch.options ?? {})) {
      options[value] = { ...options[value], ...option };
    }
    next[name] = { ...states[name], ...patch, options };
  }
  return next;
}

/** Older pending plans carried an approval default. Never use it as consent. */
export function requirePlanDecision(request: InputRequest, values: Record<string, unknown>): void {
  if (request.metadata?.type !== 'agent-plan-approval' || !request.params.some(field => field.name === 'decision')) return;
  if (!Object.hasOwn(values, 'decision') || (values.decision !== 'approve' && values.decision !== 'decline')) {
    throw new Error(t('Choose whether to execute or revise the plan.'));
  }
}

export function resolvedProjectValues(fields: Field[], values: ParamValues): Record<string, unknown> {
  validateProjectValues(fields, values);
  return Object.fromEntries(fields.map((field) => {
    const value = projectParamValue(field, values[field.name]);
    if (field.type === 'boolean') { return [field.name, value === 'true']; }
    if (field.type === 'number' && value !== '') { return [field.name, Number(value)]; }
    if ((field.type === 'file' || field.control === 'audio' || field.format === 'json') && typeof value === 'string' && value !== '') { return [field.name, JSON.parse(value)]; }
    return [field.name, value];
  }));
}

export function redactProjectData(value: unknown, secrets: string[] = [], redactKeys = true): unknown {
  if (typeof value === 'string') { for (const secret of secrets.filter(Boolean)) { value = (value as string).replaceAll(secret, '[redacted]'); } return value; }
  if (Array.isArray(value)) { return value.map((entry) => redactProjectData(entry, secrets, redactKeys)); }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key,
      redactKeys && /password|secret|authorization|cookie|^(?:api[-_]?key|access[-_]?token|refresh[-_]?token)$/i.test(key) ? '[redacted]' : redactProjectData(entry, secrets, redactKeys)]));
  }
  return value;
}
