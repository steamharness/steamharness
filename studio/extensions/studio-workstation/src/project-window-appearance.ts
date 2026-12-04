import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
import type { RecentMetadata } from './projects';
import type { Project } from './workflow-types';

/** Display metadata only. Keep the inspected manifest and the runtime identity intact. */
export function projectWindowAppearance(project: Project, local?: RecentMetadata, listing?: { name: string; avatarUrl: string }) {
  const primary = project.entries.find(entry => entry.entryId === project.defaultEntry);
  const metadata = local?.projectId === project.id ? local : undefined;
  const avatarUrl = listing?.avatarUrl ?? metadata?.avatarUrl ?? projectAvatarDataUrl(project.aggregateProjectCard ?? primary?.projectCard, primary?.type ?? project.projectType);
  return {
    projectId: project.id,
    name: listing?.name ?? project.aggregateName,
    avatarUrl,
    published: !!listing,
    distribution: metadata?.distribution ?? project.distribution,
  };
}

export type WindowAppearance = ReturnType<typeof projectWindowAppearance>;
export function entryAvatar(project: Project, appearance: WindowAppearance): string {
  return project.projectCard ? projectAvatarDataUrl(project.projectCard, project.projectType) : appearance.avatarUrl;
}
