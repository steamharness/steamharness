import type { ConfiguredAgentModel, AgentModelCatalogEntry } from '../../../../shared/project-configuration/agent-models';
import type { AgentModelAttributes } from '../../../../shared/project-configuration/model-attributes';
import type { UserModelPlans } from './user-model-plan-types';
import type { UserModelDetails } from './user-model-catalog-types';

export type { ConfiguredAgentModel, AgentModelCatalogEntry };
export type { AgentModelAttributes };
export type { UserModelCatalog, UserModelCatalogProvider } from './user-model-catalog-types';
export interface UnavailableSystemModel {
  readonly model: string;
  readonly name: string;
  readonly temporarilyUnavailable?: true;
}
export type UserModelEntry = Exclude<ConfiguredAgentModel, { source: 'third-party' }>
  | (Omit<Extract<ConfiguredAgentModel, { source: 'third-party' }>, 'apiKey'> & { hasApiKey: boolean });
export interface UserModelsState {
  revision: number; entries: UserModelEntry[]; systemAvailable: boolean; error?: string;
  catalogLoading?: boolean; catalogError?: string; providerNames?: Record<string, string>;
  modelDetails?: Record<string, UserModelDetails>;
  configuredModels?: import('./user-model-catalog-types').ListedModel[];
  canImportAttributes?: boolean;
  customModelAttributes?: Record<string, AgentModelAttributes>;
  plans?: { loading: boolean; failed: boolean; catalog?: UserModelPlans };
}
export type UserModelWriteLock = <T>(run: () => Promise<T>) => Promise<T>;
