import { createIcons, Eye, Workflow, PanelLeft, FileText, CodeXml, PanelRight, SlidersHorizontal, Calculator, Play, Square, History, RefreshCw } from 'lucide';
import './board.css';

createIcons({ icons: { Eye, Workflow, PanelLeft, FileText, CodeXml, PanelRight, SlidersHorizontal, Calculator, Play, Square, History, RefreshCw } });
const $ = id => document.getElementById(id);
const bridge = window.steamHarnessKanban;
const text = {
  readonly: ['只读预览', 'Preview'],
  workspace: ['工作区', 'Workspace'], run: ['单次运行', 'Run'], controls: ['运行控制', 'Run controls'],
  topic: ['主题', 'Topic'], steps: ['报告段数', 'Sections'], review: ['生成前人工确认', 'Review before generating'],
  estimate: ['估算', 'Estimate'], start: ['生成报告', 'Generate'], stop: ['停止运行', 'Stop run'], refresh: ['刷新', 'Refresh'],
  output: ['运行快照', 'Run snapshot'], history: ['运行记录', 'Runs'], empty: ['暂无运行记录', 'No runs yet'],
  sample: ['每周简报', 'Weekly report'], running: ['运行中', 'Running'], success: ['已完成', 'Completed'], failed: ['失败', 'Failed'],
  waiting_for_input: ['等待确认', 'Waiting for input'], aborted: ['已停止', 'Stopped'], timed_out: ['超时', 'Timed out'], interrupted: ['中断', 'Interrupted'],
  unavailable: ['请在 Studio 或本地 CLI Web 中打开项目。', 'Open the project in Studio or local CLI Web.'],
};
let zh = navigator.language.startsWith('zh');
const t = key => text[key]?.[zh ? 0 : 1] ?? key;
const narrow = matchMedia('(max-width:840px)');
function sidebar(open) { $('side').hidden = !open; $('controls').setAttribute('aria-expanded', String(open)); }
sidebar(!narrow.matches);
narrow.addEventListener('change', () => sidebar(!narrow.matches));
$('controls').onclick = () => sidebar($('side').hidden);
$('steps').oninput = () => $('amount').textContent = $('steps').value;

let workflow, run, view, activeId, mode = 'workspace', busy = false, generation = 0;
function error(reason) { $('error').hidden = false; $('error').textContent = reason.message; }
function controls() {
  $('stop').disabled = busy || !run || run.id !== activeId;
  $('start').disabled = busy || !workflow || !!activeId || !$('topic').value.trim();
  $('preview').disabled = busy || !workflow || !$('topic').value.trim();
  document.querySelector('[data-mode=preview]').disabled = document.querySelector('[data-mode=run]').disabled = !run;
}
function action(task) {
  return async () => {
    if (busy) return;
    busy = true; controls(); $('error').hidden = true;
    try { await task(); } catch (reason) { error(reason); } finally { busy = false; controls(); }
  };
}
async function show(next) {
  view?.dispose();
  view = undefined;
  if (next !== 'api') view = await workflow.mount($('native'), { mode: next, runId: run?.id });
  mode = next;
  $('native').hidden = mode === 'api'; $('output').hidden = mode !== 'api';
  for (const button of document.querySelectorAll('[data-mode]')) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  if (mode === 'api') await output();
}
async function output() {
  const current = run, version = ++generation;
  const data = current ? await current.page() : await workflow.list();
  if (version === generation && mode === 'api') $('output').querySelector('pre').textContent = JSON.stringify(data, null, 2);
}
async function select(next, layout) {
  run?.dispose(); run = next;
  let last;
  run.subscribe(state => {
    if (run !== next) return;
    $('status').textContent = t(state.status);
    if (last !== state.status) { last = state.status; void history().catch(error); }
    if (mode === 'api') void output().catch(error);
  });
  if (narrow.matches) sidebar(false);
  await show(layout);
}
let listing = 0;
async function history() {
  const version = ++listing;
  const list = await workflow.list();
  if (version !== listing) return;
  activeId = list.activeRunId;
  $('runs').replaceChildren(...list.runs.map(item => {
    const button = document.createElement('button'), label = document.createElement('span'), status = document.createElement('small');
    label.textContent = button.title = item.title; status.textContent = t(item.status);
    button.append(label, status); button.setAttribute('aria-current', String(item.id === run?.id));
    button.onclick = action(async () => select(await workflow.open(item.id), mode === 'api' ? 'api' : 'run'));
    return button;
  }));
  if (!list.runs.length) $('runs').textContent = t('empty');
  controls();
}
const params = () => ({ topic: $('topic').value.trim(), steps: Number($('steps').value) });
$('topic').oninput = controls;
$('preview').onclick = action(async () => {
  const estimate = await workflow.call('preview', params());
  $('estimate').textContent = estimate.items[0].content;
});
$('start').onclick = action(async () => {
  const next = await workflow.start('generate', { ...params(), review: $('review').checked }, { title: params().topic });
  await select(next, mode === 'api' ? 'api' : 'run');
});
$('stop').onclick = action(() => run.stop());
$('refresh').onclick = action(history);
for (const button of document.querySelectorAll('[data-mode]')) button.onclick = action(() => show(button.dataset.mode));
window.addEventListener('pagehide', () => { run?.dispose(); view?.dispose(); });
async function init() {
  if (bridge) zh = (await bridge.getRuntimeLocale()) === 'zh-CN';
  document.documentElement.lang = zh ? 'zh-CN' : 'en';
  for (const element of document.querySelectorAll('[data-text]')) element.textContent = t(element.dataset.text);
  for (const element of document.querySelectorAll('[data-label]')) element.ariaLabel = element.title = t(element.dataset.label);
  $('topic').value = t('sample');
  if (!bridge?.entries.workflow) throw new Error(t('unavailable'));
  workflow = bridge.entries.workflow('analysis');
  await history();
  await show('workspace');
}
void action(init)();
