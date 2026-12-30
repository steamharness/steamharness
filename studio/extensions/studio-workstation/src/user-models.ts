import type * as vscode from 'vscode';
import { parseAgentModels } from '../../../../shared/project-configuration/agent-models';
import { parseCustomModelAttributes, parseModelAttributes, type AgentModelAttributes } from '../../../../shared/project-configuration/model-attributes';
import { t } from './localization';
import type { ConfiguredAgentModel, UnavailableSystemModel, UserModelsState, UserModelCatalogProvider, UserModelCatalog, UserModelWriteLock } from './user-model-types';
import type { UserModelDetails } from './user-model-catalog-types';
import type { UserModelPlans } from './user-model-plan-types';

export const USER_MODELS_SECRET = 'studio.agent.models';
export type UserModelStorage = Pick<vscode.SecretStorage, 'get' | 'store' | 'onDidChange'>;
interface StoredModels { revision: number; models: ConfiguredAgentModel[]; defaultModelId?: string; modelAttributes?: Record<string, AgentModelAttributes> }

/** Browser extension hosts share an origin; Node hosts inject a filesystem lock. */
async function webWriteLock<T>(run: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: {
    request<T>(name: string, options: { ifAvailable: boolean }, run: (lock: unknown) => Promise<T>): Promise<T>;
  } } }).navigator?.locks;
  if (!locks) return run();
  return locks.request(USER_MODELS_SECRET, { ifAvailable: true }, lock => {
    if (!lock) throw new Error(t('Models changed in another window. Reopen the editor and try again.'));
    return run();
  });
}

/** User-wide storage; keys never enter settings JSON, project profiles or page state. */
export class UserModels implements vscode.Disposable {
  private stored: StoredModels = { revision: 0, models: [] };
  private error?: string;
  private provider?: UserModelCatalogProvider;
  private systemModels: Extract<ConfiguredAgentModel, { source: 'system' }>[] = [];
  private providerNames: Record<string, string> = {};
  private modelDetails: Record<string, UserModelDetails> = {};
  private catalogError?: string;
  private catalogAbort?: AbortController;
  private catalogPending?: Promise<UserModelCatalog>;
  private catalogValue?: { value: UserModelCatalog; checkedAt: number };
  private plansAbort?: AbortController;
  private plansCheckedAt?: number;
  private plansValue?: UserModelPlans;
  private configuredModels?: UserModelCatalog['configuredModels'];
  private plansFailed = false;
  private connectionIdentity?: string;
  private pending = Promise.resolve();
  private migration?: Promise<void>;
  private generation = 0;
  private disposed = false;
  constructor(private readonly storage: Pick<UserModelStorage, 'get' | 'store'>, private readonly changed: (kind: 'display' | 'models') => void,
    private readonly writeLock: UserModelWriteLock = webWriteLock, private readonly legacy?: Pick<UserModelStorage, 'get'>) {}
  private parseSavedModels(value: unknown): ConfiguredAgentModel[] {
    if (!Array.isArray(value)) return parseAgentModels(value);
    const models = value.map(entry => parseAgentModels([entry])[0]!);
    parseAgentModels(models.filter(model => model.source === 'third-party'));
    if (new Set(models.map(model => model.id)).size !== models.length) throw new Error(t('Enter a valid model.'));
    return models;
  }
  private parse(encoded?: string): StoredModels {
    if (!encoded) return { revision: 0, models: [] };
    try {
      const value = JSON.parse(encoded);
      if (value?.version !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 0) throw new Error();
      if (value.defaultModelId !== undefined && (typeof value.defaultModelId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(value.defaultModelId))) throw new Error();
      const models = this.parseSavedModels(value.models);
      const attributes = parseCustomModelAttributes(value.modelAttributes, models);
      return {
        revision: value.revision, models,
        ...(value.defaultModelId ? { defaultModelId: value.defaultModelId } : {}),
        ...(Object.keys(attributes).length ? { modelAttributes: attributes } : {}),
      };
    } catch { throw new Error(t('Unable to read saved models.')); }
  }
  private migrateLegacy(): Promise<void> | undefined {
    if (!this.legacy) return;
    return this.migration ??= this.importLegacy(this.legacy).catch(error => {
      this.migration = undefined;
      throw error;
    });
  }
  private async importLegacy(legacy: Pick<UserModelStorage, 'get'>): Promise<void> {
    if (await this.storage.get(USER_MODELS_SECRET) !== undefined) return;
    let saved: StoredModels;
    try {
      const encoded = await legacy.get(USER_MODELS_SECRET);
      if (!encoded) return;
      saved = this.parse(encoded);
    } catch {
      // The old keychain may be unavailable. Let the user save a new configuration.
      return;
    }
    await this.writeLock(async () => {
      if (await this.storage.get(USER_MODELS_SECRET) !== undefined) return;
      await this.storage.store(USER_MODELS_SECRET, JSON.stringify({ version: 1, ...saved }));
    });
  }
  async reload(): Promise<void> {
    const generation = ++this.generation;
    try {
      await this.migrateLegacy();
      const next = this.parse(await this.storage.get(USER_MODELS_SECRET));
      if (this.disposed || generation !== this.generation) return;
      if (this.error || JSON.stringify(next) !== JSON.stringify(this.stored)) { this.stored = next; this.error = undefined; this.changed('models'); }
    } catch {
      if (!this.disposed && generation === this.generation) { this.error = t('Unable to read saved models.'); this.changed('display'); }
    }
  }
  registerCatalogProvider(provider: UserModelCatalogProvider): vscode.Disposable {
    if (this.provider) throw new Error('A user model catalogue is already registered.');
    this.provider = provider; void this.refreshCatalog().catch(() => undefined);
    return { dispose: () => { if (this.provider === provider) { this.provider = undefined; this.clearCatalog(); this.changed('models'); } } };
  }
  private clearCatalog(): void {
    this.catalogAbort?.abort(); this.catalogAbort = undefined; this.catalogPending = undefined;
    this.systemModels = []; this.providerNames = {}; this.catalogError = undefined; this.catalogValue = undefined;
    this.modelDetails = {}; this.configuredModels = undefined;
    this.invalidatePlans(); this.plansValue = undefined;
  }
  private invalidatePlans(): void {
    this.plansAbort?.abort(); this.plansAbort = undefined; this.plansCheckedAt = undefined;
    this.plansFailed = false;
  }
  setConnection(connection: { serverUrl: string; accessToken: string } | undefined): void {
    const identity = connection ? JSON.stringify([connection.serverUrl, connection.accessToken]) : undefined;
    if (identity === this.connectionIdentity) return;
    this.connectionIdentity = identity; this.clearCatalog();
    // Invalidate old references immediately, but publish the new reader's
    // pending state rather than a transient successful, empty catalogue.
    if (this.provider) void this.refreshCatalog().catch(() => undefined);
    this.changed('models');
  }
  async refreshAfterBillingChange(): Promise<void> {
    const identity = this.connectionIdentity;
    // A read started before the save can still contain the previous payer and availability.
    await this.catalogPending?.catch(() => undefined);
    if (this.connectionIdentity === identity) await this.refreshCatalog();
  }

