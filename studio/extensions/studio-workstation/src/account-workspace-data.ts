import type { ImportedProject, RecentProject } from './projects';
import type { ProjectBinding } from './project-dependencies';

export interface ProjectHistory { recent: RecentProject[]; imported: ImportedProject[] }

export interface RemoteLibraryProject {
  id: string;
  name: string;
  link: string;
  entryTypes: string[];
  entries?: { entryId: string; type: string }[];
}

export interface AccountWorkspace {
  readonly owner: string;
  readonly runs: string;
  readonly schedules: string;
  readHistory(): ProjectHistory;
  updateHistory(edit: (history: ProjectHistory) => ProjectHistory): boolean;
  readDependencies(): { history: ProjectHistory; bindings: ProjectBinding[]; revision: string };
  updateDependencies(revision: string, edit: (history: ProjectHistory, bindings: ProjectBinding[]) => ProjectBinding[]): boolean;
  readRemoteProjects(): RemoteLibraryProject[];
  updateRemoteProjects(edit: (projects: RemoteLibraryProject[]) => RemoteLibraryProject[]): void;
  prepare(): void;
}

export const isWorkspaceOwner = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
