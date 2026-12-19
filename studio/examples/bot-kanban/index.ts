import type { RuntimeApi } from 'steamharness/runtime-api';
declare const steamharness: RuntimeApi;

export const executor = steamharness.defineBot({
  name: 'sprint-assistant', engine: 'llm',
  tools: [
    {name:'list_tasks',label:'List sprint tasks',enabled:true,autoApprove:true},
    {name:'focus_task',label:'Focus a task in the selected board',enabled:true,autoApprove:false},
  ],
  async prepareInput(input,context) {
    const board = context.entries.kanban('tasks');
    const pages = await board.instances();
    const codes = pages.map(page => '@' + page.instanceId.slice(0,8));
    const match = input.prompt.match(/@([a-f0-9]{8})\b/i)?.[1]?.toLowerCase();
    const selected = match ? pages.filter(page => page.instanceId.startsWith(match)) : [];
    const zh = /[\u4e00-\u9fff]/.test(input.prompt);
    const {tasks} = await board.call('tasks.list',{locale:zh ? 'zh-CN' : 'en'}) as {tasks:unknown[]};
    await context.ui.present(board,{title:zh ? '本周迭代' : 'Weekly sprint'});
    return {...input, page:selected.length === 1 ? selected[0] : undefined,
      systemPrompt:`Report sprint tasks in the user's language. Include the exact open page codes when listing pages: ${JSON.stringify(codes)}. Only focus a task if explicitly requested with a matching code. Never claim a page changed without a successful tool result. Task data: ${JSON.stringify(tasks)}`};
  },
  llm: {
    modelSource:'user-settings',
    async createTools(context,input) {
      const board = context.entries.kanban('tasks');
      return board.tools({list_tasks:'tasks.list',
        ...(input.page && {focus_task:{method:'focusTask',instance:input.page}})});
    },
  },
});
