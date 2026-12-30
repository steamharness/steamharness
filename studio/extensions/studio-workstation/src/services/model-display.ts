import { isAstra63, isPersistentTarget, parseContextWindowOptions } from '../../../../../shared/project-configuration/model-attributes.ts';

// Older servers have the execution catalogue but no separate display route.
// Project only UI fields in the host, before caching or crossing any boundary.
type Row = Record<string, unknown>;
const row = (item: unknown): item is Row => !!item && typeof item === 'object' && !Array.isArray(item);
const text = (value: unknown) => typeof value === 'string' ? value : '';
const flag = (value: unknown) => typeof value === 'boolean' ? value : undefined;

const amount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

function contextWindowOptions(value: unknown): number[] | undefined {
  if (value === undefined) return undefined;
  try { return parseContextWindowOptions(value); }
  catch { return undefined; }
}

function modelCost(value: unknown) {
  if (!row(value)) return undefined;
  const input = amount(value.input), output = amount(value.output);
  const cacheRead = amount(value.cacheRead), cacheWrite = amount(value.cacheWrite);
  return input !== undefined && output !== undefined && cacheRead !== undefined && cacheWrite !== undefined
    ? { input, output, cacheRead, cacheWrite } : undefined;
}

function details(detail: Row, providerType?: string) {
  const capabilities = row(detail.capabilities) ? detail.capabilities : {};
  const target = row(detail.thinkingLevelMap) ? detail.thinkingLevelMap.persistent : undefined;
  const persistent = providerType === 'openai-responses' && detail.reasoning !== false && isPersistentTarget(target)
    ? target : target !== undefined || isAstra63(text(detail.id)) ? null : undefined;
  const windowOptions = contextWindowOptions(detail.contextWindowOptions);
  const cost = modelCost(detail.cost);
  return { id: text(detail.id), name: text(detail.name), persistent,
    contextWindow: amount(detail.contextWindow),
    ...(windowOptions ? { contextWindowOptions: windowOptions } : {}),
    maxTokens: amount(detail.maxTokens),
    ...(cost ? { cost } : {}),
    capabilities: { vision: flag(capabilities.vision), webSearch: flag(capabilities.webSearch),
      reasoning: flag(capabilities.reasoning), toolCalling: flag(capabilities.toolCalling) } };
}

function listing(item: Row) {
  const detail = row(item.details) ? item.details : {};
  const cost = row(detail.cost) ? detail.cost : {};
  const input = amount(cost.input), output = amount(cost.output);
  const cacheRead = amount(cost.cacheRead), cacheWrite = amount(cost.cacheWrite);
  const multiplier = row(item.pricing) ? amount(item.pricing.multiplier) : undefined;
  const price = input !== undefined && output !== undefined && cacheRead !== undefined && cacheWrite !== undefined && multiplier
    ? { input, output, cacheRead, cacheWrite, multiplier } : undefined;
  return { id: text(item.id), details: details(detail), available: item.available === true && item.temporarilyUnavailable !== true,
    temporarilyUnavailable: item.temporarilyUnavailable === true,
    source: text(item.source), balance: item.balance === true, price };
}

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
    modelDetails: Array.isArray(item.modelDetails) ? item.modelDetails.filter(row).map(detail => details(detail, text(item.providerType))) : [],
  }));
  const warnings = Array.isArray(payload.data.warnings) ? payload.data.warnings.filter(row)
    .map(item => ({ name: text(item.name), code: text(item.code) })) : [];
  const configuredModels = Array.isArray(payload.data.configuredModels)
    ? payload.data.configuredModels.filter(row).map(listing) : undefined;
  return { credentials, warnings, ...(configuredModels && { configuredModels }) };
}
