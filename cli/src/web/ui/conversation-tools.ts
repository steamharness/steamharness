import { locale, t } from '../localization';
import { projectBotAction, projectBotManagementLabel, projectDetailActionGroup, projectDetailButton } from '@steamharness/project-info/details';
import { ProjectUsageView } from '@steamharness/project-info/local-usage';
import type { Parameters, ToolPolicies, Project } from '../workflow-types';
import type { SystemAiUsage } from '../workflow-auth-client';
import { iconButton, markdownFor, iconHtml, escapeHtml } from './ui';
import { projectInformation } from './project-information';
import { usageAmount, usagePeriods } from './ai-usage';
import { imagePreview } from './image-preview';
import { toolsAndSkills } from './tools-and-skills';
import { SkillGuides, type SkillGuidesLoader } from './skill-guides';
import type { ProjectConfigurationsPanel } from './project-configurations';
import './project-settings.css';
import { bindOutputFileLinks, type CheckOutputPaths, type FileLinkTarget } from './output-file-links';
import { projectDetailsHost } from './project-details-host';
import { requestProjectRuntimeDependencies } from './connection';

export type ProjectSettingsSection = 'overview' | 'configurations' | 'tools' | 'skills' | 'usage';
export interface ProjectSettingsOptions {
  path?(target: FileLinkTarget): void;
  checkPaths?: CheckOutputPaths;
  browser?(url: string): void;
  copyText?(text: string): Promise<boolean>;
  embeddedConversation?: boolean;
  account?(): void;
  configurations?: ProjectConfigurationsPanel;
  artifacts?: { available(): boolean; open(): void };
  memory?: { available(): boolean; open(): void };
  settings?: { available(): boolean; open(): void };
  credentials?: { available(): boolean; open(): void };
  tools?(): { parameters: Parameters; policies: ToolPolicies; changed(policies: ToolPolicies): void; readOnly?: boolean };
  usage?: { available(): boolean; load(requestId: string): void };
  skills?: SkillGuidesLoader;
}

