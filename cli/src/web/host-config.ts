import { parseWebAppBindings, type WebAppBinding } from "./web-app-preview";
import path from 'node:path';
import { PROJECT_UUID_PATTERN } from '@steamharness/project-manifest';
import { parseUserSettings, type UserSettings, type PlatformConnections, type BotCredentialUseOperation } from 'steamharness';
import * as core from 'steamharness';
import type { WebConnection } from './runtime';
import type { Project } from './workflow-types';

export interface WebHostConfiguration {
  webApps?: Record<string, WebAppBinding>;
  connection?: WebConnection;
  systemAiConnection?: PlatformConnections['ai'];
  platform?: boolean;
  surface: 'editor' | 'assistant';
  assistant?: NonNullable<Project['assistant']>;
  assistantProjectDir?: string;
  resourceProjects?: string[];
  userSettings?: UserSettings;
  folderBot?: FolderBotHost;
  /** Native local Studio only. Configured through the private host pipe. */
  localBotArtifacts?: true;
  localBotArtifactLabel?: string;
  localBotCredentials?: true;
  /** Per-workbench lease, supplied over stdio and never sent to the preview page. */
  botCredentialPreviewKey?: string;
  backgroundBotCredentials?: true;
  localBotCredentialStructured?: true;
  localBotCredentialUse?: true;
  botCredentialUseOperations?: readonly BotCredentialUseOperation[];
  botCredentialScopedOperations?: readonly BotCredentialUseOperation[];
  localBotCredentialConversationApproval?: true;
  localBotCredentialPermissionPolicy?: true;
  workflowScheduleKey?: string;
}

export interface FolderBotHost {
  id: string;
  projectId: string;
  directory: string;
  background: boolean;
  permissionCeiling?: UserSettings['agent']['permissionPolicy'];
  profileRecord?: string;
}

function parseFolderBot(value: unknown): FolderBotHost {
  const item = value as Partial<FolderBotHost> | undefined;
  const uuid = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
  if (!item || !uuid(item.id) || !uuid(item.projectId) || typeof item.directory !== 'string' || !path.isAbsolute(item.directory) ||
    typeof item.background !== 'boolean' || (item.background ? !['read-only', 'workspace', 'auto'].includes(item.permissionCeiling ?? '') : item.permissionCeiling !== undefined)) {
    throw new Error('Invalid local folder Bot host.');
  }
  if (item.profileRecord !== undefined && (typeof item.profileRecord !== 'string' || !path.isAbsolute(item.profileRecord)
    || item.profileRecord.includes('\0') || path.basename(item.profileRecord) !== `${item.id}.json`)) throw new Error('Invalid local Bot profile record.');
  return { id: item.id, projectId: item.projectId, directory: item.directory, background: item.background, permissionCeiling: item.permissionCeiling, profileRecord: item.profileRecord };
}

export function parseHostResourceProjects(value: unknown): string[] {
  if (value === undefined) { return []; }
  if (!Array.isArray(value) || value.length > 100 || value.some(directory => typeof directory !== 'string' || !path.isAbsolute(directory))) { throw new Error('Invalid host resource projects.'); }
  return [...new Set(value)] as string[];
}


export function parseHostConnection(value: unknown, options: { allowAi?: boolean } = {}): WebConnection | undefined {
  if (value === null || value === undefined) { return; }
  const connection = value as Partial<WebConnection>;
  if (typeof connection.serverUrl !== 'string' || typeof connection.accessToken !== 'string' || !connection.accessToken || connection.accessToken.length > 16_384) { throw new Error('Invalid host login.'); }
  const url = new URL(connection.serverUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) { throw new Error('Invalid host server URL.'); }
  if (options.allowAi !== true && (connection.aiServerUrl !== undefined || connection.aiAccessToken !== undefined)) { throw new Error('AI connection requires the assistant surface.'); }
  const aiServerUrl = connection.aiServerUrl === undefined ? undefined : normalizeHostUrl(connection.aiServerUrl, 'AI server');
  if (connection.aiAccessToken !== undefined && (typeof connection.aiAccessToken !== 'string' || !connection.aiAccessToken || connection.aiAccessToken.length > 16_384)) { throw new Error('Invalid host AI login.'); }
  if ((aiServerUrl === undefined) !== (connection.aiAccessToken === undefined)) { throw new Error('AI server URL and token must be configured together.'); }
  return { serverUrl: url.toString().replace(/\/+$/, ''), accessToken: connection.accessToken,
    ...(aiServerUrl === undefined ? {} : { aiServerUrl, aiAccessToken: connection.aiAccessToken }) };
}

/** Optional AI authentication is separate so older project CLIs can ignore it. */
export function parseHostAuthentication(message: { connection?: unknown; systemAiConnection?: unknown }): PlatformConnections {
  const connection = parseHostConnection(message.connection, { allowAi: true });
  if (message.systemAiConnection !== undefined && connection?.aiServerUrl) { throw new Error('Duplicate host AI connection.'); }
  const ai = parseHostConnection(message.systemAiConnection);
  return {
    project: connection && { serverUrl: connection.serverUrl, accessToken: connection.accessToken },
    ai: ai ?? (connection?.aiServerUrl && connection.aiAccessToken ? { serverUrl: connection.aiServerUrl, accessToken: connection.aiAccessToken } : undefined),
  };
}

