import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
import { edition, listingLabel, projectPurpose, renderProjectEntryList, type ListingStatus } from '@steamharness/project-info/details';
import type { Project } from '../workflow-types';

type Entry = Pick<Project['entries'][number], 'entryId' | 'name' | 'type' | 'projectCard'>;
interface EntryCatalog { defaultEntry: string; entries: Entry[] }
interface WindowAppearance {
  projectId: string;
  name: string;
  avatarUrl: string;
  published: boolean;
  developerName?: string | null;
  storeImported?: boolean;
  listingStatus?: ListingStatus;
  distribution?: 'source' | 'release' | 'download';
  catalog?: EntryCatalog;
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
    && (view.storeImported === undefined || typeof view.storeImported === 'boolean')
    && (view.catalog === undefined || (!!view.catalog && Array.isArray(view.catalog.entries) && view.catalog.entries.every(entry => entry &&
      typeof entry.entryId === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(entry.entryId) && typeof entry.name === 'string'
      && ['bot', 'workflow', 'kanban'].includes(entry.type)) && view.catalog.entries.some(entry => entry.entryId === view.catalog!.defaultEntry)))
    && (view.listingStatus === undefined || ['listed', 'unlisted', 'unknown'].includes(view.listingStatus))
    && (view.distribution === undefined || ['source', 'release', 'download'].includes(view.distribution));
}

/** Keep newly opened details and already-mounted legacy dialogs in sync with the host. */
export function updateStoreDeveloper(page: Element, view: WindowAppearance, label: (en: string, zh: string) => string) {
  const facts = page.querySelector(':scope > .lp-detail-facts');
  const listing = facts?.querySelector('.lp-detail-listing');
  let field = facts?.querySelector<HTMLElement>('.lp-detail-developer');
  if (!view.published || !listing) { field?.parentElement?.remove(); return; }
  if (!field) {
    const row = document.createElement('div');
    const term = document.createElement('dt');
    term.textContent = label('Developer', '开发者');
    field = document.createElement('dd');
    field.className = 'lp-detail-developer';
    field.dir = 'auto';
    row.append(term, field);
    listing.parentElement?.after(row);
  }
  const name = view.developerName;
  field.textContent = typeof name === 'string' && name.length <= 240 && name.trim() && !/[@\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(name)
    ? name.trim() : label('Not provided', '未提供');
}

/** Also bundled as a small, standalone adapter for already-installed project CLIs. */
export function bindStudioProjectAppearance(legacy = false) {
  if (window.parent === window) return;
  let project: Project | undefined;
  let windows: { projectId: string; defaultEntry: string; entries: (Entry & { status: string; href: string })[] } | undefined;
  // The window picker retains this presentation object between state messages. Do not
  // replace the running project's manifest or replay state into a conversation.
  const syncWindows = () => {
    const catalog = appearance?.catalog;
    if (!windows || !catalog || windows.projectId !== appearance?.projectId || project?.id !== windows.projectId) return;
    const previous = new Map(windows.entries.map(entry => [entry.entryId, entry]));
    windows.defaultEntry = catalog.defaultEntry;
    windows.entries = catalog.entries.map(entry => ({ ...entry, href: `/entries/${entry.entryId}/`, status: previous.get(entry.entryId)?.status ?? 'idle' }));
  };
  const label = (en: string, zh: string) => document.documentElement.lang.toLowerCase().startsWith('zh') ? zh : en;
  const selector = '#project-info img, .message-avatar.project-avatar img, .lp-detail-mark img, .lp-detail-entries [data-entry-id] img, .entry-window-row img';
  const paint = (image: HTMLImageElement, view: WindowAppearance) => {
    if (!project) return;
    const row = image.closest<HTMLElement>('[data-entry-id]');
    const entryId = row?.dataset.entryId ?? project.entryId;
    const entry = (view.catalog ?? project).entries.find(item => item.entryId === entryId);
    const card = entry?.projectCard ?? (!row && entryId === project.entryId ? project.projectCard : undefined);
    if (row && !card) { image.remove(); return; }
    const src = !image.closest('.lp-detail-mark') && card ? projectAvatarDataUrl(card, entry?.type ?? project.projectType) : view.avatarUrl;
    if (image.getAttribute('src') !== src) image.src = src;
  };
  const details = (page: Element, view: WindowAppearance) => {
    const title = page.querySelector('.lp-detail-title');
    if (title && title.textContent !== view.name) title.textContent = view.name;
    // Older installed renderers may have placed a second listing status in the heading.
    page.querySelector('.lp-detail-identity .lp-published-badge')?.remove();
    const facts = page.querySelector(':scope > .lp-detail-facts');
    if (!facts || !project) return;
    const setFact = (value: Element, name: string, text: string) => {
      const term = value.previousElementSibling;
      if (term && term.textContent !== name) term.textContent = name;
      if (value.textContent !== text) value.textContent = text;
    };
    const catalog = view.catalog ?? project;
    const item = { kind: 'folder' as const, uri: project.uri, projectType: project.projectType,
      entries: catalog.entries.map(entry => ({ ...entry, primary: entry.entryId === catalog.defaultEntry })), ...view };
    const list = page.querySelector('.lp-detail-entries');
    if (view.catalog && list) list.replaceWith(renderProjectEntryList(document, item.entries.map(entry => ({ ...entry,
      avatarUrl: entry.projectCard ? projectAvatarDataUrl(entry.projectCard, entry.type) : undefined })), label, { heading: 'h4' }));
    const format = facts.querySelector('.lp-detail-copy') ?? (legacy && facts.querySelector(':scope > div:first-child dd:not(.lp-detail-type)'));
    if (format && view.distribution) setFact(format, label('Local copy', '本地副本'), edition(item, label));
    const kind = facts.querySelector('.lp-detail-type');
    if (kind) setFact(kind, label('Application type', '应用类型'), projectPurpose(item, label));
    const status = view.published ? 'listed' : view.listingStatus;
    let field = facts.querySelector('.lp-detail-listing');
    if (!status) { field?.parentElement?.remove(); updateStoreDeveloper(page, view, label); return; }
    if (!field) {
      const row = document.createElement('div'); field = document.createElement('dd'); field.className = 'lp-detail-listing';
      row.append(document.createElement('dt'), field); (format || kind)?.parentElement?.after(row);
    }
    setFact(field, label('Store status', '商店状态'), listingLabel(status, label));
    updateStoreDeveloper(page, view, label);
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
    const next = event.data?.projectAppearanceV2 ?? event.data?.projectAppearance;
    if (event.source === window.parent && event.data?.type === 'workflow-host' && isAppearance(next)) {
      if (project && next.projectId !== project.id) return;
      appearance = next;
      syncWindows();
      refresh();
    } else if (event.source === null && event.data?.type === 'state' && Array.isArray(event.data.project?.entries)) {
      const first = project?.id !== event.data.project.id || project?.entryId !== event.data.project.entryId;
      project = event.data.project;
      if (Array.isArray(event.data.aggregate?.entries)) {
        windows = event.data.aggregate;
        syncWindows();
      }
      if (first) queueMicrotask(refresh);
    }
  }, true);
}
