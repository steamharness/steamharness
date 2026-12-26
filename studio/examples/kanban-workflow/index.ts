import type { RuntimeApi } from 'steamharness/runtime-api';
import type { RunOutputPayload } from 'steamharness';
declare const steamharness: RuntimeApi;

interface Input { errCode: number; errMessage: string; topic: string; steps: number; review: boolean }
const review = steamharness.createUserInputNode<Input>({
  name: 'reviewReport', title: 'Review report', params: [{ name: 'note', label: 'Note', type: 'string', required: true }],
});
const stream = steamharness.createOutputNode<Input, RunOutputPayload>({
  name: 'generateParts',
  async *stream(input, context) {
    for (let i = 1; i <= input.steps; i++) {
      context.abortSignal?.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 550));
      const id = `part-${i}`;
      yield steamharness.createOutputItemChunk({ type: 'output_item_start', item: { id, title: `Part ${i}`, contentType: 'text', content: `${input.topic} · ${i}/${input.steps}` } });
      yield steamharness.createOutputItemChunk({ type: 'output_item_end', itemId: id });
    }
  },
  format: output => steamharness.createOutputPayload({ items: output.items }),
});
const generate = steamharness.defineProject<Input, RunOutputPayload>({
  name: 'report', async run(input, context) {
    if (input.review) await steamharness.runNode(review, input, context);
    return (await steamharness.runStreamNode(stream, input, context)).output!;
  },
});
const preview = steamharness.defineProject<Input, RunOutputPayload>({
  name: 'preview', async run(input) {
    return steamharness.createOutputPayload({ items: [{ id: 'estimate', title: 'Estimate', contentType: 'text', content: `${input.topic} · ${input.steps} × 550 ms` }] });
  },
});
export const executor = steamharness.defineExecutor({
  projectType: 'workflow', defaultEntrypoint: 'generate',
  entrypoints: [
    steamharness.defineEntrypoint({
      id: 'generate', title: 'Generate report', workflow: generate,
      params: [
        { name: 'topic', flag: '--topic', type: 'string', required: true, defaultValue: 'Local report' },
        { name: 'steps', flag: '--steps', type: 'number', defaultValue: '4', control: 'range', range: { min: 1, max: 10, step: 1 } },
        { name: 'review', flag: '--review', type: 'boolean', defaultValue: 'false' },
      ],
      createInput: ({ paramValues }) => ({ errCode: 0, errMessage: '', topic: String(paramValues.topic), steps: Number(paramValues.steps), review: String(paramValues.review) === 'true' }),
    }),
    steamharness.defineEntrypoint({
      id: 'preview', title: 'Estimate', readOnly: true, workflow: preview,
      params: [{ name: 'topic', flag: '--topic', type: 'string', required: true }, { name: 'steps', flag: '--steps', type: 'number', defaultValue: '4' }],
      createInput: ({ paramValues }) => ({ errCode: 0, errMessage: '', topic: String(paramValues.topic), steps: Number(paramValues.steps), review: false }),
    }),
  ],
});
