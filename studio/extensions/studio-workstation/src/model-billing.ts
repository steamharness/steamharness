import { t } from './localization';
import type { AccountRefresh } from './account-sections';
import type { ModelBillingChange, ModelBillingPreference, ModelBillingSnapshot, ModelBillingState } from './model-billing-types';
import { AuthError, ServerClient, type Connection } from './workflow-auth-client';

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value);
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(isRow) : [];
const ids = (value: unknown): string[] => Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];

function decodeSnapshot(value: unknown, editable: boolean): ModelBillingSnapshot {
  if (!isRow(value) || typeof value.balance !== 'number' || !Number.isFinite(value.balance) || (editable && !Array.isArray(value.preferences))) {
    throw new Error(t('Unable to load AI billing.'));
  }
  const cents = value.balanceCreditCnyCents;
  return {
    balance: value.balance,
    balanceCreditCnyCents: typeof cents === 'number' && Number.isSafeInteger(cents) && cents > 0 ? cents : undefined,
    canRecharge: editable ? value.canRecharge === true : value.checkoutEnabled === true && rows(value.sources).some(source => source.balanceAvailable === true),
    editable,
    preferences: editable ? rows(value.preferences).flatMap(preference => {
      const { model, balance, isDefault, balanceAvailable } = preference;
      if (typeof model !== 'string' || typeof balance !== 'boolean' || typeof isDefault !== 'boolean') return [];
      const plans = rows(preference.plans).flatMap(({ id, name, expiresAt }) =>
        typeof id === 'string' && typeof name === 'string'
          ? [{ id, name, expiresAt: typeof expiresAt === 'string' ? expiresAt : null }] : []);
      const choices = new Set(plans.map(plan => plan.id));
      return [{
        model, balance, isDefault, balanceAvailable: balanceAvailable === true,
        order: ids(preference.order).filter(id => choices.has(id)),
        defaultOrder: ids(preference.defaultOrder).filter(id => choices.has(id)), plans,
      }];
    }) : [],
  };
}

function parseChange(value: unknown, preference: ModelBillingPreference): ModelBillingChange {
  const invalid = () => new Error(t('Refresh AI billing and try again.'));
  if (!isRow(value)) throw invalid();
  const { balance, order, isDefault } = value;
  const update: ModelBillingChange = { model: preference.model };
  if (balance !== undefined) {
    if (typeof balance !== 'boolean') throw invalid();
    if (balance && !preference.balanceAvailable) throw new Error(t('Balance billing is unavailable for this model.'));
    update.balance = balance;
  }
  if (order !== undefined) {
    if (!Array.isArray(order) || order.length > 1000 || new Set(order).size !== order.length ||
        order.some(id => !preference.plans.some(plan => plan.id === id))) throw invalid();
    update.order = order;
  }
  if (isDefault !== undefined) {
    if (typeof isDefault !== 'boolean') throw invalid();
    update.isDefault = isDefault;
  }
  if (balance === undefined && order === undefined && isDefault === undefined) throw invalid();
  return update;
}

interface BillingSession {
  connection: Connection;
  scope: string;
  lifetime: AbortController;
  snapshot?: ModelBillingSnapshot;
  request?: { controller: AbortController; pending: Promise<void> };
  readAt?: number;
  loading?: boolean;
  saving?: string;
  failed?: boolean;
}

/** Cached account preferences stay separate from the executable model catalogue. */
export class ModelBillingSettings {
  private session?: BillingSession;

  constructor(private readonly changed: (state: ModelBillingState) => void) {}

  state(): ModelBillingState {
    const { scope, snapshot, loading, saving, failed } = this.session ?? {};
    return { scope, snapshot, loading, saving, failed };
  }

  setConnection(connection?: Connection): boolean {
    const current = this.session?.connection;
    if (current?.serverUrl === connection?.serverUrl && current?.accessToken === connection?.accessToken) return false;
    this.session?.lifetime.abort();
    this.session = connection && { connection: { ...connection }, scope: crypto.randomUUID(), lifetime: new AbortController() };
    this.changed(this.state());
    return true;
  }

  refresh(mode: AccountRefresh): Promise<void> | undefined {
    const session = this.session;
    if (!session || session.saving) return;
    if (mode === 'auto' && !session.request && session.readAt !== undefined && Date.now() - session.readAt < 30_000) return;
    if (mode === 'manual' || (!session.snapshot && !session.failed)) {
      session.loading = true;
      this.changed(this.state());
    }
    if (session.request) return session.request.pending;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, session.lifetime.signal]);
    const current = () => this.session === session && !signal.aborted;
    const connection = session.connection;
    const read = async () => {
      const client = new ServerClient(connection.serverUrl);
      let snapshot: ModelBillingSnapshot;
      try {
        snapshot = decodeSnapshot(await client.readModelBilling(connection, signal), true);
      } catch (error) {
        if (!current() || !(error instanceof AuthError) || ![403, 404, 405].includes(error.status ?? 0)) throw error;
        snapshot = decodeSnapshot(await client.readModelBilling(connection, signal, true), false);
      }
      if (current()) {
        session.snapshot = snapshot;
        session.failed = false;
      }
    };
    const pending = read().catch(() => {
      if (current()) session.failed = true;
    }).finally(() => {
      if (!current()) return;
      session.request = undefined;
      session.loading = false;
      session.readAt = Date.now();
      this.changed(this.state());
    });
    session.request = { controller, pending };
    return pending;
  }

  async update(scope: unknown, model: unknown, value: unknown): Promise<boolean> {
    const session = this.session;
    const snapshot = session?.snapshot;
    if (!session || session.scope !== scope || !snapshot?.editable || session.saving) return false;
    const preference = snapshot.preferences.find(item => item.model === model);
    if (!preference) return false;
    const update = parseChange(value, preference);
    const connection = session.connection;
    session.request?.controller.abort();
    session.request = undefined;
    session.loading = false;
    session.saving = preference.model;
    this.changed(this.state());
    try {
      const saved = await new ServerClient(connection.serverUrl).saveModelBilling(connection, update, session.lifetime.signal);
      if (this.session !== session) return false;
      if (!isRow(saved) || saved.model !== preference.model || typeof saved.balance !== 'boolean' ||
          typeof saved.isDefault !== 'boolean' || !Array.isArray(saved.order)) throw new Error();
      const { balance, isDefault } = saved;
      const order = ids(saved.order);
      const plans = new Map(preference.plans.map(plan => [plan.id, plan]));
      const sorted = Array.from(new Set([...order, ...preference.defaultOrder, ...plans.keys()]))
        .flatMap(id => plans.get(id) ?? []);
      session.snapshot = {
        ...snapshot,
        preferences: snapshot.preferences.map(item => item === preference
          ? { ...item, balance, isDefault, order, plans: sorted }
          : isDefault && item.isDefault ? { ...item, isDefault: false } : item),
      };
      return true;
    } catch {
      if (this.session !== session) return false;
      throw new Error(t('Unable to save billing settings. Refresh and try again.'));
    } finally {
      if (this.session === session) {
        session.saving = undefined;
        session.readAt = undefined;
        this.changed(this.state());
        void this.refresh('focus');
      }
    }
  }

  canRecharge(scope: unknown): boolean {
    return !!this.session && this.session.scope === scope && this.session.snapshot?.canRecharge === true;
  }

  dispose(): void {
    this.session?.lifetime.abort();
    this.session = undefined;
  }
}
