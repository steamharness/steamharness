import type { SidebarItem } from './project-sidebar-types';

export type SettingsTarget = 'user' | 'workspace';

export interface PreviewExtension {
  extensionId: string;
  title: string;
  formats: string[];
  installed?: string;
  loadedVersion?: string;
  updateAvailable?: boolean;
  version?: string;
  releaseId?: string;
  capability?: string;
  entryId?: string;
  size?: number;
  blocked?: string;
}
export interface PreviewExtensionState { items: PreviewExtension[]; error?: string; notice?: string }

export interface SettingsStudioUpdate {
  action?: { id: 'check' | 'download' | 'apply' | 'restart'; label: string };
  status?: string;
  progress?: number | null;
}

export type BillingSection = 'overview' | 'plans' | 'orders';

export interface SettingsOpenOptions {
  /** One-shot navigation from the host, never restored from saved webview state. */
  reveal?: BillingSection;
  section?: string;
  query?: string;
  target?: SettingsTarget;
}

export interface SettingsViewState extends SettingsOpenOptions {
  scroll?: number;
}

export interface SettingItem {
  key: string;
  section: 'general' | 'editor' | 'permissions' | 'notifications';
  group: string;
  label: string;
  description: string;
  type: 'boolean' | 'number' | 'string' | 'select' | 'radio';
  options?: { value: string; label: string; description?: string }[];
  minimum?: number;
  maximum?: number;
  integer?: boolean;
}

export interface SettingState extends SettingItem {
  value: string | number | boolean;
  configured: boolean;
  overridden: boolean;
}

export interface SettingsProvider {
  id: string;
  title: string;
  icon?: string;
}

export interface StudioProductInfo {
  studioVersion?: string;
  logo?: string;
}

export interface StudioRuntimeVersions {
  coreVersion?: string;
  cliVersion?: string;
}

export interface ProjectGrant {
  id: string;
  name: string;
  directory: string;
  capability: 'account' | 'system' | 'custom' | 'background';
  temporary: boolean;
}

export interface SettingsState extends StudioRuntimeVersions {
  archiveAvailable?: boolean;
  projectGrantsAvailable?: boolean;
  target: SettingsTarget;
  workspaceAvailable: boolean;
  items: SettingState[];
  language: string;
  languagePreference: string;
  studioVersion?: string;
  studioLogo?: string;
  vscodeVersion: string;
  providers: SettingsProvider[];
  remoteAccess?: boolean;
  projectDependencies?: boolean;
  sidebar?: { items: SidebarItem[]; canAdd: boolean };
  nodeRuntime?: { source?: 'bundled' | 'local' | 'host'; version?: string; path?: string; error?: string };
  desktopNotificationStatus?: {
    platform: 'macos' | 'windows' | 'linux';
    appName: string;
    permission: 'granted' | 'denied' | 'not-determined' | 'unknown' | 'unsupported';
  };
}
