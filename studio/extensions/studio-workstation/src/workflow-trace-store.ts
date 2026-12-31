import { projectWindowKey, projectDisplayName, type Project } from './workflow-types';
import type { TraceModelRequestTarget, TracePanelState, TraceSnapshot, TraceSelection, TraceTarget, TraceRun } from './workflow-trace-types';
import type { TraceAgentAction } from './workflow-agent-types';

interface Source {
  project: Project; token: number; ready: boolean; send?: (message: unknown) => void;
  reveal?: () => void;
  opened?: TraceTarget;
  readModelRequest?: (target: TraceModelRequestTarget) => Promise<unknown>;
  snapshot?: TraceSnapshot; runs: Map<string, TraceRun>; requested: Set<string>; failed: Set<string>; status: string; error?: string;
  pending: Map<string, string>; actionErrors: Map<string, string>;
}

function embeddedTrace(host: Project, snapshot?: TraceSnapshot, target?: TraceTarget): { snapshot: TraceSnapshot; opened: TraceTarget } | undefined {
  if (!snapshot?.project || snapshot.project.id !== host.id || !target) return;
  const entry = host.entries?.find(item => item.entryId === snapshot.project.entryId && item.type === snapshot.project.projectType);
  if (!entry || entry.type === 'kanban') return;
  const project = { id: host.id, entryId: entry.entryId, name: entry.name, projectType: entry.type };
  const capturedAt = Date.now();
  if (entry.type === 'workflow') {
    if (typeof target.runId !== 'string' || !target.runId || target.runId !== snapshot.run?.id) return;
    return { snapshot: { project, capturedAt, run: snapshot.run, selectedId: target.runId }, opened: { runId: target.runId } };
  }
  const session = snapshot.sessions?.[0];
  if (!session || typeof session !== 'object' || snapshot.sessions?.length !== 1 || 'origin' in session && session.origin ||
    !target.sessionId || !target.messageId || snapshot.activeId !== target.sessionId || session.id !== target.sessionId ||
    !Array.isArray(session.messages) || !session.messages.some(item => item?.role === 'assistant' && item.id === target.messageId && item.runId === target.runId)) return;
  const { id, title, messages } = session;
  return { snapshot: { project, capturedAt, sessions: [{ id, title, messages }], activeId: id },
    opened: { sessionId: id, messageId: target.messageId, runId: target.runId } };
}

export class TraceStore {
  private projects: Project[] = [];
  private get sources(): Map<string, Source> { return this.shared.sources; }
  private get assistants(): Set<string> { return this.shared.assistants; }
  private preferred?: string;
  selection: TraceSelection = {};
  generation = 0;
  private reveal = 0;
  private followed?: TraceTarget;

  constructor(private readonly shared = { sources: new Map<string, Source>(), assistants: new Set<string>(), token: 0 },
    private readonly owner?: string) {}

  /** Share live connections and cached runs while keeping each view's selection independent. */
  fork(owner?: string): TraceStore {
    const store = new TraceStore(this.shared, owner);
    store.projects = this.projects;
    return store;
  }

