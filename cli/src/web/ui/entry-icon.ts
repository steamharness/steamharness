import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
import type { Project, ProjectKind } from '../workflow-types';
import type { ResourceCard } from '../resource-cards';
import { hostedAppearance } from './studio-project-appearance';

/** Resolve against the target, never the entry which authored the message. */
export function entryIconSource(kind: ProjectKind, project?: Project, entryId = project?.entryId): string {
  const appearance = project && hostedAppearance(project.id);
  const entries = appearance?.catalog?.entries ?? project?.entries;
  const entry = entries?.find(item => item.entryId === entryId && item.type === kind);
  const card = entry?.projectCard ?? (project?.entryId === entryId && project?.projectType === kind ? project.projectCard : undefined);
  if (card) return projectAvatarDataUrl(card, kind);
  const primary = entries?.find(item => item.entryId === (appearance?.catalog?.defaultEntry ?? project?.defaultEntry));
  // Studio also supplies generated default avatars. Do not use a default Bot
  // glyph for a sibling board or run when there is no custom project artwork.
  if (appearance && appearance.avatarUrl !== projectAvatarDataUrl(undefined, primary?.type ?? project?.projectType)) {
    return appearance.avatarUrl;
  }
  return projectAvatarDataUrl(project?.aggregateProjectCard ?? primary?.projectCard, kind);
}

export function resourceIconSource(card: ResourceCard, owner?: Project): string | undefined {
  if (card.kind === 'file' || card.kind === 'browser') return;
  const project = !card.dependency && card.target.source === 'local' && card.target.projectId === owner?.id ? owner : undefined;
  const kind = card.kind === 'run' ? 'workflow' : card.kind === 'project'
    ? project?.entries?.find(item => item.entryId === card.target.entryId)?.type : card.kind;
  return kind && entryIconSource(kind, project, card.target.entryId);
}

export function setEntryIcon(container: HTMLElement, src: string): void {
  let image = container.querySelector<HTMLImageElement>(':scope > .entry-title-icon');
  if (!image) {
    image = document.createElement('img');
    image.className = 'entry-title-icon';
    image.alt = '';
    image.draggable = false;
    container.prepend(image);
  }
  if (image.getAttribute('src') !== src) image.src = src;
}
