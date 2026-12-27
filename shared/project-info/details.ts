/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export type ProjectDetailsLabel = (en: string, zh: string) => string;

export interface ProjectDetailsEntry {
	entryId?: string;
	name: string;
	type: string;
	primary: boolean;
	avatarUrl?: string;
	available?: boolean;
}

export type ListingStatus = 'listed' | 'unlisted' | 'unknown';

export interface ProjectDetailsData {
	entryTypes?: readonly string[];
	remote?: true;
	storeImported?: boolean;
	listingStatus?: ListingStatus;
	managed?: boolean;
	published?: boolean;
	kind: 'folder' | 'workspace';
	uri: string;
	name: string;
	path?: string;
	projectId?: string;
	projectType?: string;
	avatarUrl?: string;
	description?: string;
	version?: string;
	distribution?: 'source' | 'release' | 'download';
	windowId?: number;
	dirty?: boolean;
	lastOpened?: number;
	missing?: boolean;
	entries?: readonly ProjectDetailsEntry[];
}

export type ProjectDetailFact = readonly [label: string, value: string | undefined];
export interface ProjectDetailSection {
	title: string;
	rows: readonly ProjectDetailFact[];
	expanded?: boolean;
}

export interface ProjectRuntimeDependency {
	name: 'steamharness' | '@steamharness/cli';
	source: 'studio' | 'npm' | 'vendor' | 'archive' | 'local' | 'other' | 'undeclared';
	installed?: string;
	linked?: true;
	requested?: string;
	matches?: boolean;
	archive?: { version: string; sha256: string; error?: never } | { error: 'missing' | 'unreadable'; version?: never };
}

export type ProjectBotAction = 'artifacts' | 'memory' | 'settings' | 'credentials';

export function projectBotManagementLabel(t: ProjectDetailsLabel): string {
	return t('Bot management', 'Bot 管理');
}

export function projectBotAction(kind: ProjectBotAction, t: ProjectDetailsLabel): [label: string, icon: string] {
	switch (kind) {
		case 'artifacts': return [t('Artifact library', '产物库'), 'archive'];
		case 'memory': return [t('Memory management', '记忆管理'), 'database'];
		case 'settings': return [t('Variables and bindings', '变量与绑定'), 'symbol-variable'];
		case 'credentials': return [t('Credential management', '凭据管理'), 'key'];
	}
}

export function projectDetailActionGroup(doc: Document, label: string, heading: 'h2' | 'h4' = 'h2') {
	const group = element(doc, 'section', 'lp-detail-action-group');
	group.setAttribute('aria-label', label);
	const controls = element(doc, 'div', 'lp-detail-group-actions');
	group.append(element(doc, heading, '', label), controls);
	return { group, controls };
}

export function projectDetailButton(doc: Document, label: string, glyph: string, action: (button: HTMLButtonElement) => void, className = 'studio-project-action lp-outline'): HTMLButtonElement {
	const button = element(doc, 'button', className);
	button.type = 'button';
	if (glyph) { button.append(icon(doc, glyph)); }
	button.append(label);
	button.addEventListener('click', () => action(button));
	return button;
}

interface EntryListOptions {
	heading?: 'h2' | 'h4';
	uri?: string;
	openEntry?(entryId: string): void;
	entryAction?(entry: ProjectDetailsEntry): HTMLElement | undefined;
}

interface ProjectDetailsOptions extends Pick<EntryListOptions, 'openEntry' | 'entryAction'> {
	defaultEntry?: ProjectDetailsEntry;
	title?: 'h1' | 'h3';
	versionAction?: HTMLElement;
	headingRef?(heading: HTMLElement): void;
	fallbackIcon?: string;
	formatLabel?: string;
	locationLabel?: string;
	showWindowStatus?: boolean;
	currentWindow?: boolean;
	extraFacts?: readonly ProjectDetailFact[];
	sections?: readonly ProjectDetailSection[];
	runtimeDependencies?: HTMLElement;
	actions?: readonly HTMLElement[];
	secondaryActions?: HTMLElement;
	usage?: HTMLElement;
}

function element<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, className = '', text?: string): HTMLElementTagNameMap[K] {
	const node = doc.createElement(tag);
	if (className) { node.className = className; }
	if (text !== undefined) { node.textContent = text; }
	return node;
}

function icon(doc: Document, name: string): HTMLElement {
	const node = element(doc, 'span', `codicon codicon-${name}`);
	node.setAttribute('aria-hidden', 'true');
	return node;
}