  /** One host-wide refresh feeds settings and every runtime using the same snapshot. */
  refreshCatalog(refreshPlans = false): Promise<UserModelCatalog> {
    // Expire the cache without withdrawing the displayed offers or aborting the
    // same account's in-flight request.
    if (refreshPlans) this.plansCheckedAt = undefined;
    if (this.catalogPending) return this.catalogPending;
    if (!this.provider || this.disposed) return Promise.resolve({ entries: [], unavailable: true });
    const controller = new AbortController(); this.catalogAbort = controller;
    let modelsChanged = false;
    const pending = this.loadCatalog(controller.signal).then(async ({ configuredModels, ...catalog }) => {
      // Billing can retain a reference for an exhausted plan. A listing can
      // restrict that reference, never create one. Keep prices out of runtime APIs.
      if (configuredModels) {
        const available = new Set(configuredModels.filter(item => item.available).map(item => item.id));
        catalog.entries = catalog.entries.flatMap(entry => {
          const models = entry.models.filter(model => available.has(model.id));
          return models.length ? [{ ...entry, models }] : [];
        });
      }
      const providers: Record<string, string> = {}, seen = new Set<string>();
      const details: Record<string, UserModelDetails> = {};
      const models = await Promise.all(catalog.entries.flatMap(credential => credential.models.map(async model => {
        const reference = JSON.stringify([credential.id, model.id]);
        if (seen.has(reference)) return undefined;
        seen.add(reference);
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(reference));
        const id = `system_${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}`;
        providers[id] = credential.name;
        if (model.details) details[id] = structuredClone(model.details);
        return parseAgentModels([{ id, name: model.name, model: model.id, source: 'system', credentialId: credential.id }])[0] as Extract<ConfiguredAgentModel, { source: 'system' }>;
      })));
      if (controller.signal.aborted || this.disposed || this.catalogAbort !== controller) throw new Error(t('Model catalogue changed. Refresh and try again.'));
      const prevUnavailable = JSON.stringify(this.unavailableSystemModels());
      const next = models.filter((model): model is NonNullable<typeof model> => !!model);
      const nextConfigured = catalog.unavailable ? undefined : structuredClone(configuredModels);
      const nextUnavailable = JSON.stringify(this.computeUnavailableSystemModels(next, nextConfigured));
      // Persistent transport, selectable context windows, and listed built-in models
      // affect open Bots even when executable model ids stay the same.
      modelsChanged = JSON.stringify(this.systemModels) !== JSON.stringify(next) ||
        prevUnavailable !== nextUnavailable ||
        next.some(model => {
          const prev = this.modelDetails[model.id];
          const curr = details[model.id];
          const hasWindowOptions = (prev?.contextWindowOptions?.length ?? 0) > 0 || (curr?.contextWindowOptions?.length ?? 0) > 0;
          return prev?.persistent !== curr?.persistent
            || JSON.stringify(prev?.contextWindowOptions) !== JSON.stringify(curr?.contextWindowOptions)
            || hasWindowOptions && prev?.contextWindow !== curr?.contextWindow;
        });
      this.systemModels = next;
      this.providerNames = providers;
      this.modelDetails = details;
      this.catalogError = undefined;
      this.configuredModels = nextConfigured;
      if ((this.systemModels.length && !this.configuredModels) || catalog.unavailable) { this.invalidatePlans(); this.plansValue = undefined; }
      this.catalogValue = { value: structuredClone(catalog), checkedAt: Date.now() };
      return catalog;
    }).catch(error => {
      if (!controller.signal.aborted && !this.disposed && this.catalogAbort === controller) {
        this.catalogValue = undefined;
        if (!this.configuredModels) this.invalidatePlans();
        this.catalogError = error instanceof Error ? error.message : t('Unable to refresh built-in models.');
      }
      throw error;
    }).finally(() => {
      if (this.catalogAbort === controller) {
        this.catalogPending = undefined;
        this.catalogAbort = undefined;
        this.changed(modelsChanged ? 'models' : 'display');
      }
    });
    this.catalogPending = pending;
    if (!this.catalogValue && !this.catalogError) this.changed('display');
    return pending;
  }
  private canShowPlans(): boolean {
    return !!(this.provider?.loadPlans && this.connectionIdentity && this.catalogValue && !this.catalogValue.value.unavailable && (this.configuredModels || !this.systemModels.length));
  }
  private planState(): UserModelsState['plans'] {
    // Keep existing offers beside a stale priced catalogue. Never infer that
    // an account needs recommendations just because its first read failed.
    if (!this.canShowPlans() && !(this.configuredModels && this.plansValue)) return;
    if (!this.plansAbort && !this.plansValue && this.plansCheckedAt === undefined) return;
    return {
      loading: !!this.plansAbort, failed: this.plansFailed,
      catalog: this.plansValue && structuredClone(this.plansValue),
    };
  }
  /** The settings surface asks for offers without adding any work to runtime model resolution. */
  refreshPlans(force = false): Promise<void> | undefined {
    const provider = this.provider;
    if (!provider?.loadPlans || !this.canShowPlans() || this.catalogPending || this.plansAbort ||
      !force && this.plansCheckedAt !== undefined && Date.now() - this.plansCheckedAt < 30_000) return;
    const controller = new AbortController(); this.plansAbort = controller;
    return Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return provider.loadPlans!(controller.signal);
    }).then(value => {
      if (this.plansAbort === controller) { this.plansValue = structuredClone(value); this.plansFailed = false; }
    }).catch(() => {
      if (this.plansAbort === controller) this.plansFailed = true;
    }).finally(() => {
      if (this.plansAbort === controller) { this.plansAbort = undefined; this.plansCheckedAt = Date.now(); }
    });
  }
  private effectiveModels(stored = this.stored): ConfiguredAgentModel[] {
    const systems = this.systemModels.map(model => {
      const previous = stored.models.find(entry => entry.source === 'system' && entry.credentialId === model.credentialId && entry.model === model.model);
      return previous ? { ...model, id: previous.id } : model;
    });
    const models = [...systems, ...stored.models.filter(model => model.source === 'third-party')];
    const preferred = models.find(model => model.id === (stored.defaultModelId ?? stored.models[0]?.id));
    return preferred ? [preferred, ...models.filter(model => model !== preferred)] : models;
  }
  models(): ConfiguredAgentModel[] {
    return structuredClone(this.effectiveModels());
  }
  private computeUnavailableSystemModels(
    systemModels: readonly Extract<ConfiguredAgentModel, { source: 'system' }>[],
    configuredModels?: UserModelCatalog['configuredModels'],
  ): UnavailableSystemModel[] | undefined {
    if (!configuredModels?.length) return undefined;
    const executable = new Set(systemModels.map(model => model.model));
    const listed: UnavailableSystemModel[] = [];
    for (const item of configuredModels) {
      if (item.available && executable.has(item.id)) continue;
      listed.push({
        model: item.id,
        name: item.name,
        ...(item.temporarilyUnavailable || item.available ? { temporarilyUnavailable: true as const } : {}),
      });
    }
    return listed.length ? listed : undefined;
  }
  unavailableSystemModels(): UnavailableSystemModel[] | undefined {
    const listed = this.computeUnavailableSystemModels(this.systemModels, this.configuredModels);
    return listed ? structuredClone(listed) : undefined;
  }
  attributes(): Record<string, AgentModelAttributes> | undefined {
    const attributes: Record<string, AgentModelAttributes> = structuredClone(this.stored.modelAttributes ?? {});
    for (const model of this.systemModels) {
      const detail = this.modelDetails[model.id];
      if (!detail) continue;
      const entry: AgentModelAttributes = {};
      if (detail.persistent !== undefined) entry.thinkingLevelMap = { persistent: detail.persistent };
      if (detail.contextWindowOptions?.length) {
        entry.contextWindowOptions = [...detail.contextWindowOptions];
        if (detail.contextWindow !== undefined) entry.contextWindow = detail.contextWindow;
      }
      if (!Object.keys(entry).length) continue;
      const saved = this.stored.models.find(entry => entry.source === 'system' && entry.credentialId === model.credentialId && entry.model === model.model);
      attributes[saved?.id ?? model.id] = entry;
    }
    return Object.keys(attributes).length ? attributes : undefined;
  }
  state(): UserModelsState {
    const providerNames: Record<string, string> = {};
    const modelDetails: Record<string, UserModelDetails> = Object.create(null);
    for (const model of this.effectiveModels()) if (model.source === 'system') {
      const reference = this.systemModels.find(entry => entry.credentialId === model.credentialId && entry.model === model.model);
      if (reference) {
        providerNames[model.id] = this.providerNames[reference.id]!;
        const details = this.modelDetails[reference.id];
        if (details) modelDetails[model.id] = structuredClone(details);
      }
    }
    const plans = this.planState();
    return { revision: this.stored.revision, systemAvailable: !!this.provider, error: this.error,
      catalogLoading: !!this.catalogPending && !this.catalogValue && !this.catalogError, catalogError: this.catalogError, providerNames, modelDetails,
      ...(this.configuredModels && { configuredModels: structuredClone(this.configuredModels) }),
      canImportAttributes: !!this.provider?.loadAttributes, customModelAttributes: structuredClone(this.stored.modelAttributes),
      ...(plans && { plans }),
      entries: this.models().map(model => {
        if (model.source === 'system') return model;
        const { apiKey, ...entry } = model;
        return { ...entry, hasApiKey: !!apiKey };
      }) };
  }
  async catalog(signal: AbortSignal): Promise<UserModelCatalog> {
    const identity = this.connectionIdentity, provider = this.provider;
    if (signal.aborted || this.disposed) throw new Error(t('Model catalogue changed. Refresh and try again.'));
    if (!this.catalogPending && this.catalogValue && Date.now() - this.catalogValue.checkedAt < 30_000) return structuredClone(this.catalogValue.value);
    const pending = this.refreshCatalog();
    const result = await new Promise<UserModelCatalog>((resolve, reject) => {
      const abort = () => reject(new Error(t('Model catalogue changed. Refresh and try again.')));
      signal.addEventListener('abort', abort, { once: true });
      pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
      if (signal.aborted) abort();
    });
    if (signal.aborted || this.disposed || identity !== this.connectionIdentity || provider !== this.provider) throw new Error(t('Model catalogue changed. Refresh and try again.'));
    return structuredClone(result);
  }
  private async loadCatalog(signal: AbortSignal): Promise<UserModelCatalog> {
    const provider = this.provider, identity = this.connectionIdentity;
    if (!provider) return { entries: [], unavailable: true };
    const result = await provider.load(signal);
    if (this.disposed || signal.aborted || provider !== this.provider || identity !== this.connectionIdentity) throw new Error(t('Model catalogue changed. Refresh and try again.'));
    return result;
  }
  async importAttributes(modelId: unknown, signal: AbortSignal): Promise<AgentModelAttributes> {
    const provider = this.provider, identity = this.connectionIdentity;
    if (typeof modelId !== 'string' || !modelId.trim() || modelId.length > 200 || /[\0\r\n]/u.test(modelId)) {
      throw new Error(t('Enter a model ID first.'));
    }
    if (!provider?.loadAttributes || !identity) throw new Error(t('Connect your System AI account to import model settings.'));
    const result = await provider.loadAttributes(modelId.trim(), signal);
    if (this.disposed || signal.aborted || provider !== this.provider || identity !== this.connectionIdentity) {
      throw new Error(t('Model catalogue changed. Refresh and try again.'));
    }
    if (!result) throw new Error(t('No system AI settings were found for this model ID.'));
    return parseModelAttributes(result);
  }
  update(message: Record<string, unknown>, signal: AbortSignal): Promise<void> {
    const operation = this.pending.then(() => this.migrateLegacy()).then(() => this.writeLock(async () => {
      const current = this.parse(await this.storage.get(USER_MODELS_SECRET));
      if (message.revision !== current.revision) { await this.reload(); throw new Error(t('Models changed in another window. Reopen the editor and try again.')); }
      let models = current.models;
      const attributes = parseCustomModelAttributes(current.modelAttributes, models);
      let defaultModelId: string | undefined = current.defaultModelId ?? this.effectiveModels(current)[0]?.id;
      if (message.action === 'save') {
        if (!message.model || typeof message.model !== 'object' || Array.isArray(message.model)) throw new Error(t('Enter a valid model.'));
        const candidate = { ...message.model } as Record<string, unknown>;
        const previous = models.find(model => model.id === candidate.id);
        if (candidate.source === 'system' || previous?.source === 'system') throw new Error(t('Built-in models are managed by your AI account.'));
        if (typeof candidate.id === 'string' && candidate.id.startsWith('system_')) throw new Error(t('Enter a valid model.'));
        if (candidate.source === 'third-party' && candidate.apiKey === '' && previous?.source === 'third-party') candidate.apiKey = previous.apiKey;
        let parsed: ConfiguredAgentModel[];
        try { parsed = parseAgentModels([candidate]); } catch { throw new Error(t('Model configuration is invalid. Check name, protocol, Base URL, model ID and API key.')); }
        const [model] = parsed;
        if (message.attributes !== undefined) {
          let update: AgentModelAttributes;
          try { update = parseModelAttributes(message.attributes); }
          catch { throw new Error(t('Check the model capabilities, limits, costs and thinking levels.')); }
          if (Object.keys(update).length) attributes[model!.id] = update;
          else delete attributes[model!.id];
        }
        models = previous ? models.map(entry => entry.id === model!.id ? model! : entry) : [...models, model!];
      } else if (message.action === 'delete' || message.action === 'default') {
        const selected = this.effectiveModels(current).find(model => model.id === message.id);
        if (!selected) throw new Error(t('The selected model is no longer available.'));
        if (message.action === 'delete') {
          if (selected.source === 'system') throw new Error(t('Built-in models are managed by your AI account.'));
          models = models.filter(model => model.id !== selected.id);
          delete attributes[selected.id];
          if (defaultModelId === selected.id) defaultModelId = this.effectiveModels({ ...current, models }).find(model => model.id !== selected.id)?.id;
        } else defaultModelId = selected.id;
      } else throw new Error(t('Unsupported model action.'));
      if (models.filter(model => model.source === 'third-party').length > 100) throw new Error(t('You can save up to 100 custom models.'));
      defaultModelId ??= this.effectiveModels({ ...current, models })[0]?.id;
      this.parseSavedModels(models);
      if (this.disposed || signal.aborted) throw new Error(t('Model changes cancelled.'));
      const latest = this.parse(await this.storage.get(USER_MODELS_SECRET));
      if (latest.revision !== current.revision) { await this.reload(); throw new Error(t('Models changed in another window. Reopen the editor and try again.')); }
      if (JSON.stringify(models) === JSON.stringify(current.models) && defaultModelId === current.defaultModelId
        && JSON.stringify(attributes) === JSON.stringify(current.modelAttributes ?? {})) return;
      const next = {
        revision: current.revision + 1, models, ...(defaultModelId ? { defaultModelId } : {}),
        ...(Object.keys(attributes).length ? { modelAttributes: attributes } : {}),
      };
      await this.storage.store(USER_MODELS_SECRET, JSON.stringify({ version: 1, ...next }));
      if (!this.disposed) { ++this.generation; this.stored = next; this.error = undefined; this.changed('models'); }
    }));
    this.pending = operation.catch(() => undefined);
    return operation;
  }
  dispose(): void { this.disposed = true; this.clearCatalog(); ++this.generation; }
}