function normalizeHostUrl(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) { throw new Error(`Invalid host ${label} URL.`); }
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) { throw new Error(`Invalid host ${label} URL.`); }
  return url.toString().replace(/\/+$/, '');
}

export function parseHostConfiguration(value: unknown): WebHostConfiguration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) { throw new Error('Invalid web host configuration.'); }
  const configuration = value as Record<string, any>;
  if (configuration.type !== 'configure' || !['editor', 'assistant'].includes(configuration.surface)) { throw new Error('Invalid web host configuration.'); }
  const assistant = configuration.assistant as WebHostConfiguration['assistant'];
  if (assistant && (typeof assistant.workdir !== 'string' || !path.isAbsolute(assistant.workdir) || !Array.isArray(assistant.roots) || !assistant.roots.length || assistant.roots.length > 100
    || (assistant.standalone !== undefined && typeof assistant.standalone !== 'boolean')
    || assistant.roots.some(root => typeof root.uri !== 'string' || typeof root.name !== 'string' || typeof root.folderPath !== 'string' || !path.isAbsolute(root.folderPath))
    || !assistant.roots.some(root => root.folderPath === assistant.workdir))) { throw new Error('Invalid assistant workspace.'); }
  const assistantProjectDir = configuration.assistantProjectDir;
  if (configuration.surface === 'assistant' && (!assistant || typeof assistantProjectDir !== 'string' || !path.isAbsolute(assistantProjectDir))) {
    throw new Error('A dedicated assistant project and its workspace are required.');
  }
  if (configuration.surface !== 'assistant' && (assistant || assistantProjectDir !== undefined)) { throw new Error('steamharness assistant configuration requires the assistant surface.'); }
  if (assistant?.storageScope !== undefined && (assistant.storageScope !== 'managed-project'
    || assistant.standalone !== true || assistant.roots.length !== 1 || !PROJECT_UUID_PATTERN.test(path.basename(assistant.workdir))
    || !/^[a-f0-9]{24}(?:[\\/]project)?$/.test(path.relative(path.join(assistant.workdir, 'builds'), String(assistantProjectDir))))) {
    throw new Error('Invalid managed project storage scope.');
  }
  const folderBot = configuration.folderBot === undefined ? undefined : parseFolderBot(configuration.folderBot);
  if (folderBot && configuration.surface !== 'editor') throw new Error('A local folder Bot requires the editor host.');
  const backgroundBotCredentials = configuration.backgroundBotCredentials === true && configuration.surface === 'editor' && folderBot?.background !== false;
  const localBotCredentials = !backgroundBotCredentials && configuration.localBotCredentials === true && !folderBot?.background;
  const credentialOperations = core.BOT_CREDENTIAL_HOST_USE_VERSION === 1 ? core.parseBotCredentialUseOperations(configuration.botCredentialUseOperations) : undefined;
  const scopedOperations = core.BOT_CREDENTIAL_HOST_SCOPES_VERSION === 1 ? core.parseBotCredentialUseOperations(configuration.botCredentialScopedOperations) : undefined;
  const connections = parseHostAuthentication(configuration);
  return { ...(configuration.webApps === undefined ? {} : { webApps: parseWebAppBindings(configuration.webApps) }), surface: configuration.surface, assistant, assistantProjectDir,
    ...(configuration.userSettings === undefined ? {} : { userSettings: parseUserSettings(configuration.userSettings) }),
    ...(configuration.localBotArtifacts === true && !folderBot?.background ? { localBotArtifacts: true as const,
      localBotArtifactLabel: typeof configuration.localBotArtifactLabel === 'string' ? configuration.localBotArtifactLabel.trim().slice(0, 160) : undefined } : {}),
    ...(backgroundBotCredentials && { backgroundBotCredentials: true as const }),
    ...(localBotCredentials && { localBotCredentials: true as const }),
    ...(localBotCredentials && typeof configuration.botCredentialPreviewKey === 'string' && /^[a-f\d]{64}$/.test(configuration.botCredentialPreviewKey)
      && { botCredentialPreviewKey: configuration.botCredentialPreviewKey }),
    ...(localBotCredentials || backgroundBotCredentials ? {
      ...(configuration.localBotCredentialStructured === true && { localBotCredentialStructured: true as const }),
      ...(configuration.localBotCredentialStructured === true && configuration.localBotCredentialUse === true && { localBotCredentialUse: true as const,
        ...(credentialOperations?.length && { botCredentialUseOperations: credentialOperations }),
        ...(scopedOperations?.length && { botCredentialScopedOperations: scopedOperations }),
        ...(configuration.localBotCredentialConversationApproval === true && { localBotCredentialConversationApproval: true as const }),
        ...(configuration.localBotCredentialPermissionPolicy === true && { localBotCredentialPermissionPolicy: true as const }) }) } : {}),
    ...(configuration.surface === 'editor' && !folderBot && typeof configuration.workflowScheduleKey === 'string' && /^[a-f0-9]{64}$/u.test(configuration.workflowScheduleKey)
      ? { workflowScheduleKey: configuration.workflowScheduleKey } : {}),
    connection: connections.project, systemAiConnection: connections.ai, platform: configuration.platform === true, folderBot,
    ...(configuration.resourceProjects === undefined ? {} : { resourceProjects: parseHostResourceProjects(configuration.resourceProjects) }) };
}
