import {createIcons,PanelsTopLeft,Circle,CircleDot,CircleCheck,Check} from 'lucide';
import './board.css';
const api = window.steamHarnessKanban;
function showCode() {
  const {instanceId} = api.getPresentation();
  document.querySelector('#page').textContent = instanceId ? '@' + instanceId.slice(0,8) : '';
}
showCode();
window.addEventListener('steamharness:kanban-presentation-change',showCode);
const tasks = new Map();
let selected;
function select(id) {
  const item = tasks.get(id);
  if (!item) throw new Error(document.documentElement.lang === 'zh-CN' ? '未找到该任务。' : 'Unknown task.');
  selected?.button.setAttribute('aria-pressed','false');
  item.button.setAttribute('aria-pressed','true');
  item.button.scrollIntoView({block:'nearest'});
  document.querySelector('output').textContent = id;
  selected = item;
  return item.task;
}
const ready = (async () => {
  const locale = await api.getRuntimeLocale(), zh = locale === 'zh-CN';
  document.documentElement.lang = locale;
  document.querySelector('h1').textContent = zh ? '本周迭代' : 'Weekly sprint';
  // The run card can also read this operation because it is declared readOnly.
  const data = await api.entries.workflow('api').call('list',{locale});
  const labels = zh ? ['待处理','进行中','已完成'] : ['To do','In progress','Done'];
  for (const [stage,label] of labels.entries()) {
    const items = data.tasks.filter(task => task.stage === stage);
    const column = document.createElement('section');
    column.innerHTML = `<h2><i data-lucide="${['circle','circle-dot','circle-check'][stage]}"></i>${label}<small>${items.length}</small></h2>`;
    for (const task of items) {
      const button = document.createElement('button');
      button.dataset.id = task.id; button.setAttribute('aria-pressed','false');
      button.innerHTML = '<span></span><i data-lucide="check"></i><strong></strong><small></small>';
      button.querySelector('span').textContent = task.id;
      button.querySelector('strong').textContent = task.title;
      button.querySelector('small').textContent = task.team;
      button.onclick = () => select(task.id);
      tasks.set(task.id,{button,task}); column.append(button);
    }
    document.querySelector('main').append(column);
  }
  createIcons({icons:{PanelsTopLeft,Circle,CircleDot,CircleCheck,Check}});
})();
ready.catch(error => { const alert = document.querySelector('p'); alert.hidden = false; alert.textContent = error.message; });
api.methods.register({name:'focusTask',description:'Select a sprint task by its exact task ID on this board.',
  inputSchema:{type:'object',properties:{id:{type:'string'}},required:['id'],additionalProperties:false}},
  async ({id},{signal}) => { await ready; signal.throwIfAborted(); return select(id); });
api.methods.register({name:'selection',description:'Read the selected task.',readOnly:true,inputSchema:{type:'object'}},() => selected?.task ?? null);
