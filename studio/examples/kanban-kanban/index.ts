import type { RuntimeApi } from 'steamharness/runtime-api';
declare const steamharness: RuntimeApi;

const tasks = [
  ['UX-12', 0, '移动端导航', 'Mobile navigation', 'Design'],
  ['UI-18', 0, '空状态插图', 'Empty states', 'Design'],
  ['QA-21', 0, '多语言回归', 'Locale checks', 'QA'],
  ['UI-14', 1, '深色主题', 'Dark theme', 'Web'],
  ['UX-16', 1, '快捷键提示', 'Keyboard shortcuts', 'Web'],
  ['QA-06', 2, '触屏交互', 'Touch gestures', 'QA'],
  ['UI-09', 2, '图标对齐', 'Icon alignment', 'Design'],
] as const;
const catalog = steamharness.defineProject({
  name: 'sprint',
  async run(input: {errCode:number; errMessage:string; locale:string}) {
    return { errCode:0, errMessage:'', tasks:tasks.map(([id,stage,zh,en,team]) => ({id,stage,title:input.locale === 'zh-CN' ? zh : en,team})) };
  },
});
export const executor = steamharness.defineExecutor({
  projectType:'workflow', defaultEntrypoint:'list', entrypoints:[steamharness.defineEntrypoint({
    id:'list', title:'Sprint tasks', readOnly:true, workflow:catalog,
    params:[{name:'locale',flag:'--locale',type:'string',defaultValue:'en'}],
    createInput: ({paramValues}) => ({errCode:0,errMessage:'',locale:String(paramValues.locale)}),
  })],
});
