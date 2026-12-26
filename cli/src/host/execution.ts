import { botTurn, type BotState } from '@steamharness/kanban-project';
import {
  authorizeProjectOperation,
  isProjectEntryId,
  projectError,
  selectProjectEntry,
  type ProjectInvocation,
  type ProjectResult,
} from '@steamharness/project-manifest';
import { startWebServer } from '../web/server';
import { digest, effectiveGrant, HostStore, projectCopy, publicFailure, verifyCopy, type Copy, type Ticket } from './store';

type App = Awaited<ReturnType<typeof startWebServer>>;
type Slot = { revision: string; ready: Promise<App>; app?: App };
type Source = Pick<ProjectInvocation, 'sourceConversationId' | 'sourceEntryId' | 'sourceRunId'>;
type Operation = Pick<ProjectInvocation, 'entryId' | 'kind' | 'input'>;
type Origin = { directory: string; sourceKey: string };
export type BackgroundRequest =
  | { action: 'status' | 'shutdown' }
  | (Origin & { action: 'invoke'; request: ProjectInvocation })
  | (Origin & { action: 'local'; request: Operation & Source })
  | (Origin & { action: 'submit'; request: Operation; alias?: string })
  | { action: 'snapshot' | 'result' | 'stop'; receipt: string; page?: number };

function chainFor(source: Copy, target: Copy, request: ProjectInvocation) {
  if (!Array.isArray(request.entryChain) || request.entryChain.length >= 16) throw projectError('ENTRY_CALL_CYCLE');
  const chain = request.entryChain.map((id) => {
    if (isProjectEntryId(id)) return `${source.key}:${id}`;
    if (typeof id !== 'string' || !/^[a-f0-9]{64}:[a-z][a-z0-9_-]{0,63}$/.test(id)) throw projectError('PROJECT_CAPABILITY_DENIED');
    return id;
  });
  chain.push(`${source.key}:${request.sourceEntryId}`);
  if (chain.includes(`${target.key}:${request.entryId}`) || new Set(chain).size !== chain.length) throw projectError('ENTRY_CALL_CYCLE');
  return chain;
}

/** All execution, including nested calls, goes through the target's native controllers. */
export class ExecutionHost {
  private readonly store: HostStore;
  private readonly slots = new Map<string, Slot>();
  constructor(account: string) {
    this.store = new HostStore(account);
  }
  get busy() {
    return [...this.slots.values()].some((slot) => !slot.app || slot.app.backgroundBusy);
  }

  private async source(directory: string, key: string) {
    const copy = await projectCopy(directory, this.store.account);
    if (copy.key !== key) throw projectError('PROJECT_BINDING_CHANGED');
    return copy;
  }

  private async runtime(copy: Copy): Promise<App> {
    const current = this.slots.get(copy.key);
    if (current?.revision === copy.revision) return current.ready;
    if (current && (!current.app || current.app.backgroundBusy)) throw projectError('PROJECT_BINDING_CHANGED');
    if (!current && this.slots.size >= 64) throw projectError('PROJECT_HOST_UNAVAILABLE');
    const launch = async () => {
      await current?.app?.close();
      return startWebServer({
        projectDir: copy.directory,
        accountKey: this.store.account,
        cliBackground: true,
        projectRoute: (request, signal) =>
          this.cross(copy, request, signal).catch((error) => {
            signal.throwIfAborted();
            throw publicFailure(error);
          }),
      });
    };
    const slot: Slot = { revision: copy.revision, ready: launch() };
    this.slots.set(copy.key, slot);
    try {
      return (slot.app = await slot.ready);
    } catch (error) {
      this.slots.delete(copy.key);
      throw error;
    }
  }

  private record(source: Copy, request: Operation & Source, value: unknown, alias?: string, bindingId?: string) {
    const { kind, entryId, input, sourceEntryId, sourceRunId, sourceConversationId } = request;
    const base = {
      source: source.key,
      directory: source.directory,
      entryId,
      alias,
      bindingId,
      sourceEntryId,
      sourceRunId,
      sourceConversationId,
    };
    if (kind === 'workflow' && input.action === 'start') {
      return this.store.remember({ ...base, kind, runId: (value as { id: string }).id });
    }
    if (kind === 'bot' && input.type === 'send') {
      return this.store.remember({
        ...base,
        kind,
        conversationId: (value as { state: BotState }).state.conversationId,
        requestId: String(input.requestId),
      });
    }
  }

