import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
import { edition, publishedBadge } from '@steamharness/project-info/details';
import type { Project } from '../workflow-types';

interface WindowAppearance {
  projectId: string;
  name: string;
  avatarUrl: string;
  published: boolean;
  distribution?: 'source' | 'release' | 'download';
}

let appearance: WindowAppearance | undefined;
export const hostedAppearance = (id: string | undefined): WindowAppearance | undefined => appearance?.projectId === id ? appearance : undefined;

export type AvatarProject = Pick<Project, 'projectType' | 'projectCard' | 'aggregateProjectCard'> & Partial<Pick<Project, 'id' | 'entries' | 'defaultEntry'>>;

export function aggregateAvatar(project: AvatarProject): string {
  const primary = project.entries?.find(entry => entry.entryId === project.defaultEntry);
  return hostedAppearance(project.id)?.avatarUrl ?? projectAvatarDataUrl(project.aggregateProjectCard ?? primary?.projectCard, primary?.type ?? project.projectType);
}

export function windowEntryName(project: Project): string {
  return project.entryId === project.defaultEntry && project.name === project.aggregateName ? hostedAppearance(project.id)?.name ?? project.name : project.name;
}

function isAppearance(value: unknown): value is WindowAppearance {
  if (!value || typeof value !== 'object') return false;
  const view = value as Partial<WindowAppearance>;
  return typeof view.projectId === 'string' && typeof view.name === 'string' && typeof view.published === 'boolean'
    && typeof view.avatarUrl === 'string' && view.avatarUrl.length <= 7 * 1024 * 1024
    && /^data:image\/(?:svg\+xml,|(?:png|jpeg|webp);base64,)/i.test(view.avatarUrl)
    && (view.distribution === undefined || ['source', 'release', 'download'].includes(view.distribution));
}

/** Also bundled as a small, standalone adapter for already-installed project CLIs. */
export function bindStudioProjectAppearance(legacy = false) {
  if (window.parent === window) return;
  let project: Project | undefined;
  const label = (en: string, zh: string) => document.documentElement.lang.toLowerCase().startsWith('zh') ? zh : en;
  const selector = '#project-info img, .message-avatar.project-avatar img, .lp-detail-mark img, .lp-detail-entries [data-entry-id] img, .entry-window-row img';
  const paint = (image: HTMLImageElement, view: WindowAppearance) => {
    if (!project) return;
    const row = image.closest<HTMLElement>('[data-entry-id]');
    const entryId = row?.dataset.entryId ?? project.entryId;
    const entry = project.entries.find(item => item.entryId === entryId);
    const card = entry?.projectCard ?? (entryId === project.entryId ? project.projectCard : undefined);
    const src = !image.closest('.lp-detail-mark') && card ? projectAvatarDataUrl(card, entry?.type ?? project.projectType) : view.avatarUrl;
    if (image.getAttribute('src') !== src) image.src = src;
  };
  const details = (page: Element, view: WindowAppearance) => {
    const title = page.querySelector('.lp-detail-title');
    if (title && title.textContent !== view.name) title.textContent = view.name;
    const identity = page.querySelector('.lp-detail-identity');
    const badge = identity?.querySelector('.lp-published-badge');
    if (view.published && identity && !badge) identity.prepend(publishedBadge(document, label));
    if (!view.published) badge?.remove();
    const format = page.querySelector(':scope > .lp-detail-facts > div:first-child dd');
    if (format && view.distribution) format.textContent = edition({ kind: 'folder', uri: '', name: view.name, distribution: view.distribution }, label);
  };
  const refresh = () => {
    const view = project && hostedAppearance(project.id);
    if (!project || !view) return;
    for (const image of document.querySelectorAll<HTMLImageElement>(selector)) paint(image, view);
    for (const page of document.querySelectorAll('.lp-project-details')) details(page, view);
    const name = document.querySelector('#project-name');
    if (name && !project.assistant) name.textContent = windowEntryName(project);
  };
  // A legacy CLI generates its image as it creates each history row or opens the dialog.
  // Capture only image loads on project identity elements, including lazy-mounted rows.
  if (legacy) document.addEventListener('load', event => {
    const image = event.target, view = project && hostedAppearance(project.id);
    if (!view || !(image instanceof HTMLImageElement) || !image.matches(selector)) return;
    paint(image, view);
    const page = image.closest('.lp-detail-mark')?.closest('.lp-project-details');
    if (page) details(page, view);
  }, true);
  addEventListener('message', event => {
    if (event.source === window.parent && event.data?.type === 'workflow-host' && isAppearance(event.data.projectAppearance)) {
      if (project && event.data.projectAppearance.projectId !== project.id) return;
      appearance = event.data.projectAppearance;
      refresh();
    } else if (event.source === null && event.data?.type === 'state' && Array.isArray(event.data.project?.entries)) {
      const first = project?.id !== event.data.project.id || project?.entryId !== event.data.project.entryId;
      project = event.data.project;
      if (first) queueMicrotask(refresh);
    }
  });
}