export function projectDetailMark(doc: Document, avatarUrl: string | undefined, fallback: string): HTMLElement {
	if (!avatarUrl?.startsWith('data:image/')) { return icon(doc, fallback); }
	const img = element(doc, 'img');
	img.alt = ''; img.draggable = false; img.decoding = 'async'; img.referrerPolicy = 'no-referrer'; img.src = avatarUrl;
	return img;
}

export function typeLabel(type: string | undefined, t: ProjectDetailsLabel): string {
	switch (type) {
		case 'bot': return 'Bot';
		case 'kanban': return t('Kanban', '看板');
		case 'workflow': return t('Workflow', '工作流');
		case 'aggregate': return t('Multi-entry', '多入口');
		default: return t('Folder', '文件夹');
	}
}

export function projectEntryTypes(project: Pick<ProjectDetailsData, 'entries' | 'entryTypes'>): string[] {
	const types = project.entries?.map(entry => entry.type) ?? project.entryTypes ?? [];
	return ['bot', 'workflow', 'kanban'].filter(kind => types.includes(kind));
}

export function projectPurpose(project: ProjectDetailsData, t: ProjectDetailsLabel): string {
	if (project.managed && project.projectType === 'bot') { return t('Bot instance', 'Bot 分身'); }
	const kinds = projectEntryTypes(project);
	if (kinds.length) { return kinds.map(kind => typeLabel(kind, t)).join(' + '); }
	if (project.projectType) { return typeLabel(project.projectType, t); }
	if (project.remote) { return t('Remote project', '远程项目'); }
	if (project.distribution) { return t('Project', '项目'); }
	return project.kind === 'workspace' ? t('Workspace', '工作区') : t('Folder', '文件夹');
}

export function edition(project: ProjectDetailsData, t: ProjectDetailsLabel): string {
	if (project.remote) { return t('Remote project', '远程项目'); }
	switch (project.distribution) {
		case 'download': return project.storeImported ? t('Store import · source', '商店导入 · 源码') : t('Downloaded copy', '下载副本');
		case 'release': return project.storeImported ? t('Store import · release', '商店导入 · 发行包') : t('Release package', '发行包');
		case 'source': return t('Development source', '开发源码');
		default: return projectPurpose(project, t);
	}
}

export function listingLabel(status: ListingStatus, t: ProjectDetailsLabel): string {
	if (status === 'listed') { return t('Listed in Store', '商店已上架'); }
	return status === 'unlisted' ? t('Not listed', '未上架') : t('Not confirmed', '暂未确认');
}

function addFact(list: HTMLDListElement, label: string, value?: string, className = ''): void {
	if (!value) { return; }
	const doc = list.ownerDocument, row = element(doc, 'div');
	row.append(element(doc, 'dt', '', label), element(doc, 'dd', className, value));
	list.append(row);
}

export function projectRuntimeDependencyView(doc: Document, t: ProjectDetailsLabel,
	load: () => PromiseLike<readonly ProjectRuntimeDependency[] | undefined>, heading: 'h2' | 'h4' = 'h2'): { element: HTMLElement; refresh(): void } {
	const section = element(doc, 'section', 'lp-detail-runtime');
	const label = t('Runtime dependencies', '运行依赖');
	const title = element(doc, heading, '', label);
	const status = element(doc, 'p', 'lp-detail-runtime-status', t('Reading dependencies…', '正在读取依赖…'));
	status.setAttribute('role', 'status');
	section.setAttribute('aria-label', label);
	section.append(title, status);
	const unavailable = () => {
		status.textContent = t('Dependency information unavailable', '无法读取依赖信息');
		section.replaceChildren(title, status);
	};
	let reading = false;
	const refresh = () => {
		if (reading) { return; }
		reading = true;
		void Promise.resolve().then(load).then(dependencies => {
			if (!dependencies?.length) { unavailable(); return; }
			section.replaceChildren(title, runtimeDependencyFacts(doc, t, dependencies));
		}).catch(unavailable).finally(() => { reading = false; });
	};
	refresh();
	return { element: section, refresh };
}

