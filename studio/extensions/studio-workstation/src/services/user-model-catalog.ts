import { isPersistentTarget, parseContextWindowOptions, parseModelAttributes } from "../../../../../shared/project-configuration/model-attributes.ts";
import type { UserModelPlanOffer } from '../user-model-plan-types.ts';
import type { ListedModel, UserModelCapability, UserModelCatalogModel, UserModelCatalogProvider, UserModelDetails } from "../user-model-catalog-types.ts";
import type { InternalAccount } from "./vscode-types.ts";
import { planStoreLink } from './store.ts';
import { readModelDisplay } from './model-display.ts';

const modelCapabilities = ["vision", "webSearch", "reasoning", "toolCalling"] as const satisfies readonly UserModelCapability[];

/** Studio receives catalogue references and the public fields displayed in settings. */
export function createUserModelCatalogProvider(account: InternalAccount, language: string, fetcher: typeof fetch = fetch): UserModelCatalogProvider {
  const zh = language.toLowerCase().startsWith("zh");
  const unavailable = zh ? "暂时无法加载系统 AI 模型，请重试。" : "Unable to load System AI models. Try again.";
  const attributesUnavailable = zh ? "暂时无法获取系统 AI 配置，请重试。" : "Unable to import System AI settings. Try again.";
  const plansUnavailable = zh ? "暂时无法加载 AI 套餐。" : "Unable to load AI plans.";
  const price = new Intl.NumberFormat(zh ? "zh-CN" : "en", { style: "currency", currency: "CNY" });

  const offerPath = "/api/store/ai-plans?pageSize=3";
  async function read(path: "/api/ai/models" | "/api/ai/usage" | typeof offerPath | `/api/ai/model-attributes?${string}`, signal: AbortSignal, failure: string): Promise<{base:string;data:Record<string,unknown>} | undefined> {
    const connection = account.getAiConnection?.();
    if (!connection) return undefined;
    try {
      const url = new URL(connection.serverUrl);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
      const base = url.toString().replace(/\/+$/u, "");
      const init: RequestInit = {
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), redirect: "error", credentials: "omit",
        headers: { Accept: "application/json", "Accept-Language": zh ? "zh-CN" : "en",
          ...(path === offerPath ? {} : { Authorization: `Bearer ${connection.accessToken}` }) },
      };
      let data: Record<string, unknown>;
      if (path === '/api/ai/models') data = await readModelDisplay(base, init, fetcher);
      else {
        const response = await fetcher(`${base}${path}`, init);
        if (path === offerPath && response.status === 404) {
          await response.body?.cancel();
          const current = account.getAiConnection?.();
          if (signal.aborted || current?.serverUrl !== connection.serverUrl || current.accessToken !== connection.accessToken) throw new Error();
          return read("/api/ai/usage", signal, failure);
        }
        if (!response.ok) throw new Error();
        const payload = await response.json() as { errCode?: number; data?: Record<string, unknown> };
        if (payload.errCode !== 0 || !payload.data || typeof payload.data !== "object") throw new Error();
        data = payload.data;
      }
      const current = account.getAiConnection?.();
      if (signal.aborted || current?.serverUrl !== connection.serverUrl || current?.accessToken !== connection.accessToken) throw new Error();
      return { base, data };
    } catch { throw new Error(failure); }
  }

  return {
    async loadAttributes(modelId, signal) {
      const query = new URLSearchParams({ modelId });
      const response = await read(`/api/ai/model-attributes?${query}`, signal, attributesUnavailable);
      if (!response || response.data.attributes === null) return undefined;
      try { return parseModelAttributes(response.data.attributes); }
      catch { throw new Error(attributesUnavailable); }
    },
    async load(signal) {
      const response = await read("/api/ai/models", signal, unavailable);
      if (!response) return { entries: [], unavailable: true };
      const { credentials } = response.data;
      if (!Array.isArray(credentials)) throw new Error(unavailable);
      const configuredModels: ListedModel[] | undefined = Array.isArray(response.data.configuredModels) ? [] : undefined;
      const listed = new Set<string>();
      for (const item of Array.isArray(response.data.configuredModels) ? response.data.configuredModels : []) {
        if (!isValidModelText(item.id) || listed.has(item.id)) continue;
        listed.add(item.id);
        configuredModels?.push({
          ...readModel(item.id, item.details), available: item.available,
          ...(item.temporarilyUnavailable && { temporarilyUnavailable: true }),
          plansUrl: planStoreLink(response.base, undefined, item.id),
          ...(item.price && { price: item.price }), ...(item.balance && { balance: true }),
          ...(isValidModelText(item.source) && { source: item.source }),
        });
      }
      const seen = new Set<string>();
      const entries = credentials.flatMap(value => {
        const entry = asRecord(value);
        if (!entry || !["anthropic", "openai-responses"].includes(String(entry.providerType)) || !isValidModelText(entry.id) || seen.has(entry.id) || typeof entry.name !== "string" || !Array.isArray(entry.models)) return [];
        const models = [...new Set(entry.models.filter(isValidModelText))];
        if (!models.length) return [];
        seen.add(entry.id);
        const details = indexModelDetails(entry.modelDetails);
        return [{ id: entry.id, name: entry.name, models: models.map(id => readModel(id, details.get(id))) }];
      });
      const { warnings } = response.data;
      if (!entries.length && Array.isArray(warnings) && warnings.some(warning => warning &&
        (warning.code === "models_unavailable" || warning.code === "models_empty"))) throw new Error(unavailable);
      return { entries, ...(configuredModels && { configuredModels }) };
    },
    async loadPlans(signal) {
      const response = await read(offerPath, signal, plansUnavailable);
      if (!response) throw new Error(plansUnavailable);
      const page = `${response.base}/settings/ai`;
      const products = response.data.items ?? response.data.products;
      if (Array.isArray(products)) {
        const offers: UserModelPlanOffer[] = [];
        for (const product of products) {
          if (!product || !['subscription','pack'].includes(product.kind) || !Number.isSafeInteger(product.id) || product.id <= 0 ||
              !Number.isSafeInteger(product.priceCents) || product.priceCents <= 0 || !isValidModelText(product.name)) continue;
          const period = product.kind === 'subscription' ? (zh ? ' / 30 天' : ' / 30 days') : '';
          const terms: Partial<UserModelPlanOffer> = {};
          if (product.days === null || (Number.isSafeInteger(product.days) && product.days > 0)) {
            terms.kind = product.kind;
            terms.days = product.days;
            for (const key of ['quotaUsd', 'daily', 'weekly', 'monthly'] as const) {
              const value = product[key];
              if (typeof value === 'number' && Number.isFinite(value) && value > 0) terms[key] = value;
            }
          }
          if (typeof product.icon === 'string' && product.icon.length <= 32790 &&
            /^(?:sparkles|bot|brain|zap|cpu|code|rocket|gem|data:image\/png;base64,[A-Za-z0-9+/]+={0,2})$/.test(product.icon)) {
            terms.icon = product.icon;
          }
          offers.push({ ...terms, name: product.name, price: price.format(product.priceCents / 100) + (terms.kind ? '' : period),
            description: Array.isArray(product.models) ? product.models.filter(isValidModelText).join(', ') : undefined,
            url: planStoreLink(response.base, product.id) });
          if (offers.length === 3) break;
        }
        return { url: planStoreLink(response.base), offers };
      }
      if (!Array.isArray(response.data.groups)) throw new Error(plansUnavailable);
      const groups = response.data.groups.flatMap(value => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return [];
        const { groupId, name, description, status, subscriptionType, priceCents, configuredAt } = value as Record<string, unknown>;
        if (status !== "active" || subscriptionType !== "subscription" || typeof groupId !== "number" || !Number.isSafeInteger(groupId) || groupId <= 0 ||
          typeof name !== "string" || !name.trim() || typeof priceCents !== "number" || !Number.isSafeInteger(priceCents) || priceCents < 0) return [];
        const time = typeof configuredAt === "string" ? Date.parse(configuredAt) : NaN;
        return [{ groupId, name: name.trim(), description: typeof description === "string" ? description.trim() : "", priceCents, time: Number.isFinite(time) ? time : 0 }];
      }).sort((a, b) => b.time - a.time || b.groupId - a.groupId);
      const latest = new Map<number, typeof groups[number]>();
      for (const group of groups) {
        if (!latest.has(group.groupId)) latest.set(group.groupId, group);
        if (latest.size === 3) break;
      }
      return { url: `${page}#ai-group-subscriptions`, offers: [...latest.values()].map(group => ({
        name: group.name, description: group.description || undefined,
        price: `${price.format(group.priceCents / 100)}${zh ? " / 30 天" : " / 30 days"}`,
        url: `${page}#ai-subscription-${group.groupId}`,
      })) };
    },
  };
}

