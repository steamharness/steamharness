import { isAstra63 } from '../../../../../shared/project-configuration/model-attributes.ts';

// Older servers have the execution catalogue but no separate display route.
// Project only UI fields in the host, before caching or crossing any boundary.
type Row = Record<string, unknown>;
const row = (item: unknown): item is Row => !!item && typeof item === 'object' && !Array.isArray(item);
const text = (value: unknown) => typeof value === 'string' ? value : '';
const flag = (value: unknown) => typeof value === 'boolean' ? value : undefined;

export async function readModelDisplay(base: string, init: RequestInit, fetcher: typeof fetch) {
  let response = await fetcher(`${base}/api/ai/models`, init);
  if (response.status === 404 || response.status === 405) {
    await response.body?.cancel();
    init.signal?.throwIfAborted();
    response = await fetcher(`${base}/api/ai/catalog`, init);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Model catalogue unavailable.');
  }
  const payload: unknown = await response.json();
  if (!row(payload) || payload.errCode !== 0 || !row(payload.data) || !Array.isArray(payload.data.credentials)) {
    throw new Error('Invalid model catalogue.');
  }
  const credentials = payload.data.credentials.filter(row).map(item => ({
    id: text(item.id), name: text(item.name), platform: text(item.platform), providerType: text(item.providerType),
    models: Array.isArray(item.models) ? item.models.filter((model): model is string => typeof model === 'string') : [],
    defaultModelId: text(item.defaultModelId) || null,
    modelDetails: Array.isArray(item.modelDetails) ? item.modelDetails.filter(row).map(detail => {
      const capabilities = row(detail.capabilities) ? detail.capabilities : {};
      const target = row(detail.thinkingLevelMap) ? detail.thinkingLevelMap.persistent : undefined;
      const persistent = target === null || target === 'persistent' || isAstra63(text(detail.id))
        ? item.providerType === 'openai-responses' && detail.reasoning !== false && target === 'persistent' : undefined;
      return { id: text(detail.id), name: text(detail.name), persistent,
        contextWindow: typeof detail.contextWindow === 'number' ? detail.contextWindow : undefined,
        maxTokens: typeof detail.maxTokens === 'number' ? detail.maxTokens : undefined,
        capabilities: { vision: flag(capabilities.vision), webSearch: flag(capabilities.webSearch),
          reasoning: flag(capabilities.reasoning), toolCalling: flag(capabilities.toolCalling) } };
    }) : [],
  }));
  const warnings = Array.isArray(payload.data.warnings) ? payload.data.warnings.filter(row)
    .map(item => ({ name: text(item.name), code: text(item.code) })) : [];
  return { credentials, warnings };
}
