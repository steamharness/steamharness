import { manifestText, shipment, pilotRequest } from './ports.js';

export const types = { kanban: 'Kanban', workflow: 'Workflow', bot: 'Bot' };
const callers = { kanban: 'main', workflow: 'planner', bot: 'captain' };
const targets = { kanban: 'atlas', workflow: 'navigation', bot: 'pilot' };
export const routes = Object.keys(types).flatMap(from => Object.keys(types).map(to => ({
  id: `${from}-${to}`, from, to, caller: callers[from], target: targets[to],
  model: from === 'bot' || to === 'bot',
  method: { kanban: 'call', workflow: 'start', bot: 'ask' }[to],
})));

export function describe(route, { port, tons }, zh) {
  const prefix = route.from === 'kanban' ? 'window.steamHarnessKanban' : 'context';
  const target = `const target = ${prefix}.entries\n  .${route.to}("${route.target}");\n`;
  const args = `{ port: "${port}", tons: ${tons} }`;
  if (route.to === 'kanban') return target + `await target.call("ports.lookup",\n  ${args}\n);`;
  if (route.to === 'workflow') {
    return target + `const run = await target.start("estimate",\n  ${args}\n);\ntry { await run.wait(); }\nfinally { run.dispose(); }`;
  }
  const prompt = pilotRequest(shipment(port, tons), zh);
  return target + `await target.ask(\n  ${JSON.stringify(prompt)}\n);`;
}

function completed(result) {
  if (result.status !== 'success') {
    throw Object.assign(new Error(result.error || result.pendingInput?.title || result.status), { status: result.status });
  }
}

// Only the first row calls its target from the board. The other two start the
// caller, whose own context performs the second hop and presents the resource.
export async function execute(entries, route, args, zh, signal, onReference) {
  const { port, tons } = args;
  if (route.id === 'kanban-kanban') {
    const data = await entries.kanban('atlas').call('ports.lookup', args);
    onReference({ kind: 'kanban', entry: 'atlas' });
    return { text: manifestText(data, zh), data };
  }
  const direct = route.from === 'kanban';
  const entry = direct ? route.target : route.caller;
  if (route.from === 'workflow' || route.id === 'kanban-workflow') {
    const run = await entries.workflow(entry).start(direct ? 'estimate' : 'plan',
      direct ? args : { ...args, target: route.target }, { title: `${port} · ${tons} t · ${route.caller} → ${route.target}` });
    onReference({ kind: 'workflow', entry, runId: run.id });
    try {
      const result = await run.wait({ signal });
      completed(result);
      const data = result.output.items.map(({ id, content }) => ({ id, content }));
      const link = result.output.items.find(item => item.id === 'plan')?.metadata?.link;
      return { text: data.map(item => item.content).join('\n'), data, related: targetRef(route, link) };
    } catch (error) {
      if (signal.aborted) await run.stop();
      throw error;
    } finally {
      run.dispose();
    }
  }
  const prompt = direct ? pilotRequest(shipment(port, tons), zh) : `@${route.target} ${port} ${tons}t`;
  const turn = await entries.bot(entry).ask(prompt, { signal });
  onReference({ kind: 'bot', entry, conversationId: turn.conversationId, requestId: turn.requestId });
  completed(turn);
  return { text: turn.text, data: { prompt, status: turn.status, messageId: turn.messageId } };
}

// A child link comes from this run's metadata or this specific Bot reply's
// saved resource card. Never match by title, model text or most recent history.
function targetRef(route, link) {
  if (link?.entryId !== route.target) return;
  const ref = { kind: route.to, entry: route.target };
  if (route.to === 'kanban') return ref;
  if (route.to === 'workflow' && link.runId) return { ...ref, runId: link.runId };
  if (route.to === 'bot' && link.conversationId) return { ...ref, conversationId: link.conversationId };
}

export function chatTarget(chat, route, requestId) {
  const reply = chat.snapshot().messages.find(m => m.role === 'assistant' && m.requestId === requestId);
  const card = reply?.items?.find(item => item.metadata?.kind === 'entry-card' && item.content?.entryId === route.target);
  return targetRef(route, card?.content);
}

// Each mount owns a different element so a late response cannot replace a
// newer view. Reopening a receipt never starts another run or sends a message.
export async function mountReference(entries, ref, args, element, signal) {
  if (ref.kind === 'kanban') {
    const view = await entries.kanban(ref.entry).mount(element, { signal });
    try {
      await view.invoke('focusPort', args);
      return view;
    } catch (error) {
      await view.dispose();
      throw error;
    }
  }
  if (ref.kind === 'workflow') {
    return entries.workflow(ref.entry).mount(element, { mode: 'run', runId: ref.runId });
  }
  const chat = await entries.bot(ref.entry).open({ conversationId: ref.conversationId, signal });
  try {
    await chat.mount(element, { mode: 'conversation' });
    return chat;
  } catch (error) {
    chat.dispose();
    throw error;
  }
}
