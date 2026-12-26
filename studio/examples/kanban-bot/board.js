import { createIcons, Eye, Bot, MessageSquare, PanelLeft, PanelRight, CodeXml, SlidersHorizontal, Plus, NotebookPen, Square, RotateCcw, Send, Activity, ListX } from 'lucide';
import './board.css';

createIcons({ icons: { Eye, Bot, MessageSquare, PanelLeft, PanelRight, CodeXml, SlidersHorizontal, Plus, NotebookPen, Square, RotateCcw, Send, Activity, ListX } });
const $ = id => document.getElementById(id);
const bridge = window.steamHarnessKanban;
const bot = bridge?.entries.bot('assistant');
const copy = {
  readonly: ['只读预览', 'Preview'],
  conversation: ['单会话', 'Chat'], workspace: ['工作区', 'Workspace'], snapshot: ['会话快照', 'Session snapshot'],
  controls: ['Bot 控制', 'Bot controls'], sessions: ['选择会话', 'Select chat'], create: ['新建会话', 'New chat'],
  messages: ['消息', 'Messages'], queued: ['排队中', 'Queued'], events: ['事件记录', 'Events'], clear: ['清空事件', 'Clear events'],
  input: ['API 消息', 'API message'], draft: ['写入原生草稿', 'Set native draft'], stop: ['停止', 'Stop'],
  retry: ['重试上一次回复', 'Retry last response'], send: ['发送', 'Send'], connect: ['重新连接', 'Reconnect'],
  unavailable: ['请在本地 Studio 或 CLI Web 中打开项目。', 'Open the project in Studio or local CLI Web.'],
  readOnly: ['只读', 'Read-only'], running: ['运行中', 'Running'], idle: ['就绪', 'Ready'], waiting: ['等待输入', 'Waiting for input'],
  empty: ['新会话', 'New chat'], selected: ['已切换会话', 'Chat selected'], failed: ['连接失败', 'Connection failed'],
};
let zh = navigator.language.startsWith('zh');
const t = key => copy[key][zh ? 0 : 1];
const narrow = matchMedia('(max-width:840px)');
const sidebar = visible => { $('side').hidden = !visible; $('controls').setAttribute('aria-expanded', String(visible)); };
sidebar(!narrow.matches);
narrow.addEventListener('change', () => sidebar(!narrow.matches));
$('controls').onclick = () => sidebar($('side').hidden);
$('clear').onclick = () => $('events').replaceChildren();

let client, view, lifetime, previous, mode = 'conversation', busy = false, switching = false, listVersion = 0;
function event(label) {
  const row = document.createElement('li'), time = document.createElement('time');
  time.textContent = new Date().toLocaleTimeString(zh ? 'zh-CN' : 'en', { hour12: false });
  row.append(label, time); $('events').prepend(row);
  if ($('events').children.length > 40) $('events').lastChild.remove();
}
function failure(error) {
  $('error').textContent = error.message || t('failed'); $('error').hidden = false; sidebar(true);
}
function controls() {
  const locked = busy || !previous || previous.readOnly;
  $('draft').disabled = locked;
  $('send').disabled = locked || !$('text').value.trim();
  $('create').disabled = $('sessions').disabled = busy || !client;
  $('stop').disabled = locked || !previous.running;
  $('retry').disabled = locked || previous.running || !previous.messages.some(m => m.role === 'assistant');
}
async function sessions() {
  const version = ++listVersion, rows = await bot.list();
  if (version !== listVersion || !client) return;
  $('sessions').replaceChildren(...rows.map(row => new Option(row.title || t('empty'), row.conversationId)));
  $('sessions').value = client.conversationId;
}
function update(state) {
  const status = state.readOnly ? 'readOnly' : state.messages.some(m => m.pendingInput) ? 'waiting' : state.running ? 'running' : 'idle';
  if (previous?.conversationId !== state.conversationId || previous.title !== state.title) {
    void sessions().catch(failure); event(t('selected'));
  }
  if ($('status').textContent !== t(status)) event(t(status));
  $('status').textContent = t(status); $('count').textContent = state.messages.length; $('queued').textContent = state.queue.length;
  if (mode === 'api') $('output').querySelector('pre').textContent = JSON.stringify(state, null, 2);
  previous = state; controls();
}
async function layout(next) {
  if (switching || !client) return;
  const current = client;
  switching = true;
  try {
    if (mode === 'preview' || next === 'preview') { view?.dispose(); view = undefined; }
    if (next === 'api') { view?.dispose(); view = undefined; }
    else if (view) await view.setMode(next);
    else {
      const requestId = next === 'preview' ? current.snapshot().messages.findLast(m => m.role === 'assistant')?.requestId : undefined;
      const mounted = await current.mount($('native'), { mode: next, requestId });
      if (current !== client) { mounted.dispose(); return; }
      view = mounted;
    }
    if (current !== client) return;
    mode = next;
    $('native').hidden = mode === 'api'; $('output').hidden = mode !== 'api';
    for (const button of document.querySelectorAll('[data-mode]')) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
    update(current.snapshot());
  } finally { switching = false; }
}
function action(task) {
  return async () => {
    if (!client || busy) return;
    busy = true; controls(); $('error').hidden = true;
    try { await task(); } catch (error) { failure(error); } finally { busy = false; controls(); }
  };
}
for (const button of document.querySelectorAll('[data-mode]')) button.onclick = action(() => layout(button.dataset.mode));
$('text').oninput = controls;
$('send').onclick = action(async () => {
  const text = $('text').value;
  const receipt = await client.send(text);
  if ($('text').value === text) $('text').value = '';
  event(`send · ${receipt.requestId.slice(0, 8)}`);
});
$('draft').onclick = action(() => client.setDraft($('text').value));
$('stop').onclick = action(() => client.stop());
$('retry').onclick = action(() => client.retry(previous.messages.findLast(m => m.role === 'assistant').id));
$('create').onclick = action(() => client.create());
$('sessions').onchange = action(() => client.select($('sessions').value));
function release() {
  lifetime?.abort(); client = view = previous = undefined; listVersion++;
  $('output').querySelector('pre').textContent = ''; $('sessions').replaceChildren(); $('events').replaceChildren();
}
async function connect() {
  release(); const { signal } = lifetime = new AbortController();
  $('notice').hidden = false; $('connect').hidden = true; $('error').hidden = true;
  try {
    if (bridge) zh = (await bridge.getRuntimeLocale()) === 'zh-CN';
    document.documentElement.lang = zh ? 'zh-CN' : 'en';
    for (const node of document.querySelectorAll('[data-text]')) node.textContent = t(node.dataset.text);
    for (const node of document.querySelectorAll('[data-label]')) node.title = node.ariaLabel = t(node.dataset.label);
    if (!bot) throw new Error(t('unavailable'));
    client = await bot.open({ conversationId: 'kanban-bot', locale: document.documentElement.lang, signal });
    client.subscribe(update, failure);
    await layout(mode);
    if (!signal.aborted) $('notice').hidden = true;
  } catch (error) {
    if (!signal.aborted) {
      $('notice').firstElementChild.textContent = `${t('unavailable')} ${error.code ?? ''}`; $('connect').hidden = false;
    }
  }
}
$('connect').onclick = connect;
window.addEventListener('pagehide', release);
window.addEventListener('steamharness:kanban-configuration-change', connect);
void connect();
