import type { NodeContext } from 'steamharness';
import { manifestText, pilotRequest, shipment } from './ports.js';

// Run in the actual caller's context. Both the planner and captain can dispatch
// the same three jobs without routing them back through the front-end.
export async function dispatch(context: NodeContext, target: string, port: string, tons: number, zh: boolean) {
  const route = shipment(port, tons);
  const args = { port, tons };
  if (target === 'atlas') {
    const atlas = context.entries.kanban('atlas');
    const result = await atlas.call('ports.lookup', args) as typeof route;
    await context.ui.present(atlas, { title: zh ? '星港图鉴' : 'Port atlas', params: args });
    return { text: manifestText(result, zh), link: { entryId: 'atlas' } };
  }
  if (target === 'navigation') {
    const run = await context.entries.workflow('navigation').start('estimate', args, { title: `${port} · ${tons} t` });
    try {
      await context.ui.present(run);
      const result = await run.wait();
      if (result.status !== 'success') throw new Error(result.error || result.status);
      const text = result.output!.items.map(item => item.content).join('\n');
      return { text, link: { entryId: 'navigation', runId: run.id } };
    } finally {
      run.dispose();
    }
  }
  if (target === 'pilot') {
    const turn = await context.entries.bot('pilot').ask(pilotRequest(route, zh));
    await context.ui.present(turn, { title: zh ? '领航员' : 'Pilot' });
    if (turn.status !== 'success') throw new Error(turn.error || turn.status);
    return { text: turn.text, link: { entryId: turn.entryId, conversationId: turn.conversationId } };
  }
  throw new Error('atlas / navigation / pilot');
}
