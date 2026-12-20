import { t } from './localization';

interface ArchiveRow { groupId: string; id: string; name: string; title: string; archived: number }
interface ArchiveResult { scope: string; policy: { keep: number; purge: number }; rows: ArchiveRow[]; error?: string }

export function createArchiveSettings(root: HTMLElement, send: (message: unknown) => void) {
  const control = (id: string, label: string, description: string) => `
    <div class="setting-row archive-setting">
      <div><label for="archive-${id}">${label}</label><p class="muted">${description}</p></div>
      <div class="archive-controls">
        <input id="archive-${id}-count" type="number" min="1" max="100000" step="1" value="30" aria-label="${label}" required>
        <input id="archive-${id}" type="checkbox" role="switch">
      </div>
    </div>`;
  root.innerHTML = `
    <form class="archive-policy">
      ${control('keep',t('Auto-archive chats'),t('Keep this many recent chats per Bot. Pinned and busy chats are excluded.'))}
      ${control('purge',t('Permanent cleanup'),t('Keep this many archived chats per Bot. Older archives are permanently deleted.'))}
      <div class="archive-apply"><span role="status"></span><button type="submit" class="primary">${t('Save')}</button></div>
    </form>
    <div class="archive-search"><input type="search" placeholder="${t('Search archived chats')}" aria-label="${t('Search archived chats')}"></div>
    <ul class="archive-list"></ul>`;
  const form = root.querySelector('form')!;
  const list = root.querySelector('ul')!;
  const search = root.querySelector<HTMLInputElement>('input[type=search]')!;
  const status = root.querySelector<HTMLElement>('[role=status]')!;
  const input = (id: string) => root.querySelector<HTMLInputElement>('#archive-' + id)!;
  let current: ArchiveResult | undefined;
  let active = false, busy = false, revision = 0, limit = 50;
  const sync = () => {
    for (const name of ['keep', 'purge']) {
      input(name).disabled = busy || !current;
      input(name + '-count').disabled = busy || !current || !input(name).checked;
    }
    form.querySelector('button')!.disabled = busy || !current;
    for (const button of list.querySelectorAll('button')) button.disabled = busy;
  };
  const request = (action: string, fields: Record<string, unknown> = {}) => {
    busy = true; sync(); status.textContent = '';
    send({type:'settings-archive', action, requestId:++revision, scope:current?.scope, ...fields});
  };
  const render = () => {
    list.replaceChildren();
    if (!current) return;
    const q = search.value.trim().toLocaleLowerCase();
    const rows = current.rows.filter(row => (row.name + ' ' + row.title).toLocaleLowerCase().includes(q));
    for (const row of rows.slice(0,limit)) {
      const item = document.createElement('li'), info = document.createElement('div');
      const title = document.createElement('strong'), detail = document.createElement('small');
      title.textContent = row.title || t('New conversation');
      detail.textContent = row.name + ' · ' + new Date(row.archived).toLocaleString();
      info.append(title, detail);
      const restore = document.createElement('button');
      restore.className = 'secondary'; restore.textContent = t('Restore chat');
      restore.onclick = () => request('restore', {groupId:row.groupId, id:row.id});
      item.append(info,restore); list.append(item);
    }
    if (!rows.length) {
      const empty = document.createElement('li'); empty.className = 'muted';
      empty.textContent = q ? t('No matching chats') : t('No archived chats');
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
      if (active) request('list');
    },
    receive(requestId: number, data: ArchiveResult) {
      if (!active || requestId !== revision) return;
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