  update(projects: Project[], preferred?: Project): void {
    this.projects = projects.filter(project => !project.assistant && ['workflow', 'bot'].includes(project.projectType));
    for (const [uri, source] of this.sources) {
      if (!source.project.assistant && !projects.some(project => projectWindowKey(project) === uri && project.id === source.project.id)) { this.sources.delete(uri); }
    }
    if (this.preferred !== (preferred && projectWindowKey(preferred))) {
      this.preferred = (preferred && projectWindowKey(preferred));
      if (this.projects.some(project => projectWindowKey(project) === (preferred && projectWindowKey(preferred)))) { this.select(projectWindowKey(preferred!)); }
    }
    if (!this.availableProjects().some(project => projectWindowKey(project) === this.selection.projectUri)
      && this.selection.projectUri !== (this.projects[0] && projectWindowKey(this.projects[0]))) { this.select((this.projects[0] && projectWindowKey(this.projects[0]))); }
  }
  availableProjects(): Project[] {
    const selected = this.sources.get(this.selection.projectUri ?? '');
    const embedded = selected?.project.projectType === 'kanban' && selected.snapshot ? [selected.project] : [];
    return [...this.projects, ...[...this.assistants].flatMap(uri => this.sources.get(uri)?.project ?? []), ...embedded];
  }
  select(uri?: string, target: TraceTarget = {}): void {
    this.selection = { projectUri: uri, ...target }; ++this.generation;
    const source = this.sources.get(uri ?? ''); if (source) { source.error = undefined; }
  }
  bind(project: Project, version: number | undefined, send: (message: unknown) => void, readModelRequest?: Source['readModelRequest'], reveal?: Source['reveal']) {
    const token = ++this.shared.token;
    const key = projectWindowKey(project);
    const previous = this.sources.get(key);
    const sameProject = previous?.project.id === project.id && previous.project.projectType === project.projectType;
    if (!project.assistant) this.assistants.delete(key);
    if (project.projectType === 'kanban') {
      // Reserve the dock before the first click so replacement or removal
      // invalidates late replies, without giving the board a command channel.
      const board: Source = { project, token, ready: false, status: 'idle',
        runs: new Map(), requested: new Set(), failed: new Set(), pending: new Map(), actionErrors: new Map() };
      this.sources.set(key, board);
      return {
        receive: (message: Record<string, any>): boolean => {
          if (this.sources.get(key) !== board || version !== 1 || message.type !== 'workflow-trace' || message.version !== 1 || message.kind !== 'entry') return false;
          const trace = embeddedTrace(project, message.snapshot, message.target);
          if (!trace) return false;
          Object.assign(board, trace, { ready: true, status: 'snapshot' });
          ++this.reveal; this.select(key, trace.opened);
          return true;
        },
        dispose: () => {
          if (this.sources.get(key) === board) this.sources.delete(key);
        },
      };
    }
    const source: Source = { project, token, ready: false, send, readModelRequest, reveal,
      snapshot: sameProject ? previous.snapshot : undefined, runs: sameProject ? previous.runs : new Map(), pending: new Map(), actionErrors: new Map(),
      requested: new Set(), failed: new Set(), status: version === 1 ? 'connecting' : 'unsupported' };
    this.sources.set(projectWindowKey(project), source);
    ++this.generation;
    return {
      receive: (message: Record<string, any>): boolean => {
        if (this.sources.get(projectWindowKey(project))?.token !== token || message.type !== 'workflow-trace' || message.version !== 1) { return false; }
        if (message.kind === 'state') {
          const snapshot = message.snapshot as TraceSnapshot;
          if (snapshot?.project?.id !== project.id || snapshot.project.entryId !== project.entryId || snapshot.project.projectType !== project.projectType) { return false; }
          source.snapshot = snapshot;
          source.snapshot.capturedAt = Date.now();
          source.ready = true;
          if (project.assistant && snapshot.durable) {
            this.assistants.add(projectWindowKey(project));
            if (!this.selection.projectUri) { this.select(projectWindowKey(project)); }
          }
          const activeRuns = [snapshot.run, snapshot.occupiedRun, ...(snapshot.occupiedRuns ?? [])].filter((run): run is TraceRun => !!run);
          for (const run of activeRuns) { source.runs.set(run.id, run); }
          const activeIds = new Set(activeRuns.map(run => run.id));
          const ids = new Set((snapshot.runs ?? []).map(run => run.id));
          if (snapshot.history && !snapshot.history.query && !snapshot.history.hasMore) {
            for (const id of source.runs.keys()) { if (!ids.has(id) && !activeIds.has(id)) { source.runs.delete(id); } }
          }
          const selectedId = this.selection.projectUri === projectWindowKey(project) ? this.selection.runId : undefined;
          if (selectedId && !source.runs.has(selectedId) && !source.requested.has(selectedId) && !source.failed.has(selectedId)) { this.request('run', selectedId); }
        } else if (message.kind === 'run') {
          source.requested.delete(String(message.runId));
          if (message.error) { source.failed.add(String(message.runId)); }
          if (message.run?.id && message.run.id === message.runId) { source.runs.set(message.run.id, message.run); }
          if (message.runId === this.selection.runId) { source.error = typeof message.error === 'string' ? message.error : undefined; }
        } else if (message.kind === 'command') {
          const sessionId = source.pending.get(message.requestId);
          if (!sessionId) { return false; }
          source.pending.delete(message.requestId);
          if (typeof message.error === 'string') source.actionErrors.set(sessionId, message.error);
          else source.actionErrors.delete(sessionId);
        } else if (message.kind === 'status') {
          source.status = String(message.status);
          if (source.status !== 'connected') { source.pending.clear(); }
        }
        else if (message.kind === 'open') {
          if (project.assistant) { this.assistants.add(projectWindowKey(project)); }
          source.opened = { sessionId: message.target?.sessionId, messageId: message.target?.messageId, runId: message.target?.runId };
          ++this.reveal; this.select(key, source.opened); return true;
        }
        return false;
      },
      dispose: () => {
        if (this.sources.get(projectWindowKey(project))?.token !== token) { return; }
        source.opened = undefined; source.send = undefined; source.readModelRequest = undefined; source.reveal = undefined; source.status = 'closed';
        source.pending.clear();
        source.requested.clear();
        if (source.snapshot) {
          source.snapshot.running = false;
          const interrupt = (run: { status?: string; createdAt?: number; durationMs?: number }): void => {
            if (run.status !== 'running') return;
            run.status = 'interrupted';
            if (run.durationMs === undefined && run.createdAt !== undefined && source.snapshot?.capturedAt !== undefined) {
              run.durationMs = Math.max(0, source.snapshot.capturedAt - run.createdAt);
            }
          };
          for (const session of source.snapshot.sessions ?? []) { for (const message of session.messages) interrupt(message); }
          for (const run of source.runs.values()) interrupt(run);
        }
        if (project.assistant) { this.assistants.delete(projectWindowKey(project)); this.sources.delete(projectWindowKey(project)); }
      },
    };
  }
  async readModelRequest(target: TraceModelRequestTarget): Promise<unknown> {
    const { projectUri, sessionId, messageId, runId } = this.selection;
    const source = this.sources.get(projectUri ?? ''), generation = this.generation;
    const allowed = () => source?.ready && source.status === 'connected' && source.readModelRequest && source.snapshot?.project.projectType === 'bot'
      && target.sessionId === (sessionId ?? source.snapshot.activeId) && (!messageId || target.messageId === messageId)
      && source.snapshot.sessions?.find(session => session.id === target.sessionId)?.messages
        .some(message => message.id === target.messageId && message.role === 'assistant' && message.modelRequestExecutionId === target.executionId && (!runId || message.runId === runId));
    if (!allowed()) return;
    const request = await source!.readModelRequest!(target);
    if (generation === this.generation && this.sources.get(projectUri ?? '') === source && allowed()) return request;
  }
  request(type: 'run' | 'more', runId?: string): void {
    const source = this.sources.get(this.selection.projectUri ?? '');
    if (source?.project.projectType !== 'workflow' || !source.send || type === 'run' && runId && source.requested.has(runId)) { return; }
    if (type === 'run' && runId) { source.requested.add(runId); source.failed.delete(runId); }
    source.send({ type: 'workflow-host', traceCommand: { type, runId } });
  }
  action(action: TraceAgentAction): boolean {
    const source = this.sources.get(this.selection.projectUri ?? ''), snapshot = source?.snapshot;
    const session = snapshot?.sessions?.find(session => session.id === (this.selection.sessionId ?? snapshot.activeId));
    const agent = session && snapshot?.agents?.[session.agentOwnerId ?? session.id];
    if (!source?.send || source.status !== 'connected' || !agent || session?.id !== action.sessionId
      || agent.ownerId !== action.ownerId || (session.agentConversationId ?? agent.conversationId) !== action.conversationId
      || [...source.pending.values()].includes(action.sessionId)) { return false; }
    const requestId = globalThis.crypto.randomUUID();
    source.actionErrors.delete(action.sessionId); source.pending.set(requestId, action.sessionId);
    source.send({ type: 'workflow-host', traceCommand: { ...action, requestId } });
    return true;
  }
  hasConnection(uri: string): boolean {
    const source = this.sources.get(uri);
    return !!source?.send || source?.status === 'snapshot';
  }
  revealSource(uri: string): boolean {
    const reveal = this.sources.get(uri)?.reveal;
    if (!reveal) return false;
    reveal();
    return true;
  }
  state(): TracePanelState {
    // A workbench tool may be created after the request, or reused on the next
    // click. Follow explicit reveals only, never background state changes.
    const opened = this.owner && this.sources.get(this.owner)?.opened;
    if (opened && opened !== this.followed) {
      this.followed = opened;
      ++this.reveal; this.select(this.owner, opened);
    }
    const source = this.sources.get(this.selection.projectUri ?? '');
    const runId = this.selection.runId;
    // Each view owns its selection. A replacement source must also reload a
    // detached view's history, after its fresh snapshot completes the handshake.
    if (source?.send && source.ready && runId && !source.runs.has(runId) && !source.requested.has(runId) && !source.failed.has(runId)) {
      this.request('run', runId);
    }
    const sessionId = this.selection.sessionId ?? source?.snapshot?.activeId;
    return { type: 'trace-state', generation: this.generation, reveal: this.reveal,
      projects: this.availableProjects().map(project => {
        const entry = project.projectType === 'kanban' ? source?.snapshot?.project : undefined;
        return { uri: projectWindowKey(project), name: projectDisplayName(entry ? { ...project, name: entry.name } : project), projectType: entry?.projectType ?? project.projectType };
      }),
      selection: this.selection, snapshot: source?.snapshot, run: source?.runs.get(this.selection.runId ?? ''),
      status: source?.status ?? 'idle', loading: !!source?.requested.has(this.selection.runId ?? ''),
      modelRequests: source?.ready && source.status === 'connected' && Boolean(source.readModelRequest),
      pending: [...source?.pending.values() ?? []].includes(sessionId ?? ''),
      error: source?.actionErrors.get(sessionId ?? '') ?? source?.error };
  }
}