function runtimeDependencyFacts(doc: Document, t: ProjectDetailsLabel, dependencies: readonly ProjectRuntimeDependency[]): HTMLDListElement {
	const facts = element(doc, 'dl', 'lp-detail-facts');
	for (const dep of dependencies) {
		const row = element(doc, 'div'), value = element(doc, 'dd');
		const archive = dep.archive?.version !== undefined ? dep.archive : undefined;
		if (archive || dep.installed) { value.append(element(doc, 'code', '', archive?.version ?? dep.installed)); }
		const state: string[] = [];
		if (dep.source === 'studio') { state.push(t('Follow Studio', '跟随 Studio')); }
		if (dep.source === 'vendor') { state.push(t('Studio bundle', 'Studio 自带')); }
		if (dep.source === 'archive') { state.push(t('Local archive', '本地归档')); }
		if (dep.source === 'local') { state.push(t('Local dependency', '本地依赖')); }
		if (dep.source === 'other') { state.push(t('Other source', '其他来源')); }
		if (dep.source === 'undeclared') { state.push(t('Not declared', '未声明')); }
		if (dep.linked && dep.installed) { state.push(t('Linked installation', '链接安装')); }
		if (dep.archive?.error !== undefined) {
			state.push(dep.archive.error === 'missing' ? t('Archive missing', '归档缺失') : t('Archive unreadable', '归档无法读取'));
		}
		if (dep.requested && (!dep.installed || dep.matches === false)) { state.push(`${t('Declared', '声明版本')}: ${dep.requested}`); }
		if (!dep.installed && dep.source !== 'undeclared' && dep.source !== 'studio') { state.push(t('Not installed in project', '项目内未安装')); }
		if (dep.installed && dep.archive) {
			if (dep.matches === false) { state.push(`${t('Installed version differs', '已安装版本不一致')}: ${dep.installed}`); }
			else if (!dep.linked) { state.push(t('Installed', '已安装')); }
		} else if (dep.matches === false) { state.push(t('Installed version does not satisfy the declaration', '已安装版本不符合声明')); }
		if (state.length) { value.append(element(doc, 'span', 'lp-detail-runtime-status', (archive || dep.installed ? ' · ' : '') + state.join(' · '))); }
		if (archive) {
			const hash = element(doc, 'div', 'lp-detail-runtime-hash');
			hash.append(t('Archive SHA-256', '归档 SHA-256') + ': ', element(doc, 'code', '', archive.sha256));
			value.append(hash);
		}
		row.append(element(doc, 'dt', '', dep.name), value); facts.append(row);
	}
	return facts;
}

export function publishedBadge(doc: Document, t: ProjectDetailsLabel, presentation: 'label' | 'icon' = 'label'): HTMLElement {
	const badge = element(doc, 'span', 'lp-published-badge');
	const mark = element(doc, 'span', 'lp-store-glyph');
	mark.setAttribute('aria-hidden', 'true');
	badge.append(mark);
	const label = listingLabel('listed', t);
	if (presentation === 'icon') {
		badge.title = label;
		badge.setAttribute('role', 'img');
		badge.setAttribute('aria-label', label);
	} else {
		badge.append(element(doc, 'span', '', label));
	}
	return badge;
}