function isValidModelText(value: unknown): value is string {
  // Model and credential references are parsed by Studio's configured-model schema.
  return typeof value === "string" && value.length <= 200 && !/[\0\r\n]/u.test(value) && value.trim() !== "";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return undefined;
}

function indexModelDetails(value: unknown): Map<string, Record<string, unknown>> {
  const details = new Map<string, Record<string, unknown>>();
  if (Array.isArray(value)) {
    for (const entry of value) {
      const model = asRecord(entry);
      if (model && typeof model.id === "string" && !details.has(model.id)) details.set(model.id, model);
    }
  }
  return details;
}

function readModel(id: string, record?: Record<string, unknown>): UserModelCatalogModel {
  const label = typeof record?.name === "string" ? record.name.trim() : "";
  const name = isValidModelText(label) ? label : id;
  const details: UserModelDetails = {};
  if (record?.persistent === null || isPersistentTarget(record?.persistent)) details.persistent = record.persistent;
  const source = asRecord(record?.capabilities);
  const capabilities: NonNullable<UserModelDetails["capabilities"]> = {};
  for (const key of modelCapabilities) {
    const supported = source?.[key];
    if (typeof supported === "boolean") capabilities[key] = supported;
  }
  if (Object.keys(capabilities).length) details.capabilities = capabilities;
  for (const key of ["contextWindow", "maxTokens"] as const) {
    const tokens = record?.[key];
    if (typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0) details[key] = tokens;
  }
  if (record?.contextWindowOptions !== undefined) {
    try { details.contextWindowOptions = parseContextWindowOptions(record.contextWindowOptions); }
    catch { /* Ignore invalid optional display metadata. */ }
  }
  const rawCost = asRecord(record?.cost);
  if (rawCost) {
    const { input, output, cacheRead, cacheWrite } = rawCost;
    if ([input, output, cacheRead, cacheWrite].every(value => typeof value === "number" && Number.isFinite(value) && value >= 0)) {
      details.cost = { input: input as number, output: output as number, cacheRead: cacheRead as number, cacheWrite: cacheWrite as number };
    }
  }
  return { id, name, ...(Object.keys(details).length ? { details } : {}) };
}
