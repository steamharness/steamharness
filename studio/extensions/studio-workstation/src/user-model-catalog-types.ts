import type { UserModelPlans } from './user-model-plan-types.js';
import type { AgentModelAttributes } from '../../../../shared/project-configuration/model-attributes.js';

export type UserModelCapability = 'vision' | 'webSearch' | 'reasoning' | 'toolCalling';

export interface UserModelDetails {
  capabilities?: Partial<Record<UserModelCapability, boolean>>;
  persistent?: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

export interface UserModelCatalogModel {
  id: string;
  name: string;
  details?: UserModelDetails;
}

export interface UserModelCatalog {
  entries: { id: string; name: string; models: UserModelCatalogModel[] }[];
  unavailable?: boolean;
  subscriptionUrl?: string;
}

export interface UserModelCatalogProvider {
  load(signal: AbortSignal): Promise<UserModelCatalog>;
  loadAttributes?(modelId: string, signal: AbortSignal): Promise<AgentModelAttributes | undefined>;
  loadPlans?(signal: AbortSignal): Promise<UserModelPlans>;
}
