import { createIcons, Eye, PanelsTopLeft, PanelTop, Columns2, CodeXml, RefreshCw, Scan, MousePointerClick } from 'lucide';
import './board.css';
createIcons({icons:{ Eye, PanelsTopLeft, PanelTop, Columns2, CodeXml, RefreshCw, Scan, MousePointerClick }});
const $ = id => document.getElementById(id);
const api = window.steamHarnessKanban;
const board = api.entries.kanban('tasks');
const labels = {
  readonly:['只读预览','Preview'],
  sprint:['本周迭代','Weekly sprint'], one:['单看板','Board'], two:['对照','Compare'], reload:['重新加载','Reload'],
  target:['目标看板','Target board'], task:['任务','Task'], focus:['定位','Focus'], read:['读取选中项','Read selection'],
  empty:['未选中任务','No task selected'], unavailable:['请在 Studio 或本地 CLI Web 打开项目','Open the project in Studio or local CLI Web'],
};
let mode = 'one', views = [], busy = false, locale = 'en';
const t = key => labels[key][locale === 'zh-CN' ? 0 : 1];
function run(task) {
  return async () => {
    if (busy) return;
    busy = true; $('error').hidden = true;
    const controls = document.querySelectorAll('button,select');
    for (const control of controls) control.disabled = true;
    try { await task(); } catch (e) { $('error').hidden = false; $('error').textContent = `${t('unavailable')} · ${e.code || e.message}`; }
    finally { busy = false; for (const control of controls) control.disabled = false; }
  };
}
async function release() {
  const old = views; views = [];
  await Promise.all(old.map(view => view.dispose()));
}
window.addEventListener('pagehide', () => void release());
async function show(next) {
  await release(); mode = next; $('result').textContent = ''; $('data').textContent = '';
  $('views').hidden = $('tools').hidden = next === 'api'; $('data').hidden = next !== 'api'; $('second').hidden = next !== 'two';
  for (const button of document.querySelectorAll('[data-mode]')) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  // The method works before either view exists, and when only the data tab is visible.
  const {tasks} = await board.call('tasks.list',{locale});
  $('data').textContent = JSON.stringify(tasks,null,2);
  if (next === 'api') return;
  if (next === 'preview') {
    $('tools').hidden = true;
    views = [await board.mount($('first'), {mode:'preview',params:{tasks}})];
    return;
  }
  $('task').replaceChildren(...tasks.map(task => new Option(`${task.id} · ${task.title}`,task.id)));
  $('target').hidden = next === 'one'; $('target').replaceChildren(new Option('A','0'),new Option('B','1'));
  const lifetime = new AbortController();
  try {
    views = await Promise.all((next === 'two' ? ['first','second'] : ['first']).map(id => board.mount($(id),{signal:lifetime.signal})));
    await Promise.all(views.map((view,index) => view.invoke('focusTask',{id:tasks[index ? 3 : 0].id})));
  } catch (error) { lifetime.abort(); await release(); throw error; }
}
const selected = () => views[Number($('target').value)];
$('focus').onclick = run(async () => { $('result').textContent = (await selected().invoke('focusTask',{id:$('task').value})).title; });
$('read').onclick = run(async () => { $('result').textContent = (await selected().invoke('selection'))?.title ?? t('empty'); });
$('reload').onclick = run(() => show(mode));
for (const button of document.querySelectorAll('[data-mode]')) button.onclick = run(() => show(button.dataset.mode));
void run(async () => {
  locale = await api.getRuntimeLocale(); document.documentElement.lang = locale;
  for (const node of document.querySelectorAll('[data-text]')) node.textContent = t(node.dataset.text);
  for (const node of document.querySelectorAll('[data-label]')) node.ariaLabel = node.title = t(node.dataset.label);
  await show('one');
})();
