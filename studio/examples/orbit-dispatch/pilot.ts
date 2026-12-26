import type { RuntimeApi } from 'steamharness/runtime-api';
declare const steamharness: RuntimeApi;

export const executor = steamharness.defineBot({
  engine: 'llm', name: 'pilot',
  llm: { modelSource: 'user-settings', maxOutputTokens: 400 },
  prepareInput(input, context) {
    const caller = context.entries.caller?.entryId ?? 'pilot';
    return { ...input, systemPrompt: `You are the pilot in a fictional freight simulation. Caller: ${caller}.
Reply in the language of the request. Respect the berth limit, give a specific load split and one docking precaution.
Use at most two sentences. Do not claim to have dispatched anything.` };
  },
});