/** The shared details layout has no actions or host-only status unless supplied by its caller. */
export function renderProjectDetails(doc: Document, project: ProjectDetailsData, t: ProjectDetailsLabel, options: ProjectDetailsOptions = {}): HTMLElement {
	const page = element(doc, 'article', 'lp-project-details');
	const head = element(doc, 'header', 'lp-detail-head'), mark = element(doc, 'span', 'lp-detail-mark');
	mark.append(projectDetailMark(doc, project.avatarUrl, options.fallbackIcon ?? 'package'));
	const identity = element(doc, 'div', 'lp-detail-identity'), title = element(doc, options.title ?? 'h1', 'lp-detail-title', project.name);
	title.tabIndex = -1; title.dataset.key = 'detail:' + project.uri;
	identity.append(element(doc, 'span', 'lp-section-kicker', t('Project details', '项目详情')), title);
	const heading = element(doc, 'div', 'lp-detail-project');
	heading.append(mark, identity); head.append(heading);
	if (options.actions?.length) {
		const controls = element(doc, 'div', 'lp-detail-actions');
		controls.append(...options.actions); head.append(controls);
	}
	page.append(head);

	if (project.description?.trim()) { page.append(element(doc, 'p', 'lp-detail-description', project.description)); }
	const facts = element(doc, 'dl', 'lp-detail-facts');
	addFact(facts, t('Application type', '应用类型'), projectPurpose(project, t), 'lp-detail-type');
	if (project.distribution || options.formatLabel) {
		addFact(facts, t('Local copy', '本地副本'), options.formatLabel ?? edition(project, t), 'lp-detail-copy');
	}
	const status = project.published ? 'listed' : project.listingStatus;
	if (status) { addFact(facts, t('Store status', '商店状态'), listingLabel(status, t), 'lp-detail-listing'); }
	if (!options.versionAction) { addFact(facts, t('Project version', '项目版本'), project.version); }
	for (const [label, value] of options.extraFacts ?? []) { addFact(facts, label, value); }
	if (options.showWindowStatus) {
		addFact(facts, t('Window', '窗口状态'), project.missing ? t('Not found', '路径失效')
			: project.windowId === undefined && !options.currentWindow ? t('Closed', '未打开') : project.dirty ? t('Unsaved', '未保存') : t('Open', '已打开'));
		if (project.lastOpened !== undefined) { addFact(facts, t('Last opened', '最近打开时间'), new Date(project.lastOpened).toLocaleString(t('en', 'zh-CN'))); }
	}
	if (project.version && options.versionAction) {
		const version = element(doc, 'div'), value = element(doc, 'dd', 'studio-project-version-value');
		value.append(element(doc, 'span', '', project.version), options.versionAction);
		version.append(element(doc, 'dt', '', t('Project version', '项目版本')), value);
		facts.append(version);
	}
	addFact(facts, options.locationLabel ?? t('Location', '位置'), project.path, 'lp-detail-location');
	addFact(facts, t('Project ID', '项目 ID'), project.projectId);
	page.append(facts);
	if (options.runtimeDependencies) { page.append(options.runtimeDependencies); }
	if (options.secondaryActions) { page.append(options.secondaryActions); }
	if (options.usage) { page.append(options.usage); }
	const entries = project.entries?.length ? project.entries : options.defaultEntry && [options.defaultEntry];
	if (entries) {
		page.append(renderProjectEntryList(doc, entries, t, {
			uri: project.uri, openEntry: options.openEntry, entryAction: options.entryAction, heading: options.title === 'h3' ? 'h4' : 'h2',
		}));
	}
	for (const section of options.sections ?? []) {
		if (!section.rows.length) { continue; }
		const disclosure = element(doc, 'details', 'lp-detail-disclosure'), list = element(doc, 'dl', 'lp-detail-facts');
		disclosure.open = !!section.expanded;
		for (const [label, value] of section.rows) { addFact(list, label, value); }
		disclosure.append(element(doc, 'summary', '', section.title), list); page.append(disclosure);
	}
	options.headingRef?.(title);
	return page;
}

export function renderProjectEntryList(doc: Document, entries: readonly ProjectDetailsEntry[], t: ProjectDetailsLabel, options: EntryListOptions = {}): HTMLElement {
	const section = element(doc, 'section', 'lp-detail-entries'), list = element(doc, 'ul');
	for (const entry of entries) {
		const { entryId } = entry;
		const row = element(doc, 'li'), identity = element(doc, 'span', 'lp-entry-identity');
		if (entryId) { row.dataset.entryId = entryId; }
		identity.append(element(doc, 'strong', 'lp-entry-name', entry.name));
		if (entry.primary) { identity.append(element(doc, 'small', 'lp-entry-default', t('Default', '默认入口'))); }
		if (entry.avatarUrl?.startsWith('data:image/')) { row.append(projectDetailMark(doc, entry.avatarUrl, 'extensions')); }
		const controls = element(doc, 'span', 'lp-entry-controls');
		controls.append(element(doc, 'small', 'lp-entry-type', typeLabel(entry.type, t)));
		const openEntry = options.openEntry;
		if (entry.available === false) {
			controls.append(element(doc, 'small', 'lp-entry-unavailable', t('Unavailable', '不可用')));
		} else {
			const action = options.entryAction?.(entry);
			if (action) { controls.append(action); }
			if (entryId && openEntry) {
				const label = t('Open entry', '打开入口');
				const button = projectDetailButton(doc, label, 'play', () => openEntry(entryId));
				button.setAttribute('aria-label', `${label}: ${entry.name}`);
				button.dataset.key = `entry:${options.uri}:${entryId}`;
				controls.append(button);
			}
		}
		row.append(identity, controls);
		list.append(row);
	}
	section.append(element(doc, options.heading ?? 'h2', 'lp-entry-title', t('Project entries', '项目入口')), list);
	return section;
}
