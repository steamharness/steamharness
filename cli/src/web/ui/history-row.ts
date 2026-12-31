/* Shared by CLI Web and Studio. Keep this module independent of either host. */

type Translate = (english: string, chinese: string) => string;
export const historyPageSize = 5;

export function historyLimitFor(index: number, limit: number): number {
	return index < limit ? limit : Math.ceil((index + 1) / historyPageSize) * historyPageSize;
}

export function historyBusy(status?: string): boolean {
	return status === 'running' || status === 'background' || status === 'waiting' || status === 'waiting_for_input';
}

export function historyResult(status: string | undefined, t: Translate): string | undefined {
	switch (status) {
		case 'running': return t('Running', '正在运行');
		case 'background': return t('Background task', '后台任务');
		case 'waiting':
		case 'waiting_for_input': return t('Waiting for input', '待处理');
		case 'failed': return t('Failed', '失败');
		case 'aborted': return t('Stopped', '已停止');
		case 'timed_out': return t('Timed out', '已超时');
		case 'interrupted': return t('Interrupted', '已中断');
		default: return undefined;
	}
}

export function createHistoryRow(link: HTMLButtonElement, title: HTMLElement, tools?: HTMLElement): HTMLDivElement {
	const row = document.createElement('div');
	row.className = 'sh-history-row';
	link.classList.add('sh-history-link');
	title.classList.add('sh-history-title');
	row.append(link);
	if (tools) {
		tools.classList.add('sh-history-tools');
		row.append(tools);
	}
	return row;
}

export function renderHistoryResult(link: HTMLButtonElement, status: string | undefined, t: Translate): void {
	const label = historyResult(status, t);
	let result = link.querySelector<HTMLElement>(':scope > .sh-history-result');
	if (!label) {
		result?.remove();
		link.removeAttribute('aria-label');
		return;
	}
	if (!result) {
		result = document.createElement('span');
		result.className = 'sh-history-result';
		link.append(result);
	}
	const key = status === 'waiting_for_input' ? 'waiting' : status;
	if (result.dataset.status !== key) { result.dataset.status = key; }
	if (key === 'running' || key === 'background') {
		// Keep the same glyph while streaming so the spinner does not restart.
		const className = key === 'running' ? 'codicon codicon-loading' : 'codicon codicon-server-process';
		if (result.firstElementChild?.className !== className) {
			const icon = document.createElement('span');
			icon.className = className;
			icon.setAttribute('aria-hidden', 'true');
			result.replaceChildren(icon);
		}
		if (result.title !== label) { result.title = label; }
	} else {
		if (result.title) { result.removeAttribute('title'); }
		if (result.textContent !== label) { result.textContent = label; }
	}
	if (link.title) { link.ariaLabel = `${link.title} · ${label}`; }
}

const worktreeMarkers = new WeakMap<HTMLButtonElement, HTMLElement>();

/** A linked checkout is independent of the run status and the row's hover actions. */
export function renderHistoryWorktree(link: HTMLButtonElement, label: string | undefined): void {
	let mark = worktreeMarkers.get(link);
	if (!label) { mark?.remove(); return; }
	if (!mark) {
		mark = document.createElement('span');
		mark.className = 'sh-history-worktree codicon codicon-worktree';
		mark.setAttribute('role', 'img');
		worktreeMarkers.set(link, mark);
	}
	if (mark.title !== label) { mark.title = mark.ariaLabel = label; }
	if (link.lastElementChild !== mark) { link.append(mark); }
}

export function bindHistoryMenu(row: HTMLElement, show: (event?: MouseEvent) => void): void {
	row.addEventListener('contextmenu', event => {
		event.preventDefault();
		event.stopPropagation();
		show(event);
	});
	row.addEventListener('keydown', event => {
		if (event.ctrlKey || event.metaKey || event.altKey || (!event.shiftKey ? event.key !== 'ContextMenu' : event.key !== 'F10')) { return; }
		event.preventDefault();
		event.stopPropagation();
		show();
	});
}

export function historyPager(initial: number, limit: number, total: number, t: Translate, change: (limit: number) => void, moreLabel?: string): HTMLElement | undefined {
	if (total <= initial && limit <= initial) { return undefined; }
	const controls = document.createElement('div');
	controls.className = 'sh-history-paging';
	const add = (more: boolean, label: string) => {
		const action = document.createElement('button');
		action.type = 'button';
		action.className = more ? 'sh-history-more' : 'sh-history-less';
		action.textContent = label;
		action.setAttribute('aria-expanded', String(limit > initial));
		action.addEventListener('click', () => change(more ? limit + historyPageSize : initial));
		controls.append(action);
	};
	if (limit < total) { add(true, moreLabel ?? t('Show more', '查看更多')); }
	if (limit > initial) { add(false, t('Show less', '收起')); }
	return controls;
}