export class ConversationTools {
  private readonly dialog = document.createElement('dialog');
  private readonly body = document.createElement('div');
  private readonly title = document.createElement('h2');
  private usageOpen = false;
  private usageRequestId?: string;
  private usageTimer?: ReturnType<typeof setTimeout>;
  private refresh?: HTMLButtonElement;
  private disposeImage?: () => void;
  private localUsage?: ProjectUsageView;
  private dependenciesRequest?: AbortController;
  private readonly detailsHost;
  private disposeNavigation?: () => void;
  private refreshTools?: (tools: ReturnType<NonNullable<ProjectSettingsOptions['tools']>>) => void;
  private settingsProject?: string;
  private selectSection?: (section: ProjectSettingsSection) => void;
  private section?: ProjectSettingsSection;
  private usageBody?: HTMLElement;
  private opener?: HTMLElement;
  private skillGuides?: SkillGuides;
  private readonly toolSections = new Map<string, boolean>();
  constructor(private readonly settings: ProjectSettingsOptions = {}) {
    this.detailsHost = settings.embeddedConversation ? undefined : projectDetailsHost(settings.copyText);
    this.dialog.id = 'project-information-dialog'; this.dialog.className = 'conversation-dialog';
    this.title.id = 'conversation-dialog-title'; this.dialog.setAttribute('aria-labelledby', this.title.id);
    const header = document.createElement('header'); header.append(this.title, iconButton('close', t("Close"), () => this.close()));
    this.body.className = 'dialog-body'; this.dialog.append(header, this.body); document.body.append(this.dialog);
    const imageShade = (event: MouseEvent) => {
      // Touch browsers can retarget a tap in the gap to the nearby image.
      const target = 'pointerType' in event && event.pointerType === 'touch'
        ? document.elementFromPoint(event.clientX, event.clientY) : event.target;
      return target === this.dialog || target === this.body
        || target instanceof Element && target.matches('.image-preview-viewport, .image-preview-stage');
    };
    // A pan starting on the image can end on the viewport that captured the pointer.
    let shadeClick = false;
    this.dialog.addEventListener('pointerdown', event => { shadeClick = !!this.disposeImage && imageShade(event); });
    this.dialog.addEventListener('pointerup', event => { shadeClick &&= imageShade(event); });
    this.dialog.addEventListener('click', event => {
      if (this.disposeImage) {
        if (event.detail ? shadeClick : imageShade(event)) this.close();
        return;
      }
      if (event.target !== this.dialog) return;
      const rect = this.dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) this.close();
    });
    this.dialog.addEventListener('cancel', event => { event.preventDefault(); this.close(); });
    this.dialog.addEventListener('close', () => { if (!this.dialog.open) this.cleanup(); });
  }
  get open(): boolean { return this.dialog.open; }
  get activeSection(): ProjectSettingsSection | undefined { return this.open ? this.section : undefined; }
  private cleanup(): void {
    this.dependenciesRequest?.abort(); this.dependenciesRequest = undefined;
    this.disposeImage?.(); this.disposeImage = undefined; this.localUsage?.dispose(); this.localUsage = undefined;
    this.disposeNavigation?.(); this.disposeNavigation = undefined; this.refreshTools = undefined;
    this.skillGuides?.dispose(); this.skillGuides = undefined;
    this.settings.configurations?.deactivate(); this.usageOpen = false; this.usageRequestId = undefined; this.usageBody = undefined;
    clearTimeout(this.usageTimer); this.usageTimer = undefined;
    this.refresh = undefined; this.selectSection = undefined; this.section = undefined; this.settingsProject = undefined;
    const opener = this.opener; this.opener = undefined; if (opener?.isConnected) opener.focus({ preventScroll: true });
  }
  close(): void { if (this.dialog.open) this.dialog.close(); this.cleanup(); }
  closeUsage(): void { if (this.usageBody) this.close(); }
  skillsResult(requestId: string | undefined, value?: import('steamharness').AgentSkillGuide[] | import('steamharness').AgentSkillPreview, error?: string): void {
    this.skillGuides?.result(requestId, value, error);
  }
  updatePermissions(): void {
    if (!this.open) return;
    if (this.settings.tools) this.refreshTools?.(this.settings.tools());
  }
  private show(title: string): void {
    const opener = this.open ? this.opener : document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    this.close(); this.opener = opener; this.dialog.classList.remove('image-dialog', 'project-information-dialog', 'attachment-details-dialog', 'plan-dialog');
    this.title.textContent = title; this.title.removeAttribute('title'); this.body.replaceChildren(); this.body.setAttribute('aria-busy', 'false'); this.dialog.showModal();
  }

  plan(content: string): void {
    this.show(t("Plan")); this.dialog.classList.add('plan-dialog');
    const article = document.createElement('article'); article.className = 'message-content plan-markdown'; article.innerHTML = markdownFor(article, content);
    bindOutputFileLinks(article, { file() {}, path: this.settings.path, checkPaths: this.settings.checkPaths, browser: this.settings.browser }); this.body.append(article);
  }

  image(src: string, title: string): void {
    this.show(title || t("Image")); this.dialog.classList.add('image-dialog');
    const preview = imagePreview(src, title); this.disposeImage = preview.dispose;
    this.title.title = this.title.textContent!; this.title.after(preview.toolbar);
    this.body.append(preview.viewport); preview.viewport.focus({ preventScroll: true });
  }

  attachmentDetails(name: string, details: string, download?: () => void, path?: string): void {
    this.show(t('File details')); this.dialog.classList.add('attachment-details-dialog');
    const heading = document.createElement('strong'); heading.textContent = name;
    const metadata = document.createElement('p'); metadata.textContent = details;
    this.body.append(heading, metadata);
    if (path) {
      const location = document.createElement('p');
      const code = document.createElement('code'); code.textContent = path; location.append(code); this.body.append(location);
    }
    if (download) this.body.append(iconButton('cloud-download', t('Download file'), download));
  }

  projectInfo(project: Project, initialTab: ProjectSettingsSection = 'overview'): void {
    const key = `${project.uri}:${project.entryId}`;
    if (this.open && this.settingsProject === key && this.selectSection) { this.selectSection(initialTab); return; }
    this.showSettings(project, initialTab, this.settings.tools?.()); this.settingsProject = key;
  }

  private botManagement(project: Project): HTMLElement | undefined {
    if (project.projectType !== 'bot') return;
    const label = (en: string, zh: string) => locale() === 'zh-CN' ? zh : en;
    const { group, controls } = projectDetailActionGroup(document, projectBotManagementLabel(label), 'h4');
    const entry = project.entries.filter(entry => entry.type === 'bot').length > 1 ? project.name : undefined;
    for (const kind of ['artifacts', 'memory', 'settings', 'credentials'] as const) {
      const feature = kind === 'credentials' && this.detailsHost?.webCredentials ? {
        available: () => this.detailsHost?.webCredentials === true, open: () => this.detailsHost?.openWebCredentials(),
      } : this.settings[kind];
      if (!feature?.available()) continue;
      const [title, icon] = projectBotAction(kind, label);
      const open = projectDetailButton(document, entry ? `${title} · ${entry}` : title, icon, button => {
        if (!feature.available()) return;
        // showModal restores the focused trigger when the child closes.
        button.focus({ preventScroll: true });
        feature.open();
      });
      open.setAttribute('aria-haspopup', 'dialog');
      controls.append(open);
    }
    if (!controls.childElementCount) return;
    const section = document.createElement('div'); section.className = 'lp-detail-secondary'; section.append(group);
    return section;
  }

  permissions(parameters: Parameters, policies: ToolPolicies, changed: (policies: ToolPolicies) => void): void {
    const tools = parameters.tools ?? [];
    this.showSettings(undefined, tools.length && tools.every(tool => tool.name === 'skill') ? 'skills' : 'tools', { parameters, policies, changed });
  }

  private showSettings(project: Project | undefined, initialTab: ProjectSettingsSection, tools?: ReturnType<NonNullable<ProjectSettingsOptions['tools']>>): void {
    this.show(t('Project information')); this.dialog.classList.add('project-information-dialog');
    this.title.prepend(document.createRange().createContextualFragment(iconHtml('package')));
    const navigation = document.createElement('nav'); navigation.className = 'project-information-tabs';
    navigation.setAttribute('role', 'tablist'); navigation.ariaLabel = t('Project information');
    const narrow = window.matchMedia?.('(max-width: 680px)');
    const orientation = () => navigation.setAttribute('aria-orientation', narrow?.matches ? 'horizontal' : 'vertical');
    orientation(); narrow?.addEventListener?.('change', orientation);
    this.disposeNavigation = () => narrow?.removeEventListener?.('change', orientation);
    const content = document.createElement('div'); content.className = 'project-settings-content';
    const tabs: { id: ProjectSettingsSection; tab: HTMLButtonElement; panel: HTMLElement; activate?: () => void; mounted: boolean }[] = [];
    const add = (id: ProjectSettingsSection, label: string, icon: string, description: string | undefined, child?: HTMLElement, activate?: () => void) => {
      const tab = document.createElement('button'); tab.type = 'button'; tab.dataset.tab = id; tab.title = label; tab.setAttribute('role', 'tab');
      tab.innerHTML = iconHtml(icon); const name = document.createElement('span'); name.textContent = label; tab.append(name);
      tab.id = `project-information-${id}-${crypto.randomUUID()}`;
      const panel = document.createElement('section'); panel.className = 'project-settings-panel'; panel.dataset.section = id; panel.id = `${tab.id}-panel`;
      panel.setAttribute('role', 'tabpanel'); panel.setAttribute('aria-labelledby', tab.id); panel.tabIndex = 0; tab.setAttribute('aria-controls', panel.id);
      if (description !== undefined) {
        const heading = document.createElement('div'); heading.className = 'project-settings-heading';
        const title = document.createElement('h3'); title.textContent = label; heading.append(title);
        if (description) { const hint = document.createElement('p'); hint.textContent = description; heading.append(hint); }
        panel.append(heading);
      }
      if (child) panel.append(child);
      tabs.push({ id, tab, panel, activate, mounted: false }); navigation.append(tab); content.append(panel);
      tab.onclick = () => this.selectSection?.(id);
    };
    if (project) {
      const bridge = this.detailsHost?.usage;
      if (bridge && project.uri.startsWith('file:')) {
        const label = (en: string, zh: string) => locale() === 'zh-CN' ? zh : en;
        this.localUsage = new ProjectUsageView({ uri: project.uri, projectId: project.id, distribution: project.distribution }, label, bridge, 'h4');
      }
      const dependenciesRequest = this.dependenciesRequest = new AbortController();
      add('overview', t('Overview'), 'info', undefined, projectInformation(project, {
        secondaryActions: this.botManagement(project), studio: this.detailsHost?.studio, usage: this.localUsage?.element,
        readRuntimeDependencies: () => requestProjectRuntimeDependencies(dependenciesRequest.signal),
      }));
    }
    if (project && this.settings.configurations) {
      const configurations = this.settings.configurations;
      add('configurations', t('Project configurations'), 'settings-gear', t('Manage configuration profiles, values and publication permissions.'), configurations.element, () => configurations.activate());
    }
    if (tools) {
      const changed = (policies: ToolPolicies) => {
        const current = this.settings.tools?.() ?? tools;
        if (!current.readOnly) current.changed(policies);
      };
      let catalog = JSON.stringify(tools.parameters.tools ?? []);
      let panels = toolsAndSkills(tools.parameters.tools ?? [], tools.policies, changed, this.toolSections);
      panels.update(tools.policies, !!tools.readOnly);
      add('tools', t('Tools'), 'wrench', t('Control which tools can run and which actions need approval.'), panels.tools);
      this.refreshTools = current => {
        const nextCatalog = JSON.stringify(current.parameters.tools ?? []);
        if (catalog !== nextCatalog) {
          const search = panels.tools.querySelector<HTMLInputElement>('[type=search]');
          const focused = panels.tools.contains(document.activeElement), label = document.activeElement?.getAttribute('aria-label');
          const scroll = panels.tools.parentElement!.scrollTop;
          if (!search?.value.trim()) for (const section of panels.tools.querySelectorAll<HTMLDetailsElement>('details[data-group]')) this.toolSections.set(section.dataset.group!, section.open);
          const next = toolsAndSkills(current.parameters.tools ?? [], current.policies, changed, this.toolSections);
          next.update(current.policies, !!current.readOnly);
          if (search) {
            const input = next.tools.querySelector<HTMLInputElement>('[type=search]');
            if (input) { input.value = search.value; input.dispatchEvent(new Event('input')); }
          }
          panels.tools.replaceWith(next.tools); panels = next; catalog = nextCatalog;
          if (focused) ([...panels.tools.querySelectorAll<HTMLElement>('[aria-label]:not(:disabled)')].find(control => control.getAttribute('aria-label') === label) ?? panels.tools.closest<HTMLElement>('[role=tabpanel]'))?.focus({ preventScroll: true });
          panels.tools.parentElement!.scrollTop = scroll;
        }
        panels.update(current.policies, !!current.readOnly);
      };
    }
    if (tools || this.settings.skills) {
      const skills = this.skillGuides = new SkillGuides(this.settings.skills, this.settings.browser);
      add('skills', t('Skills'), 'book', t('Browse project and Core guides. Select a skill to preview its complete SKILL.md.'), skills.element, () => skills.activate());
    }
    const usage = this.settings.usage;
    if (project && usage?.available()) {
      const container = document.createElement('div'); container.className = 'project-settings-usage';
      const toolbar = document.createElement('div'); toolbar.className = 'project-settings-actions';
      const refresh = this.refresh = iconButton('refresh', t('Refresh usage'), () => this.loadUsage(usage.load));
      toolbar.append(refresh); this.usageBody = document.createElement('div'); container.append(toolbar, this.usageBody);
      add('usage', t('AI usage'), 'graph', t('Account balance and current subscription usage.'), container, () => { this.usageOpen = true; this.loadUsage(usage.load); });
    }
    this.selectSection = id => {
      const selected = tabs.find(item => item.id === id) ?? tabs[0]; if (!selected) return;
      if (this.section === 'configurations' && selected.id !== this.section) this.settings.configurations?.deactivate();
      this.section = selected.id;
      this.localUsage?.setVisible(selected.id === 'overview');
      for (const item of tabs) {
        const active = item === selected; item.tab.setAttribute('aria-selected', String(active)); item.tab.tabIndex = active ? 0 : -1; item.panel.hidden = !active;
      }
      if (!selected.mounted) { selected.mounted = true; selected.activate?.(); }
      if (narrow?.matches) selected.tab.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    };
    navigation.onkeydown = event => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const current = tabs.findIndex(item => item.tab === document.activeElement);
      const forward = narrow?.matches ? 'ArrowRight' : 'ArrowDown', backward = narrow?.matches ? 'ArrowLeft' : 'ArrowUp';
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
        : event.key === forward ? (current + 1) % tabs.length
        : event.key === backward ? (current - 1 + tabs.length) % tabs.length : undefined;
      if (index !== undefined) { event.preventDefault(); tabs[index]?.tab.click(); tabs[index]?.tab.focus(); }
    };
    this.body.append(navigation, content); this.selectSection(initialTab);
    tabs.find(item => item.id === this.section)?.tab.focus({ preventScroll: true });
  }
  private loadUsage(load: (requestId: string) => void): void {
    if (!this.usageBody) return;
    this.usageBody.innerHTML = `<div class="usage-status" role="status">${iconHtml('loading')}<span>${t("Loading usage...")}</span></div>`;
    this.usageBody.setAttribute('aria-busy', 'true'); if (this.refresh) this.refresh.disabled = true;
    this.usageRequestId = crypto.randomUUID();
    clearTimeout(this.usageTimer);
    this.usageTimer = setTimeout(() => this.usageResult(this.usageRequestId, undefined, t('The request timed out. Check the current status.')), 20_000);
    try { load(this.usageRequestId); } catch (error) { this.usageResult(this.usageRequestId, undefined, String(error)); }
  }
  usageResult(requestId: string | undefined, data?: SystemAiUsage, error?: string): void {
    if (!this.usageOpen || !this.usageBody || requestId !== this.usageRequestId) { return; }
    clearTimeout(this.usageTimer); this.usageTimer = undefined;
    const body = this.usageBody; body.replaceChildren();
    body.setAttribute('aria-busy', 'false'); if (this.refresh) { this.refresh.disabled = false; }
    if (error || !data) {
      const status = document.createElement('p'); status.className = error ? 'error usage-status' : 'usage-status'; status.setAttribute('role', error ? 'alert' : 'status'); status.textContent = error || t("Usage unavailable"); body.append(status); return;
    }
    const balance = document.createElement('div'); balance.className = 'usage-balance';
    balance.innerHTML = `<span>${t("Account balance")}</span><strong>${escapeHtml(usageAmount(data.balance))}</strong><small>USD</small>`; body.append(balance);
    const plans = data.groups.filter((group) => group.subscriptionType === 'subscription' && group.subscription?.status === 'active');
    for (const source of data.sources ?? []) {
      const row = document.createElement('p');
      row.textContent = `${source.model} · ${source.balance ? t('Account balance') : source.name ?? t('No available quota')}`;
      body.append(row);
    }
    for (const pack of data.packs ?? []) {
      const row = document.createElement('p');
      row.textContent = `${pack.name} · ${t('{0} remaining', usageAmount(pack.remainingUsd))} · ${pack.expiresAt ? new Date(pack.expiresAt).toLocaleString() : t('No expiry')}`;
      body.append(row);
    }
    if (!plans.length && !data.packs?.length) { const empty = document.createElement('p'); empty.className = 'usage-status'; empty.textContent = t("No active subscriptions"); body.append(empty); }
    for (const plan of plans) {
      const section = document.createElement('section'); section.className = 'usage-plan'; const title = document.createElement('h3'); title.textContent = plan.name; section.append(title);
      for (const period of usagePeriods(plan.subscription!)) {
        const row = document.createElement('div'); row.className = 'usage-period'; row.dataset.status = period.status;
        const used = period.used === undefined ? t("Not available") : usageAmount(period.used);
        const limit = period.limit === null ? t("Unlimited") : period.limit === undefined ? t("Not available") : usageAmount(period.limit);
        row.innerHTML = `<div class="usage-period-heading"><span>${period.label}</span><strong>${period.ratio === undefined ? escapeHtml(limit) : `${Math.round(period.ratio * 100)}%`}</strong></div><div class="usage-period-amount"><strong>${escapeHtml(used)}</strong><span>/ ${escapeHtml(limit)}</span></div>`;
        if (period.ratio !== undefined) {
          const progress = document.createElement('progress'); progress.max = 1; progress.value = Math.min(1, period.ratio); progress.ariaLabel = t("{0} usage", period.label); row.append(progress);
        }
        const remaining = document.createElement('span'); remaining.className = 'usage-period-remaining';
        remaining.textContent = period.status === 'exhausted' ? t("Limit reached") : period.remaining === undefined ? t("Used") : t("{0} remaining", usageAmount(period.remaining)); row.append(remaining);
        section.append(row);
      }
      body.append(section);
    }
  }
}
