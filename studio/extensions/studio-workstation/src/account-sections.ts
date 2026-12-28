import type { AccountSection, AccountSectionConnection, AccountSectionProvider, AccountSectionState, BillingPreview } from './account-section-types';

export type AccountRefresh = 'auto' | 'focus' | 'manual';

interface Entry {
  provider: AccountSectionProvider;
  state: AccountSectionState;
  request?: AbortController;
  pending?: Promise<void>;
  refreshedAt: number;
}

export class AccountSections {
  private readonly entries = new Map<string, Entry>();
  private connection?: AccountSectionConnection;
  private billing?: {
    scope: string;
    lifetime: AbortController;
    pending?: Promise<BillingPreview | undefined>;
    cached?: { at: number; value: BillingPreview };
  };

  constructor(private readonly onChange: (states: AccountSectionState[]) => void) {}

  getStates(): AccountSectionState[] {
    return this.connection ? [...this.entries.values()].map(entry => entry.state) : [];
  }

  getProviders(): { id: string; title: string; icon?: string }[] {
    return [...this.entries.values()].map(({ provider }) => ({ id: provider.id, title: provider.title, icon: provider.icon }));
  }

  register(provider: AccountSectionProvider): { dispose(): void } {
    if (this.entries.has(provider.id)) { throw new Error('Duplicate account section provider.'); }
    const entry: Entry = { provider, state: this.emptyState(provider), refreshedAt: 0 };
    this.entries.set(provider.id, entry);
    if (provider.id === 'system-ai') this.resetBilling();
    return { dispose: () => {
      if (this.entries.get(provider.id) !== entry) { return; }
      entry.request?.abort();
      this.entries.delete(provider.id);
      if (provider.id === 'system-ai') this.resetBilling();
      this.emit();
    } };
  }

  setConnection(connection: AccountSectionConnection | undefined): void {
    if (this.connection?.serverUrl === connection?.serverUrl && this.connection?.accessToken === connection?.accessToken) { return; }
    this.connection = connection && { serverUrl: connection.serverUrl, accessToken: connection.accessToken };
    this.resetBilling();
    for (const entry of this.entries.values()) {
      entry.request?.abort();
      entry.request = undefined;
      entry.pending = undefined;
      entry.refreshedAt = 0;
      entry.state = this.emptyState(entry.provider);
    }
    this.emit();
  }

  private resetBilling(): void {
    this.billing?.lifetime.abort();
    this.billing = this.connection && this.entries.get('system-ai')?.provider.loadBillingPreview
      ? { scope: crypto.randomUUID(), lifetime: new AbortController() } : undefined;
  }

  billingScope(connection?: AccountSectionConnection): string | undefined {
    return connection && connection.serverUrl === this.connection?.serverUrl && connection.accessToken === this.connection.accessToken
      ? this.billing?.scope : undefined;
  }

  invalidateBilling(): void {
    this.invalidateBillingPreview();
    const entry = this.entries.get('system-ai');
    if (!entry) return;
    // An in-flight read can predate the receipt. Keep its visible data until the replacement arrives.
    entry.request?.abort();
    entry.request = undefined;
    entry.pending = undefined;
    entry.refreshedAt = 0;
  }

  invalidateBillingPreview(): void {
    // Returning from a purchase must not reuse a snapshot or a pending read from before it.
    if (!this.billing || (!this.billing.pending && !this.billing.cached)) return;
    this.billing.lifetime.abort();
    this.billing = { scope: this.billing.scope, lifetime: new AbortController() };
  }

  /** Hover reads never trigger the orders, model catalogue or other settings providers. */
  async billingPreview(scope: string, refresh: boolean): Promise<BillingPreview | undefined> {
    const billing = this.billing, connection = this.connection;
    const provider = this.entries.get('system-ai')?.provider;
    if (!billing || scope !== billing.scope || !connection || !provider?.loadBillingPreview) return;
    if (billing.pending) return billing.pending;
    if (!refresh && billing.cached && Date.now() - billing.cached.at < 30_000) return billing.cached.value;
    billing.cached = undefined;
    const signal = billing.lifetime.signal;
    billing.pending = provider.loadBillingPreview({ ...connection }, signal).then(value => {
      if (signal.aborted) return;
      billing.cached = { at: Date.now(), value };
      return value;
    }, error => {
      if (!signal.aborted) throw error;
      return undefined;
    }).finally(() => { billing.pending = undefined; });
    return billing.pending;
  }

  async refresh(mode: AccountRefresh = 'auto', providerId?: string): Promise<void> {
    const connection = this.connection;
    if (!connection) { return; }
    await Promise.all([...this.entries.values()].map(entry => {
      if (providerId !== undefined && entry.provider.id !== providerId) return;
      if (mode === 'auto' && !entry.pending && entry.refreshedAt && Date.now() - entry.refreshedAt < 30_000) return;
      // Focus checks may update the data, but must not flash a spinner, drop a
      // warning, or disable a focused button. A manual click can join that read.
      if (!entry.state.loading && (mode === 'manual' || !entry.state.updatedAt && !entry.state.failed)) {
        entry.state = { ...entry.state, loading: true };
        this.emit();
      }
      if (entry.pending) return entry.pending;
      const request = new AbortController();
      entry.request = request;
      const current = (): boolean => entry.request === request && !request.signal.aborted && this.connection === connection && this.entries.get(entry.provider.id) === entry;
      // On first paint, slow order history must not hold up the balance. A refresh
      // keeps the previous complete snapshot until its replacement is ready.
      const showInitial = mode !== 'auto' || entry.state.updatedAt || entry.state.failed ? undefined : (sections: AccountSection[]) => {
        if (!current()) return;
        entry.state = { ...entry.state, sections };
        this.emit();
      };
      entry.pending = Promise.resolve().then(() => entry.provider.load({ ...connection }, request.signal, showInitial)).then(sections => {
        if (!current()) { return; }
        if (entry.provider.id === 'system-ai' && this.billing) this.billing.cached = undefined;
        entry.state = { ...entry.state, sections, failed: false, updatedAt: new Date().toISOString() };
      }).catch(() => {
        if (current()) { entry.state = { ...entry.state, failed: true }; }
      }).finally(() => {
        if (!current()) { return; }
        entry.refreshedAt = Date.now();
        entry.pending = undefined;
        entry.request = undefined;
        entry.state = { ...entry.state, loading: false };
        this.emit();
      });
      return entry.pending;
    }));
  }

  async runAction(providerId: string, action: string): Promise<void> {
    const entry = this.entries.get(providerId);
    const connection = this.connection;
    if (!entry || !connection || !entry.state.sections.some(section => section.actions?.some(item => item.id === action && !item.disabledReason))) { return; }
    await entry.provider.onAction?.(action, { ...connection });
  }

  private emptyState(provider: AccountSectionProvider): AccountSectionState {
    return { id: provider.id, title: provider.title, sections: [], loading: false, failed: false };
  }

  private emit(): void { this.onChange(this.getStates()); }

  dispose(): void {
    this.billing?.lifetime.abort();
    this.billing = undefined;
    for (const entry of this.entries.values()) { entry.request?.abort(); }
    this.entries.clear();
    this.connection = undefined;
  }
}
