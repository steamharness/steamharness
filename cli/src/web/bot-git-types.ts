export interface GitFolderStatus { id: string; branch: string; dirty: boolean }
export interface GitBranch { ref: string; name: string; commit: string }
export interface GitRepository {
  id: string; branch?: string; head?: string; dirty: boolean; branches: GitBranch[];
  changed: number; upstream?: string; ahead: number; behind: number;
}
/** Only an exact server-listed ref can be used. No client-selected target paths or revision expressions. */
export interface GitStart { repository: string; ref: string; commit: string; local?: boolean }

/** An immediate switch is bound to both the displayed HEAD and the requested ref. */
export type GitBranchSwitch = Omit<GitStart, 'local'> & Pick<GitRepository, 'branch' | 'head'>;

export interface GitHunk { oldStart: number; newStart: number; lines: string[] }
export interface GitFileChange {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  additions: number;
  deletions: number;
  note?: 'binary' | 'protected' | 'limit' | 'mode' | 'empty' | 'unchanged';
  /** Opaque read handle for a single file from a live workspace snapshot. */
  fileId?: string;
  hunks?: GitHunk[];
}
export interface GitReview { files: GitFileChange[]; truncated?: true }

export type GitAction = 'fetch' | 'pull' | 'push' | 'sync' | 'publish';
export interface GitWorkspace {
  repository: GitRepository;
  review: GitReview;
  ticket?: string;
  actions: GitAction[];
  target?: string;
  incoming: string[];
  outgoing: string[];
}
export interface GitCommand { ticket: string; action: GitAction; confirmed?: true }
