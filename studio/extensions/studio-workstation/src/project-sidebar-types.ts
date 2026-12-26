import type { WebAppBinding } from './web-app-types';

export type SidebarProjectType = 'bot' | 'kanban' | 'workflow';
export interface FolderBotWorkspace {
  uri: string;
  kind: 'workspace';
  managed: true;
  projectType: 'bot';
  path: string;
  name: string;
  description: string;
  projectId?: string;
  avatarUrl?: string;
  /** Display only. Never substitute the source entry for the managed workspace's membership or runtime ID. */
  botSource?: { name: string; entryName: string; entryAvatarUrl?: string; sameDirectory?: true };
  artwork?: { accentColor: string };
}

export type ReadFolderBotIdentity = (uri: string, projectId: string, entryId: string) =>
  Promise<(Pick<FolderBotWorkspace, 'avatarUrl' | 'botSource'> & { accentColor?: string }) | undefined>;

export interface SidebarProjectEntry {
  directory: string;
  projectId: string;
  entryId: string;
  title: string;
  localizedNames?: Record<string, string>;
  type: SidebarProjectType;
  defaultEntry?: boolean;
  folderContext?: boolean;
}

export interface SidebarItem {
  id: string;
  title: string;
  type: SidebarProjectType;
  directory?: string;
  builtin: boolean;
  visible: boolean;
}

export type SidebarEdit = { action: 'add' } | { action: 'up' | 'down' | 'toggle' | 'remove'; id: string };

export type HostedSidebarState = { binding: WebAppBinding } | { message: string; action?: { label: string; run(): unknown } };
export interface HostedSidebarProject {
  id: string;
  viewId: string;
  title: string;
  directory: string;
  projectId: string;
  entryId: string;
  hostNotifications?: boolean;
  standalone?: boolean;
  resolveProjectLink?(link: string): Promise<HostedProjectLink | undefined>;
  getState(): HostedSidebarState;
  onDidChange(listener: () => void): { dispose(): unknown };
}
export interface HostedProjectLink { uri: string; conversationId: string; managed?: boolean }

export interface HostedSidebarPreview { url: string; nonce: string; microphone: boolean; close(): Promise<void> }
export interface HostedLaunchpadTarget { id: string; route: string; title?: string; titlebarOverlay?: boolean; hostHistory?: boolean }
export type OpenHostedSidebar = (project: HostedSidebarProject, binding: WebAppBinding, signal: AbortSignal) => Promise<HostedSidebarPreview>;
