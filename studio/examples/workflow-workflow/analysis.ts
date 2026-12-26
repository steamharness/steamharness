import type { RuntimeApi } from 'steamharness/runtime-api';
import type { RunOutputPayload } from 'steamharness';
declare const steamharness: RuntimeApi;

interface Input { errCode:number; errMessage:string; topic:string; review:boolean }
const review = steamharness.createUserInputNode<Input>({
  name:'reviewReport',title:'Review report',params:[{name:'note',label:'Review note',type:'string',required:true}],
});
const sections = steamharness.createOutputNode<Input,RunOutputPayload>({
  name:'generateSections',async *stream(input,context) {
    for (const [index,label] of ['Completed','In progress','Next steps'].entries()) {
      await new Promise(resolve=>setTimeout(resolve,400));
      context.abortSignal?.throwIfAborted();
      const id = `section-${index}`;
      yield steamharness.createOutputItemChunk({type:'output_item_start',item:{id,title:label,contentType:'text',content:`${input.topic} · ${index+1}/3`}});
      yield steamharness.createOutputItemChunk({type:'output_item_end',itemId:id});
    }
  },format:output=>steamharness.createOutputPayload({items:output.items}),
});
const estimate = steamharness.defineProject<Input,RunOutputPayload>({
  name:'estimate',async run(input) {
    return steamharness.createOutputPayload({items:[{id:'estimate',title:'Estimate',contentType:'text',content:`${input.topic} · 1200 ms`} ]});
  },
});
const generate = steamharness.defineProject<Input,RunOutputPayload>({
  name:'generate',async run(input,context) {
    if (input.review) await steamharness.runNode(review,input,context);
    return (await steamharness.runStreamNode(sections,input,context)).output!;
  },
});
export const executor = steamharness.defineExecutor({
  projectType:'workflow',defaultEntrypoint:'generate',entrypoints:[
    steamharness.defineEntrypoint({id:'estimate',title:'Estimate duration',readOnly:true,workflow:estimate,
      params:[{name:'topic',flag:'--topic',type:'string',required:true}],
      createInput:({paramValues})=>({errCode:0,errMessage:'',topic:String(paramValues.topic),review:false}),
    }),
    steamharness.defineEntrypoint({id:'generate',title:'Generate report',workflow:generate,
      params:[{name:'topic',flag:'--topic',type:'string',required:true}, {name:'review',flag:'--review',type:'boolean',defaultValue:'false'}],
      createInput:({paramValues})=>({errCode:0,errMessage:'',topic:String(paramValues.topic),review:paramValues.review==='true'}),
    }),
  ],
});
