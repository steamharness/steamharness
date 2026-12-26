import type { RunOutputPayload } from 'steamharness';
import type { RuntimeApi } from 'steamharness/runtime-api';
declare const steamharness: RuntimeApi;

interface Input { errCode:number; errMessage:string; team:string; page:string; task:string }
interface Task { id:string; title:string }
const code = (id:string) => '@' + id.slice(0,8);
const output = (content:string) => steamharness.createOutputPayload({items:[{id:'summary',title:'Sprint',contentType:'text',content}]});

const overview = steamharness.defineProject<Input,RunOutputPayload>({
  name:'sprintSummary',async run({team},context) {
    const board = context.entries.kanban('tasks');
    const locale = steamharness.getRuntimeLocale(), zh = locale === 'zh-CN';
    const {tasks} = await board.call('tasks.list',{team,locale}) as {tasks:Task[]};
    const pages = await board.instances();
    const active = pages.length ? pages.map(page => code(page.instanceId)).join('  ') : (zh ? '暂无打开的看板' : 'No open boards');
    await context.ui.present(board,{title:zh ? '本周迭代' : 'Weekly sprint',preview:true});
    return output([`${team} · ${zh ? `${tasks.length} 项任务` : `${tasks.length} tasks`}`,
      ...tasks.map(task => `${task.id}  ${task.title}`), active].join('\n'));
  },
});

const locate = steamharness.defineProject<Input,RunOutputPayload>({
  name:'locateTask',async run({page,task},context) {
    const board = context.entries.kanban('tasks');
    const zh = steamharness.getRuntimeLocale() === 'zh-CN';
    await context.ui.present(board,{title:zh ? '本周迭代' : 'Weekly sprint',preview:false});
    const matches = (await board.instances()).filter(item => code(item.instanceId) === page);
    const unavailable = () => output(zh ? '页面编号已失效或不唯一，请重新选择。' : 'Page code expired or ambiguous. Choose a page again.');
    if (matches.length !== 1) return unavailable();
    const selected = matches[0]!;
    try {
      await board.invoke(selected,'focusTask',{id:task});
      return output(zh ? `${page} 已定位 ${task}` : `${page} selected ${task}`);
    } catch (error) {
      if ((error as {code?:string}).code === 'KANBAN_METHOD_INSTANCE_UNAVAILABLE') return unavailable();
      throw error;
    }
  },
});

export const executor = steamharness.defineExecutor({
  projectType:'workflow',defaultEntrypoint:'overview',entrypoints:[
    steamharness.defineEntrypoint({id:'overview',title:'Sprint overview',workflow:overview,
      params:[{name:'team',label:'Team',flag:'--team',type:'string',required:true,defaultValue:'QA',
        options:[{label:'QA',value:'QA'},{label:'Design',value:'Design'},{label:'Web',value:'Web'}]}],
      createInput:({paramValues})=>({errCode:0,errMessage:'',team:String(paramValues.team),page:'',task:''}),
    }),
    steamharness.defineEntrypoint({id:'locate',title:'Focus task',workflow:locate,
      params:[{name:'page',label:'Page code',flag:'--page',type:'string',required:true},
        {name:'task',label:'Task ID',flag:'--task',type:'string',required:true,defaultValue:'QA-06'}],
      createInput:({paramValues})=>({errCode:0,errMessage:'',team:'',page:String(paramValues.page).trim().toLowerCase(),task:String(paramValues.task).trim().toUpperCase()}),
    }),
  ],
});
