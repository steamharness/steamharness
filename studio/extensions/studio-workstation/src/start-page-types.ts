import type { RecentProject } from './projects';
import type { FolderBotWorkspace } from './project-sidebar-types';
import type { StartRecommendationsState } from './start-page-recommendations-types';

export interface StartTemplate {
  id: string;
  projectType: 'workflow' | 'bot' | 'kanban';
  kind: 'starter' | 'example';
  name: string;
  description: string;
}
export interface CreatedProject {
  id: string; name: string; directory: string; projectType: StartTemplate['projectType']; entryFile: string;
  idAllocationError?: string;
}
export interface ProjectCreationInput {
  templateId: string; name: string; parentDirectory: string;
  dependencyMode?: 'studio' | 'fixed' | 'npm';
}
export type ProjectCreationDialogResult = ProjectCreationInput;
export interface ProjectCreationDialog {
  templates: StartTemplate[];
  labels: Record<string, string>;
  parentDirectory: string;
  templateId?: string;
  projectType?: string;
}
export interface StartProjectEntry {
  entryId: string;
  name: string;
  projectType: string;
  avatarUrl?: string;
  available: boolean;
}
export interface StartProject {
  storeUpdate?: string;
  storeImported?: boolean;
  uri: string;
  projectId?: string;
  distribution: 'source' | 'release' | 'download';
  defaultEntry: string;
  name: string;
  description?: string;
  version?: string;
  projectType: string;
  folderPath: string;
  avatarUrl: string;
  entries: StartProjectEntry[];
}
export interface PendingProjectSetup extends CreatedProject {
  /** When present, id is the setup key and projectId is the manifest ID, which can be empty. */
  projectId?: string;
  status: 'failed' | 'cancelled'; error?: string; installOnOpen?: boolean;
  stage?: 'dependencies' | 'validation' | 'registration';
  dependenciesInstalled?: boolean;
  registration?: ProjectRegistrationTarget;
}
export interface ProjectRegistrationTarget { serverUrl: string; userId?: string }
export interface StudioStartState {
  version: 1;
  platform?: boolean;
  workspaceOwner?: string;
  workspaceRestoring?: boolean;
  labels: Record<string, string>;
  hasWorkspace: boolean;
  workspaceFolders: Array<{ uri: string; name: string; path: string } | FolderBotWorkspace>;
  projects: StartProject[];
  recommendations?: StartRecommendationsState;
  recent: Array<RecentProject & { current: boolean }>;
  pending: Array<Pick<PendingProjectSetup, 'id' | 'name' | 'directory' | 'status' | 'stage' | 'error' | 'dependenciesInstalled'> & { uri: string }>;
  busy: boolean;
  installing?: string;
  canCreate: boolean;
}
