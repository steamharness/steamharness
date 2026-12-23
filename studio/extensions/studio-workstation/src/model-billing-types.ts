export interface ModelBillingChange {
  model: string;
  balance?: boolean;
  order?: string[];
  isDefault?: boolean;
}

export interface ModelBillingPreference {
  model: string;
  balance: boolean;
  balanceAvailable: boolean;
  order: string[];
  defaultOrder: string[];
  isDefault: boolean;
  plans: { id: string; name: string; expiresAt: string | null }[];
}

export interface ModelBillingSnapshot {
  balance: number;
  balanceCreditCnyCents?: number;
  canRecharge: boolean;
  editable: boolean;
  preferences: ModelBillingPreference[];
}

/** Account-scoped settings for the native model page. */
export interface ModelBillingState {
  scope?: string;
  snapshot?: ModelBillingSnapshot;
  loading?: boolean;
  saving?: string;
  failed?: boolean;
}
