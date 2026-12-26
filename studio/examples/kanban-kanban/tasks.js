import { createIcons, Circle, CircleDot, CircleCheck, Check } from 'lucide';
import './board.css';
const api = window.steamHarnessKanban;
let selected = null;
const nodes = new Map();
const ready = (async () => {
  const locale = await api.getRuntimeLocale(); document.documentElement.lang = locale;
  const presentation = api.getPresentation();
  const tasks = presentation.mode === 'card' ? presentation.params.tasks :
    (await api.entries.kanban('tasks').call('tasks.list',{locale})).tasks;
  const labels = locale === 'zh-CN' ? ['待处理','进行中','已完成'] : ['To do','In progress','Done'];
  for (const [stage,label] of labels.entries()) {
    const column = document.createElement('section'), heading = document.createElement('h2');
    const items = tasks.filter(item => item.stage === stage);
    heading.innerHTML = `<i data-lucide="${['circle','circle-dot','circle-check'][stage]}"></i>${label}<small>${items.length}</small>`;
    column.append(heading); document.getElementById('columns').append(column);
    for (const task of items) {
      const node = document.createElement('button'), title = document.createElement('strong');
      node.dataset.id = task.id; node.setAttribute('aria-pressed','false');
      const code = document.createElement('span'), team = document.createElement('small');
      code.textContent = task.id; title.textContent = task.title; team.textContent = task.team;
      const check = document.createElement('i'); check.dataset.lucide = 'check';
      node.append(code, check, title, team); node.onclick = () => select(task.id);
      column.append(node); nodes.set(task.id,{task,node});
    }
  }
  createIcons({icons:{Circle,CircleDot,CircleCheck,Check}});
})();
ready.catch(error => { const alert = document.getElementById('error'); alert.hidden = false; alert.textContent = error.message; });
function select(id) {
  const item = nodes.get(id);
  if (!item) throw new Error('Unknown task.');
  selected?.node.setAttribute('aria-pressed','false'); selected = item;
  item.node.setAttribute('aria-pressed','true'); item.node.scrollIntoView({block:'nearest'});
  return item.task;
}
api.methods.register({name:'focusTask',description:'Select a sprint task',inputSchema:{type:'object',properties:{id:{type:'string'}},required:['id']}},
  async ({id},{signal}) => { await ready; signal.throwIfAborted(); return select(id); });
api.methods.register({name:'selection',description:'Read the selected task',readOnly:true,inputSchema:{type:'object'}}, () => selected?.task ?? null);
