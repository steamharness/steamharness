import type { ProjectResult, ProjectRoute } from '@steamharness/project-manifest';
import type { runLocalProjectWithReport } from 'steamharness';
import { projectCopy, publicFailure } from './store';
import { hostRequest } from './transport';

type Hosts = Pick<
  NonNullable<Parameters<typeof runLocalProjectWithReport>[0]>,
  'entryProjectHost' | 'entryBotHost' | 'entryRunHost' | 'entryKanbanHost'
>;

/** Capture the caller before executing project code. No user arguments select the transport or actor. */
export async function terminalClients(directory: string) {
  const source = await projectCopy(directory, 'local');
  const origin = { directory: source.directory, sourceKey: source.key };
  const route: ProjectRoute = async (request, signal) => {
    try {
      return (await hostRequest('local', { action: 'invoke', ...origin, request }, signal)) as ProjectResult;
    } catch (error) {
      signal.throwIfAborted();
      throw publicFailure(error);
    }
  };
  function local(kind: 'bot' | 'workflow' | 'kanban'): Pick<NonNullable<Hosts['entryRunHost']>, 'invoke' | 'observe'> {
    return {
      invoke(entryId, input, { sourceEntryId, sourceConversationId, sourceRunId, abortSignal }) {
        return hostRequest(
          'local',
          { action: 'local', ...origin, request: { kind, entryId, input, sourceEntryId, sourceConversationId, sourceRunId } },
          abortSignal,
        );
      },
      observe(_entryId, refresh) {
        const timer = setInterval(refresh, 350);
        timer.unref();
        return () => clearInterval(timer);
      },
    };
  }
  const hosts: Hosts = {
    entryRunHost: local('workflow'),
    entryBotHost: local('bot'),
    entryKanbanHost: local('kanban'),
    entryProjectHost: {
      request(operation, { sourceEntryId, sourceConversationId, sourceRunId, abortSignal }) {
        return route(
          { ...operation, sourceEntryId, sourceConversationId, sourceRunId, entryChain: [] },
          abortSignal ?? new AbortController().signal,
        );
      },
    },
  };
  return { hosts, route };
}
