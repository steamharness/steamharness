export interface AccountSectionAction {
  id: string;
  label: string;
  icon?: string;
  disabledReason?: string;
}

/** Display data only. Credentials and request logic stay in the extension host. */
export interface AccountSection {
  id: string;
  title: string;
  description?: string;
  summary?: string;
  plan?: { kind: 'pack' | 'subscription'; label: string; expiry: string; status: string };
  recentOrders?: { name: string; amount: string; status: string; createdAt: string; kind: 'pack' | 'subscription' | 'balance_recharge' | 'project' | 'extension' }[];
  message?: string;
  warning?: boolean;
  metrics?: { label: string; value: string; detail?: string }[];
  rows?: { label: string; value: string }[];
  meters?: { label: string; value: number; max: number | null; text: string; detail: string }[];
  table?: { columns: string[]; rows: string[][]; filterLabel: string; emptyMessage: string };
  actions?: AccountSectionAction[];
}

export interface AccountSectionConnection { serverUrl: string; accessToken: string }

/** Read-only display values for the native account hover, never a project permission. */
export interface BillingPreview {
  balance: string;
  conversion?: string;
  empty?: string;
  plans: {
    name: string;
    kind: string;
    expiry: string;
    warning?: string;
    meters: NonNullable<AccountSection['meters']>;
  }[];
}

export interface AccountSectionProvider {
  id: string;
  title: string;
  icon?: string;
  load(connection: AccountSectionConnection, signal: AbortSignal, showInitial?: (sections: AccountSection[]) => void): Promise<AccountSection[]>;
  loadBillingPreview?(connection: AccountSectionConnection, signal: AbortSignal): Promise<BillingPreview>;
  onAction?(action: string, connection: AccountSectionConnection): PromiseLike<unknown> | void;
}

export interface AccountSectionState {
  id: string;
  title: string;
  loading: boolean;
  failed: boolean;
  updatedAt?: string;
  sections: AccountSection[];
}