  private async cross(origin: Copy, request: ProjectInvocation, signal: AbortSignal, terminal = false): Promise<ProjectResult> {
    const { sourceEntryId, sourceRunId, sourceConversationId, alias, entryId, kind, input } = request;
    const revoked = new AbortController(),
      active = AbortSignal.any([signal, revoked.signal]);
    const resolve = async () => {
      active.throwIfAborted();
      const source = await this.source(origin.directory, origin.key);
      if (source.revision !== origin.revision) throw projectError('PROJECT_BINDING_CHANGED');
      if (!terminal && !source.manifest.entries.some((entry) => entry.entryId === sourceEntryId && !entry.webApp))
        throw projectError('PROJECT_CAPABILITY_DENIED');
      const binding = this.store.binding(source, alias);
      if (request.bindingId !== undefined && request.bindingId !== binding.id) throw projectError('PROJECT_BINDING_CHANGED');
      const target = await projectCopy(binding.target, this.store.account).catch(() => {
        throw projectError('PROJECT_DEPENDENCY_UNBOUND');
      });
      const grant = effectiveGrant(source, target, binding);
      const access = authorizeProjectOperation(request, grant, target.manifest.exports);
      return { target, access, bindingId: binding.id, revision: digest([binding, target.revision]) };
    };
    const { target, access, bindingId, revision } = await resolve();
    const entryChain = chainFor(origin, target, request);
    verifyCopy(origin);
    verifyCopy(target);
    const check = async () => {
      if ((await resolve()).revision !== revision) throw projectError('PROJECT_BINDING_CHANGED');
      active.throwIfAborted();
    };
    const app = await this.runtime(target);
    await check();
    let checking = false;
    const watch = setInterval(() => {
      if (!checking) {
        checking = true;
        void check()
          .catch((error) => revoked.abort(error))
          .finally(() => {
            checking = false;
          });
      }
    }, 300);
    try {
      const value = await app.dispatchProject(
        {
          alias,
          entryId,
          kind,
          input,
          sourceEntryId,
          sourceConversationId,
          sourceRunId,
          entryChain,
          sourceProjectId: origin.manifest.projectId,
          projectId: target.manifest.projectId,
          targetCopy: target.historyCopy,
          bindingId,
          grant: { entries: { [entryId]: access } },
        },
        active,
      );
      await check();
      if (!terminal) this.record(origin, request, value, alias, bindingId);
      return { bindingId, value };
    } finally {
      clearInterval(watch);
    }
  }

  private async perform(source: Copy, request: Operation & Source, signal: AbortSignal, alias?: string, bindingId?: string) {
    if (alias) {
      const result = await this.cross(source, { ...request, alias, bindingId, entryChain: [] }, signal, true);
      return { value: result.value, bindingId: result.bindingId };
    }
    verifyCopy(source);
    const { entryId, kind, input } = request;
    if (kind !== 'workflow' && kind !== 'bot') throw projectError('PROJECT_CAPABILITY_DENIED');
    const app = await this.runtime(source);
    return { value: await app.terminalTask(kind, entryId, input, source.key, signal), bindingId: undefined };
  }

  private async read(ticket: Ticket, action: 'snapshot' | 'stop' | 'result', signal: AbortSignal, page?: number) {
    const { directory, source: scope, alias, bindingId, entryId, kind, sourceEntryId, sourceConversationId, sourceRunId } = ticket;
    const source = await this.source(directory, scope);
    const invoke = async (input: Record<string, unknown>) =>
      (await this.perform(source, { entryId, kind, input, sourceEntryId, sourceConversationId, sourceRunId }, signal, alias, bindingId))
        .value;
    const operation = action === 'stop' ? 'stop' : 'snapshot';
    if (ticket.kind === 'bot') {
      const result = (await invoke({ type: operation, sessionId: ticket.conversationId, requestId: ticket.requestId })) as {
        state: BotState;
      };
      return botTurn(result.state, ticket.requestId);
    }
    const runId = ticket.runId;
    const run = (await invoke({ entryId, action: operation, runId })) as { status: string };
    return action === 'result' && run.status !== 'running'
      ? { ...run, output: await invoke({ entryId, action: 'page', runId, page }) }
      : run;
  }

  async execute(command: BackgroundRequest, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    if ('receipt' in command) return this.read(this.store.ticket(command.receipt), command.action, signal, command.page);
    if (!('directory' in command)) throw projectError('PROJECT_CAPABILITY_DENIED');
    const source = await this.source(command.directory, command.sourceKey);
    if (command.action === 'invoke') return this.cross(source, command.request, signal);
    const { kind, entryId, input } = command.request;
    if (command.action === 'local') {
      const { sourceEntryId, sourceRunId, sourceConversationId } = command.request;
      if (selectProjectEntry(source.manifest, sourceEntryId).webApp || !['bot', 'workflow', 'kanban'].includes(kind))
        throw projectError('PROJECT_CAPABILITY_DENIED');
      verifyCopy(source);
      const app = await this.runtime(source);
      const value = await app.invokeEntry({
        entryId,
        input,
        action: kind === 'workflow' ? 'runs' : kind,
        sourceEntryId,
        sourceRunId,
        sourceConversationId,
        projectId: source.manifest.projectId,
        actor: { isSystemAdmin: false },
        abortSignal: signal,
      });
      this.record(source, command.request, value);
      return value;
    }
    if (command.action !== 'submit' || !((kind === 'workflow' && input.action === 'start') || (kind === 'bot' && input.type === 'send')))
      throw projectError('PROJECT_CAPABILITY_DENIED');
    const request = {
      entryId,
      kind,
      input,
      sourceEntryId: 'terminal',
      sourceConversationId: source.key,
      sourceRunId: String(input.requestId),
    };
    const { value, bindingId } = await this.perform(source, request, signal, command.alias);
    const receipt = this.record(source, request, value, command.alias, bindingId);
    const state =
      kind === 'workflow'
        ? (value as { id: string; status: string })
        : botTurn((value as { state: BotState }).state, String(input.requestId));
    return { receipt, kind, entryId, requestId: input.requestId, ...state };
  }

  async close() {
    await Promise.allSettled([...this.slots.values()].map(async (slot) => (await slot.ready).close()));
    this.slots.clear();
    this.store.close();
  }
}
