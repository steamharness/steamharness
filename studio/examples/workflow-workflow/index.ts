import type { RuntimeApi } from 'steamharness/runtime-api';
import type { RunOutputPayload } from 'steamharness';
declare const steamharness: RuntimeApi;

interface Input { errCode:number; errMessage:string; topic:string; review:boolean }
const result = (content: string) => steamharness.createOutputPayload({items:[{id:'summary',title:'Pipeline',contentType:'text',content}]});

const compile = steamharness.defineProject<Input,RunOutputPayload>({
  name:'compile',async run({topic,review},context) {
    const analysis = context.entries.workflow('analysis');
    const estimate = await analysis.call('estimate',{topic}) as RunOutputPayload;
    const run = await analysis.start('generate',{topic,review},{title:topic,requestId:'report'});
    await context.ui.present(run);
    const state = await run.wait();
    if (state.status === 'waiting_for_input') return result(`${topic} · Awaiting review`);
    if (state.status !== 'success') throw new Error(state.error ?? state.status);
    return result(`${estimate.items[0]?.content} · ${state.total} sections complete`);
  },
});
const latest = steamharness.defineProject<Input,RunOutputPayload>({
  name:'latest',async run(_input,context) {
    const analysis = context.entries.workflow('analysis');
    const {runs} = await analysis.list({limit:1});
    if (!runs.length) return result('No reports yet.');
    const run = await analysis.open(runs[0]!.id);
    const state = await run.snapshot();
    await context.ui.present(run);
    return result(`${state.title} · ${state.status} · ${state.total} sections`);
  },
});
export const executor = steamharness.defineExecutor({
  projectType:'workflow',defaultEntrypoint:'compile',entrypoints:[
    steamharness.defineEntrypoint({id:'compile',title:'Prepare report',workflow:compile,
      params:[{name:'topic',label:'Report title',flag:'--topic',type:'string',required:true,defaultValue:'Weekly update'},
        {name:'review',label:'Review first',flag:'--review',type:'boolean',defaultValue:'true'}],
      createInput:({paramValues})=>({errCode:0,errMessage:'',topic:String(paramValues.topic),review:paramValues.review==='true'}),
    }),
    steamharness.defineEntrypoint({id:'latest',title:'Check latest report',workflow:latest,
      createInput:()=>({errCode:0,errMessage:'',topic:'',review:false}),
    }),
  ],
});
