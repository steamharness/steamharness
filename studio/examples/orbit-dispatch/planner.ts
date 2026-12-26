import type { RuntimeApi } from 'steamharness/runtime-api';
import { dispatch } from './dispatch.ts';
declare const steamharness: RuntimeApi;

interface Input { errCode: number; errMessage: string; target: string; port: string; tons: number }
const plan = steamharness.defineProject({
  name: 'planFlight',
  async run(input: Input, context) {
    const { text, link } = await dispatch(context, input.target, input.port, input.tons, steamharness.getRuntimeLocale() === 'zh-CN');
    return steamharness.createOutputPayload({ items: [
      { id: 'plan', title: `planner → ${input.target}`, contentType: 'text', content: text, metadata: { link } },
    ] });
  },
});

export const executor = steamharness.defineExecutor({
  projectType: 'workflow', defaultEntrypoint: 'plan',
  entrypoints: [steamharness.defineEntrypoint({
    id: 'plan', title: 'Flight plan', workflow: plan,
    params: [
      { name: 'target', flag: '--target', type: 'string', required: true, defaultValue: 'atlas',
        options: [{ value: 'atlas', label: 'Kanban · atlas' }, { value: 'navigation', label: 'Workflow · navigation' }, { value: 'pilot', label: 'Bot · pilot' }] },
      { name: 'port', flag: '--port', type: 'string', required: true, defaultValue: 'AZR',
        options: [{ value: 'AZR', label: 'AZR' }, { value: 'EMB', label: 'EMB' }, { value: 'HAL', label: 'HAL' }] },
      { name: 'tons', flag: '--tons', type: 'number', defaultValue: '16', control: 'range', range: { min: 1, max: 40, step: 1 } },
    ],
    createInput: ({ paramValues }) => ({
      errCode: 0, errMessage: '', target: String(paramValues.target), port: String(paramValues.port), tons: Number(paramValues.tons),
    }),
  })],
});
