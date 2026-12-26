import { ports } from './ports.js';
import { chatTarget, describe, execute, mountReference, routes, types } from './calls.js';
import { labels } from './labels.js';

const $ = id => document.getElementById(id);
const api = window.steamHarnessKanban;
const records = new Map();
const cells = new Map();
const lifetime = new AbortController();
let selected = routes[0], batch, atlas, viewer, zh = navigator.language.startsWith('zh');
const t = key => labels[key][zh ? 0 : 1];
const args = () => ({ port: $('port').value, tons: Number($('tons').value) });

const icons = {
  kanban: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M8 8v8m4-8v4m4-4v6"/>',
  workflow: '<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/><path d="M6.5 10v4a3.5 3.5 0 0 0 3.5 3.5h4"/>',
  bot: '<path d="M12 8V4H8"/><rect x="4" y="8" width="16" height="12" rx="2"/><path d="M2 14h2m16 0h2m-7-1v2m-6-2v2"/>',
  play: '<path d="M6 4v16l13-8z" fill="currentColor"/>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor"/>',
  cpu: '<rect x="5" y="5" width="14" height="14" rx="2"/><path d="M9 2v3m6-3v3m0 14v3m-6-3v3M2 9h3m-3 6h3m14 0h3m-3-6h3M9 9h6v6H9z"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.2"/>',
  back: '<path d="M20 12H4m7-7-7 7 7 7"/>',
  expand: '<path d="M14 4h6v6m0-6-9 9m-1-8H5v14h14v-5"/>',
  idle: '<circle cx="12" cy="12" r="7.5"/>',
  running: '<path d="M12 3a9 9 0 1 1-9 9"/>',
  success: '<circle cx="12" cy="12" r="10" fill="currentColor" stroke="none"/><path d="m7 12 3 3 7-7" stroke="var(--paper)" stroke-width="2.5"/>',
  waiting: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  aborted: '<circle cx="12" cy="12" r="9"/><path d="m6 6 12 12"/>',
  failed: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5m0 4v.2"/>',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = icons[name];
  return svg;
}

function badge(type, name = types[type]) {
  const el = document.createElement('span');
  el.className = 'badge ' + type;
  el.append(icon(type), name);
  return el;
}

function buildMatrix() {
  for (const type of Object.keys(types)) $('routes').append(badge(type));
  for (const route of routes) {
    if (route.to === 'kanban') $('routes').append(badge(route.from));
    const cell = document.createElement('button');
    cell.dataset.route = route.id;
    const title = document.createElement('strong');
    title.textContent = t(route.id);
    const method = document.createElement('span');
    method.textContent = route.method + '()';
    cell.append(title, method);
    cell.onclick = () => {
      selected = route;
      $('receipt').open = false;
      render();
      if (matchMedia('(max-width: 820px)').matches) $('detail').scrollIntoView({ block: 'nearest' });
    };
    $('routes').append(cell);
    $('meter').append(document.createElement('i'));
    cells.set(route.id, cell);
  }
}

function render() {
  const busy = Boolean(batch);
  for (const id of ['port', 'tons', 'one', 'local', 'all']) $(id).disabled = busy || !api?.entries;
  $('stop').hidden = !busy;
  $('stop').disabled = batch?.signal.aborted ?? false;
  $('stop').lastElementChild.textContent = t($('stop').disabled ? 'stopping' : 'stop');
  $('all').hidden = busy;
  let passed = 0;
  for (const [index, route] of routes.entries()) {
    const cell = cells.get(route.id);
    const status = records.get(route.id)?.status ?? 'idle';
    if (status === 'success') passed++;
    if (cell.dataset.status !== status) {
      cell.dataset.status = $('meter').children[index].dataset.status = status;
      cell.querySelector('svg')?.remove();
      cell.append(icon(status));
      cell.title = `${types[route.from]} → ${types[route.to]} · ${t(route.id)} · ${t(status)}`;
      cell.setAttribute('aria-label', cell.title);
    }
    cell.setAttribute('aria-pressed', String(selected === route));
  }
  $('count').textContent = `${passed} / 9 ${t('done')}`;
  const record = records.get(selected.id);
  const status = record?.status ?? 'idle';
  $('state').dataset.status = status;
  $('state').replaceChildren(icon(status), t(status));
  const arrow = document.createElement('span');
  arrow.textContent = '→';
  $('path').replaceChildren(badge(selected.from, selected.caller), arrow, badge(selected.to, selected.target));
  $('about').textContent = labels.about[selected.id][zh ? 0 : 1];
  $('sample').textContent = describe(selected, args(), zh);
  $('duration').textContent = record?.elapsed == null ? '' : record.elapsed + ' ms';
  $('output').dataset.status = status;
  $('output').textContent = record?.text || t(status === 'idle' ? 'pending' : status);
  $('receipt').hidden = !record?.ref && !record?.data;
  $('payload').textContent = JSON.stringify({ ...record?.ref, target: record?.related, result: record?.data }, null, 2);
  $('open').hidden = !record?.ref;
  $('open').disabled = busy;
  if (record?.ref) $('open').lastElementChild.textContent = labels.open[record.ref.kind][zh ? 0 : 1];
  $('one').lastElementChild.textContent = t(record ? 'retry' : 'execute');
}

