import type { RuntimeApi } from 'steamharness/runtime-api';
declare const steamharness: RuntimeApi;

const backlog = [
  ['UX-12',0,'移动端导航','Mobile navigation','Design'],
  ['QA-21',0,'多语言回归','Locale checks','QA'],
  ['UI-14',1,'深色主题','Dark theme','Web'],
  ['UX-16',1,'快捷键提示','Keyboard shortcuts','Web'],
  ['QA-06',2,'触屏交互','Touch gestures','QA'],
  ['UI-09',2,'图标对齐','Icon alignment','Design'],
] as const;
const sprint = steamharness.defineProject({
  name:'sprint',
  async run(input:{errCode:number;errMessage:string;locale:string;team:string}) {
    const tasks = backlog.filter(row => !input.team || row[4] === input.team)
      .map(([id,stage,zh,en,team]) => ({id,stage,title:input.locale === 'zh-CN' ? zh : en,team}));
    return {errCode:0,errMessage:'',tasks};
  },
});
export const executor = steamharness.defineExecutor({
  projectType:'workflow',defaultEntrypoint:'list',entrypoints:[steamharness.defineEntrypoint({
    id:'list',title:'List sprint tasks',description:'Read the current sprint, optionally filtered by team.',workflow:sprint,readOnly:true,
    params:[{name:'locale',flag:'--locale',type:'string',defaultValue:'en'},
      {name:'team',flag:'--team',type:'string',description:'Filter by Design, Web or QA.'}],
    createInput:({paramValues}) => ({errCode:0,errMessage:'',locale:String(paramValues.locale),team:String(paramValues.team ?? '')}),
  })],
});
