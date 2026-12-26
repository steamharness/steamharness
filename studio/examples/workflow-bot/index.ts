import type { BotTurn, RunOutputPayload } from 'steamharness';
import type { RuntimeApi } from 'steamharness/runtime-api';
declare const steamharness: RuntimeApi;

interface Input { errCode:number; errMessage:string; text:string; key:string }
const output = (content:string) => steamharness.createOutputPayload({items:[{id:'review',title:'Review',contentType:'text',content}]});
function summary(turn:BotTurn) {
  if (turn.status === 'waiting_for_input') return output('Awaiting confirmation');
  if (turn.status === 'success') return output(turn.text);
  return output(turn.error || turn.status);
}
const review = steamharness.defineProject<Input,RunOutputPayload>({
  name:'reviewCopy',async run({text},context) {
    const turn = await context.entries.bot('reviewer').ask(text);
    await context.ui.present(turn,{title:'Copy editor'});
    return summary(turn);
  },
});
const dispatch = steamharness.defineProject<Input,RunOutputPayload>({
  name:'submitDraft',async run({text,key},context) {
    const chat = await context.entries.bot('reviewer').open({conversationId:`draft-${key}`});
    try {
      const receipt = await chat.send(text,{requestId:'review'});
      await context.ui.present(receipt,{title:`Copy editor · ${key}`});
      return output(`${key} · ${receipt.status}`);
    } finally { chat.dispose(); }
  },
});
const check = steamharness.defineProject<Input,RunOutputPayload>({
  name:'checkDraft',async run({key},context) {
    const task = await context.entries.bot('reviewer').reconnect({conversationId:`draft-${key}`,requestId:'review'});
    await context.ui.present(task,{title:`Copy editor · ${key}`});
    return summary(await task.snapshot());
  },
});
export const executor = steamharness.defineExecutor({
  projectType:'workflow', defaultEntrypoint:'review', entrypoints:[
    steamharness.defineEntrypoint({id:'review',title:'Review now',workflow:review,
      params:[{name:'text',label:'Draft',flag:'--text',type:'string',required:true,defaultValue:'We will reply soon.'}],
      createInput:({paramValues})=>({errCode:0,errMessage:'',text:String(paramValues.text),key:''}),
    }),
    steamharness.defineEntrypoint({id:'dispatch',title:'Review in background',workflow:dispatch,
      params:[{name:'key',label:'Draft ID',flag:'--key',type:'string',required:true,defaultValue:'news-01'},
        {name:'text',label:'Draft',flag:'--text',type:'string',required:true,defaultValue:'Registration opens Friday.'}],
      createInput:({paramValues})=>({errCode:0,errMessage:'',key:String(paramValues.key),text:String(paramValues.text)}),
    }),
    steamharness.defineEntrypoint({id:'check',title:'Check draft',workflow:check,
      params:[{name:'key',label:'Draft ID',flag:'--key',type:'string',required:true,defaultValue:'news-01'}],
      createInput:({paramValues})=>({errCode:0,errMessage:'',key:String(paramValues.key),text:''}),
    }),
  ],
});