async function showPort(input) {
  $('skyStatus').hidden = false;
  $('skyStatus').textContent = t('loading');
  try {
    atlas ??= await api.entries.kanban('atlas').mount($('atlas'), { signal: lifetime.signal });
    await atlas.invoke('focusPort', input);
    $('skyStatus').hidden = true;
  } catch (error) {
    await atlas?.dispose();
    atlas = undefined;
    throw error;
  }
}

async function run(list) {
  if (batch || !api?.entries) return;
  const input = args();
  batch = new AbortController();
  const { signal } = batch;
  for (const route of list) records.delete(route.id);
  $('receipt').open = false;
  try {
    for (const route of list) {
      if (signal.aborted) break;
      selected = route;
      const start = performance.now();
      const record = { status: 'running' };
      records.set(route.id, record);
      render();
      try {
        const result = await execute(api.entries, route, input, zh, signal, ref => record.ref = ref);
        if (route.id === 'kanban-kanban') await showPort(input);
        Object.assign(record, result, { status: 'success' });
      } catch (error) {
        const waiting = ['waiting_for_input', 'paused'].includes(error.status);
        record.status = signal.aborted || error.status === 'aborted' ? 'aborted' : waiting ? 'waiting' : 'failed';
        const help = waiting ? t('waitHelp') : route.model ? t('modelHelp') : '';
        record.text = record.status === 'aborted' ? t('aborted') : [error.message, help].filter(Boolean).join('\n');
        if (route.id === 'kanban-kanban') {
          $('skyStatus').textContent = t('atlasError');
          $('skyStatus').hidden = false;
        }
        if (waiting) break;
      } finally {
        record.elapsed = Math.round(performance.now() - start);
      }
    }
  } finally {
    batch = undefined;
    if (!lifetime.signal.aborted) render();
  }
}

function back() {
  viewer?.abort();
  viewer = undefined;
  $('native').replaceChildren();
  $('viewer').hidden = true;
  $('console').hidden = false;
  render();
  $('open').focus();
}

async function showNative(target = false) {
  const record = records.get(selected.id);
  const ref = target ? record.related : record.ref;
  viewer?.abort();
  viewer = new AbortController();
  const { signal } = viewer;
  const container = document.createElement('div');
  $('console').hidden = true;
  $('viewer').hidden = false;
  $('heading').textContent = `${types[ref.kind]} · ${ref.entry}`;
  $('native').replaceChildren(container);
  $('viewStatus').textContent = t('loading');
  $('links').hidden = true;
  $('heading').hidden = false;
  $('back').focus();
  try {
    const view = await mountReference(api.entries, ref, args(), container, signal);
    if (signal.aborted) return void view.dispose();
    signal.addEventListener('abort', () => void view.dispose(), { once: true });
    $('viewStatus').textContent = '';
    if (selected.from === 'bot' && !target) {
      record.related = chatTarget(view, selected, ref.requestId);
    }
    if (record.related) {
      $('heading').hidden = true;
      $('links').hidden = false;
      $('sourceView').replaceChildren(badge(selected.from, selected.caller));
      $('targetView').replaceChildren(badge(selected.to, selected.target));
      $('sourceView').setAttribute('aria-pressed', String(!target));
      $('targetView').setAttribute('aria-pressed', String(target));
    }
  } catch (error) {
    if (!signal.aborted) $('viewStatus').textContent = t('viewError') + ' ' + error.message;
  }
}

async function init() {
  if (api) zh = await api.getRuntimeLocale().catch(() => 'en') === 'zh-CN';
  document.documentElement.lang = zh ? 'zh-CN' : 'en';
  for (const node of document.querySelectorAll('[data-icon]')) node.replaceWith(icon(node.dataset.icon));
  for (const node of document.querySelectorAll('[data-text]')) node.textContent = t(node.dataset.text);
  for (const port of ports) $('port').add(new Option(zh ? port.zh : port.en, port.code));
  for (const n of [8, 16, 24, 32, 40]) $('tons').add(new Option(n + ' t', n));
  $('tons').value = '16';
  buildMatrix();
  $('one').onclick = () => run([selected]);
  $('local').onclick = () => run(routes.filter(route => !route.model));
  $('all').onclick = () => run(routes);
  $('stop').onclick = () => { batch?.abort(); render(); };
  $('open').onclick = () => showNative();
  for (const id of ['sourceView', 'targetView']) {
    $(id).onclick = () => {
      if ($(id).getAttribute('aria-pressed') === 'false') return showNative(id === 'targetView');
    };
  }
  $('back').onclick = back;
  $('port').onchange = $('tons').onchange = () => {
    records.clear();
    $('skyStatus').hidden = false;
    $('skyStatus').textContent = t('loading');
    return run([routes[0]]);
  };
  if (api?.entries) await run([routes[0]]);
  else {
    render();
    $('skyStatus').textContent = t('missing');
  }
}
window.addEventListener('pagehide', () => {
  lifetime.abort();
  batch?.abort();
  viewer?.abort();
});
window.addEventListener('steamharness:kanban-configuration-change', () => location.reload());
void init();
