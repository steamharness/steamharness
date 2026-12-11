import { normalizeProjectCardMetadata, type ProjectCardMetadata } from './index';
import { projectAvatarDataUrl } from './avatar';
import type { ProjectKind } from '../project-types/index';

/** The host supplies a listing only after matching the project identity. */
export interface ProjectListingPresentation {
  title: string;
  projectCard: ProjectCardMetadata;
  avatarUrl?: string;
  backgroundUrl?: string;
  backgroundColor?: string;
}

export function projectPresentation(name: string, card: Partial<ProjectCardMetadata> | undefined, kind: ProjectKind, listing?: ProjectListingPresentation) {
  const projectCard = normalizeProjectCardMetadata(listing?.projectCard ?? card, kind);
  return {
    name: listing?.title.trim() || name,
    projectCard,
    avatarUrl: listing?.avatarUrl || projectAvatarDataUrl(projectCard, kind),
    backgroundUrl: listing?.backgroundUrl,
    backgroundColor: listing?.backgroundColor,
    listed: !!listing,
  };
}
