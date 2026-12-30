import * as vscode from 'vscode';
import { t } from './localization';
import type { AgentModelAttributes, ConfiguredAgentModel, UnavailableSystemModel } from './user-model-types';

export const USER_PERMISSION_SETTING = 'studio.agent.permissionPolicy';
export interface StudioUserSettings {
  readonly agent: {
    readonly permissionPolicy: 'read-only' | 'workspace' | 'auto';
    readonly models?: readonly ConfiguredAgentModel[];
    readonly modelAttributes?: Readonly<Record<string, AgentModelAttributes>>;
    readonly unavailableSystemModels?: readonly UnavailableSystemModel[];
  };
}

/** Read user scope explicitly: a project's settings must never override this preference. */
export function readUserSettings(
  models?: readonly ConfiguredAgentModel[],
  modelAttributes?: Record<string, AgentModelAttributes>,
  unavailableSystemModels?: readonly UnavailableSystemModel[],
): StudioUserSettings {
  const inspected = vscode.workspace.getConfiguration().inspect<string>(USER_PERMISSION_SETTING);
  const value = inspected?.globalValue ?? inspected?.defaultValue ?? 'auto';
  if (value !== 'read-only' && value !== 'workspace' && value !== 'auto') {
    throw new Error(t('Choose a valid user permission policy in Studio settings.'));
  }
  return { agent: { permissionPolicy: value, ...(models === undefined ? {} : { models: structuredClone(models) }),
    ...(modelAttributes === undefined ? {} : { modelAttributes: structuredClone(modelAttributes) }),
    ...(unavailableSystemModels?.length ? { unavailableSystemModels: structuredClone(unavailableSystemModels) } : {}) } };
}
