import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
import type { ListingStatus } from '@steamharness/project-info/details';
import type { RecentMetadata } from './projects';
import type { Project } from './workflow-types';

/** Display metadata only. Keep the inspected manifest and the runtime identity intact. */
export function projectWindowAppearance(project: Project, local?: RecentMetadata, listing?: { name: string; avatarUrl: string; developerName?: string }, listingStatus?: ListingStatus, storeImported = false) {
  const primary = project.entries.find(entry => entry.entryId === project.defaultEntry);
  const metadata = local?.projectId === project.id ? local : undefined;
  const avatarUrl = listing?.avatarUrl ?? metadata?.avatarUrl ?? projectAvatarDataUrl(project.aggregateProjectCard ?? primary?.projectCard, primary?.type ?? project.projectType);
  return {
    projectId: project.id,
    name: listing?.name ?? project.aggregateName,
    developerName: listing?.developerName,
    avatarUrl,
    published: !!listing,
    listingStatus, storeImported: storeImported && metadata?.version === project.manifest?.version,
    distribution: metadata?.distribution ?? project.distribution,
  };
}

/** Only send the visible declaration, never entry paths, configuration or runtime bindings. */
export function projectEntryCatalog(project: Project, projects: readonly Project[]) {
  const names = new Map(projects.filter(item => item.uri === project.uri && item.id === project.id).map(item => [item.entryId, item.name]));
  return { defaultEntry: project.defaultEntry, entries: project.entries.map(entry => ({
    entryId: entry.entryId, name: names.get(entry.entryId) ?? entry.name, type: entry.type, projectCard: entry.projectCard,
  })) };
}

export type WindowAppearance = ReturnType<typeof projectWindowAppearance> & { catalog?: ReturnType<typeof projectEntryCatalog> };
export function entryAvatar(project: Project, appearance: WindowAppearance): string {
  return project.projectCard ? projectAvatarDataUrl(project.projectCard, project.projectType) : appearance.avatarUrl;
}
