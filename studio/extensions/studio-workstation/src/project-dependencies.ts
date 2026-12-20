import type { ProjectCapabilities, ProjectCapabilityIssue } from '@steamharness/project-manifest';

export interface ProjectCopy { key: string; uri: string; name: string }
export interface ProjectBinding {
  id: string;
  caller: ProjectCopy;
  alias: string;
  target: ProjectCopy;
  grant: ProjectCapabilities;
}

export interface DependencyCopy {
  key: string;
  name: string;
  directory: string;
  version?: string;
  store?: boolean;
}
export interface DependencyRow {
  alias: string;
  required?: ProjectCapabilities;
  status: 'unbound' | 'bound' | 'review' | 'incompatible' | 'unavailable' | 'removed';
  target?: DependencyCopy;
  changes?: ProjectCapabilityIssue[];
  history: string[];
  candidates: { key: string; issues: ProjectCapabilityIssue[] }[];
}
export interface DependencyState {
  revision: string;
  callers: (DependencyCopy & { dependencies: DependencyRow[] })[];
  providers: DependencyCopy[];
}
export type DependencyEdit = { revision: string; caller: string; alias: string } &
  ({ action: 'bind'; target: string } | { action: 'revoke' } | { action:'history'; entryId:string; enabled:boolean });

export interface DependencyManager {
  snapshot(): Promise<DependencyState>;
  edit(input: DependencyEdit, active: () => boolean): Promise<boolean>;
}
