import type { ConversationSession } from '../workflow-types';
import { t } from '../localization';
import { iconHtml } from './ui';

type Worktree = NonNullable<ConversationSession['gitWorktree']>;

function worktreeId(tree: Worktree) {
  return 'id' in tree ? tree.id : tree.branch.replace(/^steamharness\//, '');
}

export function worktreeFolderName(tree: Worktree) {
  const name = tree.source.split(/[\\/]/).filter(Boolean).at(-1) || tree.source;
  return `${name} (${worktreeId(tree)})`;
}

/** The start ref and commit are a snapshot. A later checkout must not rewrite this notice. */
export class ConversationFolderNotice {
  readonly element = document.createElement('div');
  private key?: string;

  update(transcript: HTMLElement, session: ConversationSession) {
    const directory = session.messages.length ? session.workdir : undefined;
    if (!directory) { this.element.remove(); return; }
    const tree = session.gitWorktree;
    const key = JSON.stringify([directory, tree]);
    if (this.key !== key) {
      this.key = key;
      this.element.className = 'conversation-opened-folder';
      this.element.innerHTML = iconHtml(tree ? 'worktree' : 'folder');
      if (tree) {
        const list = document.createElement('dl');
        list.className = 'conversation-worktree';
        const field = (label: string, value: string) => {
          const term = document.createElement('dt'), detail = document.createElement('dd');
          term.textContent = label;
          detail.dir = 'auto';
          detail.textContent = value;
          list.append(term, detail);
        };
        field(t('Working folder'), directory);
        field(t('Original folder'), tree.source);
        if (tree.baseRef) field(t('Starting branch'), tree.baseRef.replace(/^refs\/(heads|remotes)\//, ''));
        if ('id' in tree) field(t('Initial state'), t('Detached HEAD (no branch created)'));
        else field(t('Worktree branch'), tree.branch);
        field(t('Worktree ID'), worktreeId(tree));
        if (tree.baseCommit) field(t('Starting commit'), tree.baseCommit);
        this.element.append(list);
      } else {
        const label = document.createElement('span');
        label.textContent = t('Opened folder: {0}', directory);
        this.element.append(label);
      }
    }
    if (transcript.firstElementChild !== this.element) transcript.prepend(this.element);
  }
}
