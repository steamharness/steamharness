import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { i18n } from '@steamharness/i18n';
import { compareProjectCapabilities, projectError, scopedProjectGrant } from '@steamharness/project-manifest';
import { nativeBotId } from '@steamharness/project-manifest/node';
import { effectiveGrant, HostStore, projectCopy, requiredBy } from './store';
import { hostRequest } from './transport';

export function hostHelp() {
  return `${i18n.language.startsWith('zh') ? '本机项目依赖和后台任务（输出 JSON，不使用 Studio 的授权）' : 'Local bindings and background tasks (JSON, separate from Studio grants)'}
  steamharness deps list [caller]
  steamharness deps bind <alias> <target> [caller] [--yes]
  steamharness deps history <alias> <entry> on|off [caller] [--yes]
  steamharness deps unbind <alias> [caller]
  steamharness task start [directory] [--project alias] --entry id --entrypoint name [--params JSON] [--request-id id]
  steamharness task send [directory] [--project alias] --entry id --text message [--conversation-id id] [--params JSON] [--request-id id]
  steamharness task list [directory]
  steamharness task snapshot|stop <receipt>
  steamharness task wait <receipt> [--timeout ms]
  steamharness task result <receipt> [--page number]
  steamharness host status|shutdown`;
}

const account = 'local';
function usage(): never {
  throw new Error(hostHelp());
}
function positive(value: string) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) usage();
  return Number(value);
}

async function dependencies(action: string, args: string[]) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: { yes: { type: 'boolean' } } });
  const count = action === 'list' ? 0 : action === 'unbind' ? 1 : action === 'bind' ? 2 : action === 'history' ? 3 : usage();
  if (positionals.length < count || positionals.length > count + 1 || (values.yes && count < 2)) usage();
  const source = await projectCopy(positionals[count] ?? '.', account);
  const store = new HostStore(account);
  try {
    const alias = positionals[0]!;
    if (action === 'list') {
      const saved = store.bindings(source);
      const aliases = new Set([...Object.keys(source.manifest.imports ?? {}), ...saved.map((row) => row.alias)]);
      return Promise.all(
        [...aliases].map(async (alias) => {
          const binding = saved.find((row) => row.alias === alias);
          if (!binding) return { alias, status: 'unbound', requested: requiredBy(source, alias) };
          const target = binding.target;
          try {
            return { alias, target, status: 'bound', grant: effectiveGrant(source, await projectCopy(target, account), binding) };
          } catch {
            return { alias, target, status: 'unavailable' };
          }
        }),
      );
    }
    if (action === 'unbind') return { alias, removed: store.unbind(source, alias) };
    if (action === 'bind') {
      const target = await projectCopy(positionals[1]!, account);
      const requested = requiredBy(source, alias);
      if (target.key === source.key || compareProjectCapabilities(requested, target.manifest.exports).length)
        throw projectError('PROJECT_CAPABILITY_DENIED');
      const grant = values.yes ? store.bind(source, alias, target).grant : scopedProjectGrant(requested);
      return { alias, source: source.directory, target: target.directory, grant, applied: !!values.yes };
    }
    const entryId = positionals[1]!,
      enabled = positionals[2] === 'on';
    if ((!enabled && positionals[2] !== 'off') || (enabled && !values.yes)) usage();
    await store.history(source, alias, entryId, enabled);
    return { alias, entryId, readAllHistory: enabled };
  } finally {
    store.close();
  }
}

async function tasks(action: string, args: string[]) {
  if (action === 'list') {
    if (args.length > 1 || args[0]?.startsWith('-')) usage();
    const copy = await projectCopy(args[0] ?? '.', account);
    const store = new HostStore(account);
    try {
      return store.list(copy);
    } finally {
      store.close();
    }
  }
  if (action === 'send' || action === 'start') {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        project: { type: 'string' },
        entry: { type: 'string' },
        entrypoint: { type: 'string' },
        params: { type: 'string' },
        'request-id': { type: 'string' },
        text: { type: 'string' },
        'conversation-id': { type: 'string' },
      },
    });
    const { entry: entryId, project: alias, entrypoint: entrypointId, text } = values;
    if (
      positionals.length > 1 ||
      !entryId ||
      alias === '' ||
      (action === 'start'
        ? !entrypointId || text !== undefined || values['conversation-id'] !== undefined
        : !text || entrypointId !== undefined)
    )
      usage();
    const source = await projectCopy(positionals[0] ?? '.', account);
    const params = JSON.parse(values.params ?? '{}');
    const requestId = values['request-id'] ?? randomUUID();
    const submit = { action: 'submit' as const, directory: source.directory, sourceKey: source.key, alias };
    if (action === 'start')
      return hostRequest(account, {
        ...submit,
        request: { kind: 'workflow', entryId, input: { action, entryId, entrypointId, params, requestId } },
      });
    const sessionId = nativeBotId(values['conversation-id'] ?? `task-${requestId}`, `${source.key}:${alias ?? ''}:${entryId}`);
    return hostRequest(account, {
      ...submit,
      request: {
        kind: 'bot',
        entryId,
        input: { type: 'send', sessionId, requestId: nativeBotId(requestId, sessionId), params, text, mode: 'followUp' },
      },
    });
  }
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { timeout: { type: 'string' }, page: { type: 'string' } },
  });
  if (positionals.length !== 1 || (values.page !== undefined && action !== 'result') || (values.timeout !== undefined && action !== 'wait'))
    usage();
  const receipt = positionals[0]!;
  if (action === 'snapshot' || action === 'stop' || action === 'result')
    return hostRequest(account, { action, receipt, page: values.page === undefined ? undefined : positive(values.page) });
  if (action !== 'wait') usage();
  const timeout = values.timeout === undefined ? undefined : AbortSignal.timeout(positive(values.timeout));
  try {
    for (;;) {
      const state = (await hostRequest(account, { action: 'snapshot', receipt }, timeout)) as { status: string };
      if (!['running', 'queued'].includes(state.status))
        return state.status === 'waiting_for_input' ? state : await hostRequest(account, { action: 'result', receipt }, timeout);
      await delay(350, undefined, { signal: timeout });
    }
  } catch (error) {
    if (timeout?.aborted) throw projectError('ENTRY_RUNTIME_TIMEOUT');
    throw error;
  }
}

export async function hostCommand([group, action, ...args]: string[]) {
  if (!action || ['--help', '-h', 'help'].includes(action)) {
    console.log(hostHelp());
    return 0;
  }
  const result =
    group === 'deps'
      ? await dependencies(action, args)
      : group === 'task'
        ? await tasks(action, args)
        : !args.length && (action === 'status' || action === 'shutdown')
          ? await hostRequest(account, { action })
          : usage();
  console.log(JSON.stringify(result));
  return 0;
}
