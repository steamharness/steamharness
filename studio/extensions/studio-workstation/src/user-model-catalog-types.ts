import type { UserModelPlans } from './user-model-plan-types.js';
import type { AgentModelAttributes, AgentModelCost, PersistentTarget } from '../../../../shared/project-configuration/model-attributes.js';

export type UserModelCapability = 'vision' | 'webSearch' | 'reasoning' | 'toolCalling';

export interface UserModelDetails {
  capabilities?: Partial<Record<UserModelCapability, boolean>>;
  persistent?: PersistentTarget | null;
  contextWindow?: number;
  contextWindowOptions?: number[];
  maxTokens?: number;
  cost?: AgentModelCost;
}

export interface UserModelCatalogModel {
  id: string;
  name: string;
  details?: UserModelDetails;
}

/** Informational only. A listed model has no credential ID and cannot be
 * selected for a project without an independent executable entry. */
export interface ListedModel extends UserModelCatalogModel {
  available: boolean;
  temporarilyUnavailable?: boolean;
  source?: string;
  balance?: boolean;
  plansUrl?: string;
  price?: { input: number; output: number; cacheRead: number; cacheWrite: number; multiplier: number };
}

export interface UserModelCatalog {
  configuredModels?: ListedModel[];
  entries: { id: string; name: string; models: UserModelCatalogModel[] }[];
  unavailable?: boolean;
  subscriptionUrl?: string;
}

export interface UserModelCatalogProvider {
  load(signal: AbortSignal): Promise<UserModelCatalog>;
  loadAttributes?(modelId: string, signal: AbortSignal): Promise<AgentModelAttributes | undefined>;
  loadPlans?(signal: AbortSignal): Promise<UserModelPlans>;
}
