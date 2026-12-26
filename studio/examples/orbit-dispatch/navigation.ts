import type { RuntimeApi } from 'steamharness/runtime-api';
import { manifestText, shipment } from './ports.js';
declare const steamharness: RuntimeApi;

interface Input { errCode: number; errMessage: string; port: string; tons: number }

// The atlas delegates its read-only business method here, even with no open page.
const lookup = steamharness.defineProject({
  name: 'portLookup',
  async run(input: Input, context) {
    return { errCode: 0, errMessage: '', ...shipment(input.port, input.tons), caller: context.entries.caller?.entryId ?? null };
  },
});

const estimate = steamharness.defineProject({
  name: 'flightEstimate',
  async run(input: Input, context) {
    const zh = steamharness.getRuntimeLocale() === 'zh-CN';
    const route = shipment(input.port, input.tons);
    // 16 distance units per hour, one fuel unit per 8 distance units plus payload.
    const hours = route.distance / 16;
    const fuel = route.distance * route.trips / 8 + route.tons;
    return steamharness.createOutputPayload({ items: [
      { id: 'route', title: route.code, contentType: 'text', content: manifestText(route, zh) },
      { id: 'estimate', title: zh ? '航程' : 'Flight', contentType: 'text',
        content: zh ? `单程 ${hours} 小时，去程合计消耗 ${fuel} 单位燃料。` : `${hours} h per leg, ${fuel} fuel units for all outbound trips.` },
      { id: 'source', title: zh ? '调用方' : 'Caller', contentType: 'text', content: `${zh ? '调用方' : 'Caller'} · ${context.entries.caller?.entryId ?? 'navigation'}` },
    ] });
  },
});

export const executor = steamharness.defineExecutor({
  projectType: 'workflow', defaultEntrypoint: 'estimate',
  entrypoints: [
    steamharness.defineEntrypoint({
      id: 'estimate', title: 'Flight estimate', workflow: estimate,
      params: [
        { name: 'port', flag: '--port', type: 'string', required: true, defaultValue: 'AZR',
          options: [{ value: 'AZR', label: 'AZR' }, { value: 'EMB', label: 'EMB' }, { value: 'HAL', label: 'HAL' }] },
        { name: 'tons', flag: '--tons', type: 'number', defaultValue: '16', control: 'range', range: { min: 1, max: 40, step: 1 } },
      ],
      createInput: ({ paramValues }) => ({ errCode: 0, errMessage: '', port: String(paramValues.port), tons: Number(paramValues.tons) }),
    }),
    steamharness.defineEntrypoint({
      id: 'lookup', title: 'Port lookup', readOnly: true, workflow: lookup,
      params: [
        { name: 'port', flag: '--port', type: 'string', required: true, defaultValue: 'AZR',
          options: [{ value: 'AZR', label: 'AZR' }, { value: 'EMB', label: 'EMB' }, { value: 'HAL', label: 'HAL' }] },
        { name: 'tons', flag: '--tons', type: 'number', defaultValue: '16', control: 'range', range: { min: 1, max: 40, step: 1 } },
      ],
      createInput: ({ paramValues }) => ({ errCode: 0, errMessage: '', port: String(paramValues.port), tons: Number(paramValues.tons) }),
    }),
  ],
});
