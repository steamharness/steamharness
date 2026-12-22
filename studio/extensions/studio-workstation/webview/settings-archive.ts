import { t } from './localization';

type ArchiveKind = 'bot' | 'workflow';
interface ArchiveRow { groupId: string; id: string; name: string; title: string; archived: number }
interface ArchiveResult { scope: string; kind?: ArchiveKind; policy: { keep: number; purge: number }; rows: ArchiveRow[]; error?: string }

export function createArchiveSettings(root: HTMLElement, send: (message: unknown) => void) {
  const control = (id: 'keep' | 'purge') => `
    <div class="setting-row archive-setting">
      <div><label for="archive-${id}"></label><p id="archive-${id}-hint" class="muted"></p></div>
      <div class="archive-controls">
        <input id="archive-${id}-count" type="number" min="1" max="100000" step="1" value="30" aria-describedby="archive-${id}-hint" required>
        <input id="archive-${id}" type="checkbox" role="switch" aria-describedby="archive-${id}-hint">
      </div>
    </div>`;
  root.innerHTML = `
    <div class="archive-kinds" role="group" aria-label="${t('History archive')}">
      <button type="button" data-kind="bot" aria-pressed="true">${t('Archived chats')}</button>
      <button type="button" data-kind="workflow" aria-pressed="false">${t('Archived runs')}</button>
    </div>
    <form class="archive-policy">
      ${control('keep')}
      ${control('purge')}
      <div class="archive-apply"><span role="status"></span><button type="submit" class="primary">${t('Save')}</button></div>
    </form>
    <div class="archive-search"><input type="search"></div>
    <ul class="archive-list"></ul>`;
  const form = root.querySelector('form')!;
  const list = root.querySelector('ul')!;
  const search = root.querySelector<HTMLInputElement>('input[type=search]')!;
  const status = root.querySelector<HTMLElement>('[role=status]')!;
  const input = (id: string) => root.querySelector<HTMLInputElement>('#archive-' + id)!;
  let kind: ArchiveKind = 'bot';
  let current: ArchiveResult | undefined;
  let active = false, busy = false, revision = 0, limit = 50;
  const kinds = root.querySelectorAll<HTMLButtonElement>('.archive-kinds button');
  const sync = () => {
    for (const name of ['keep', 'purge']) {
      input(name).disabled = busy || !current;
      input(name + '-count').disabled = busy || !current || !input(name).checked;
    }
    for (const tab of kinds) tab.disabled = busy;
    form.querySelector('button')!.disabled = busy || !current;
    for (const button of list.querySelectorAll('button')) button.disabled = busy;
  };
  const request = (action: string, fields: Record<string, unknown> = {}) => {
    busy = true; sync(); status.textContent = '';
    send({type:'settings-archive', action, kind, requestId:++revision, scope:current?.scope, ...fields});
  };
  const describe = (id: 'keep' | 'purge', label: string, hint: string) => {
    form.querySelector(`label[for=archive-${id}]`)!.textContent = label;
    input(id+'-count').setAttribute('aria-label', label);
    form.querySelector('#archive-'+id+'-hint')!.textContent = hint;
  };
  const select = (value: ArchiveKind) => {
    kind = value;
    current = undefined;
    limit = 50;
    search.value = '';
    list.replaceChildren();
    const workflow = kind === 'workflow';
    for (const tab of kinds) tab.setAttribute('aria-pressed', String(tab.dataset.kind === kind));
    describe('keep', workflow ? t('Auto-archive runs') : t('Auto-archive chats'), workflow
      ? t('Keep this many recent runs per workflow. Pinned and unfinished runs are excluded.')
      : t('Keep this many recent chats per Bot. Pinned and busy chats are excluded.'));
    describe('purge', t('Permanent cleanup'), workflow
      ? t('Keep this many archived runs per workflow. Older runs and their outputs are permanently deleted.')
      : t('Keep this many archived chats per Bot. Older archives are permanently deleted.'));
    search.placeholder = workflow ? t('Search archived runs') : t('Search archived chats');
    search.setAttribute('aria-label', search.placeholder);
    input('keep').checked = input('purge').checked = false;
    input('keep-count').value = input('purge-count').value = '30';
    request('list');
  };
  for (const tab of kinds) tab.onclick = () => {
    if (active && !busy && tab.dataset.kind !== kind) select(tab.dataset.kind === 'workflow' ? 'workflow' : 'bot');
  };
  const render = () => {
    list.replaceChildren();
    if (!current) return;
    const workflow = kind === 'workflow';
    const q = search.value.trim().toLocaleLowerCase();
    const rows = current.rows.filter(row => (row.name + ' ' + row.title + ' ' + row.id).toLocaleLowerCase().includes(q));
    for (const row of rows.slice(0,limit)) {
      const item = document.createElement('li'), info = document.createElement('div');
      const title = document.createElement('strong'), detail = document.createElement('small');
      title.textContent = row.title || (workflow ? t('Untitled run') : t('New conversation'));
      detail.textContent = row.name + ' · ' + new Date(row.archived).toLocaleString();
      info.append(title, detail);
      const restore = document.createElement('button');
      restore.className = 'secondary'; restore.textContent = workflow ? t('Restore run') : t('Restore chat');
      restore.onclick = () => request('restore', {groupId:row.groupId, id:row.id});
      item.append(info,restore); list.append(item);
    }
    if (!rows.length) {
      const empty = document.createElement('li'); empty.className = 'muted';
      empty.textContent = workflow ? q ? t('No matching runs') : t('No archived runs')
        : q ? t('No matching chats') : t('No archived chats');
      list.append(empty);
    } else if (rows.length > limit) {
      const more = document.createElement('button'); more.textContent = t('Show more');
      more.onclick = () => { limit += 50; render(); }; list.append(more);
    }
    sync();
  };
  form.onchange = sync;
  form.onsubmit = e => {
    e.preventDefault();
    if (!busy && current && form.reportValidity()) {
      const read = (key: string) => input(key).checked ? input(key+'-count').valueAsNumber : 0;
      request('policy', {keep:read('keep'), purge:read('purge')});
    }
  };
  search.oninput = () => { limit = 50; render(); };
  return {
    setActive(value: boolean, reset = false) {
      if (value === active && !reset) return;
      active = value; current = undefined; revision++; busy = false; limit = 50;
      list.replaceChildren(); search.value = ''; status.textContent = '';
      if (active) select(kind);
    },
    receive(requestId: number, data: ArchiveResult) {
      if (!active || requestId !== revision || (data.kind && data.kind !== kind)) return;
      busy = false;
      if (data.error) { status.textContent = data.error; sync(); return; }
      current = data;
      for (const name of ['keep', 'purge'] as const) {
        input(name).checked = !!data.policy[name];
        input(name+'-count').value = String(data.policy[name] || 30);
      }
      render();
    }
  };
}
