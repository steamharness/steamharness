import type { RuntimeApi } from 'steamharness/runtime-api';
import type { RunOutputPayload } from 'steamharness';
declare const steamharness: RuntimeApi;

interface Input { errCode:number; errMessage:string; topic:string; steps:number; review:boolean }
const approval = steamharness.createUserInputNode<Input>({
  name:'review',title:'Review report',params:[{name:'note',label:'Note',type:'string',required:true}],
});
const sections = steamharness.createOutputNode<Input,RunOutputPayload>({
  name:'generateSections',
  async *stream(input, context) {
    for (let index=1; index<=input.steps; index++) {
      await new Promise(resolve => setTimeout(resolve,350));
      context.abortSignal?.throwIfAborted();
      const id = `section-${index}`;
      yield steamharness.createOutputItemChunk({type:'output_item_start',item:{id,title:`Part ${index}`,contentType:'text',content:`${input.topic} · ${index}/${input.steps}`}});
      yield steamharness.createOutputItemChunk({type:'output_item_end',itemId:id});
    }
  },
  format: output => steamharness.createOutputPayload({items:output.items}),
});
const estimate = steamharness.defineProject<Input,RunOutputPayload>({
  name:'estimate',async run(input) {
    return steamharness.createOutputPayload({items:[{id:'duration',title:'Estimate',contentType:'text',content:`${input.topic} · ${350*input.steps} ms`}]});
  },
});
const generate = steamharness.defineProject<Input,RunOutputPayload>({
  name:'generate',async run(input,context) {
    if (input.review) await steamharness.runNode(approval,input,context);
    return (await steamharness.runStreamNode(sections,input,context)).output!;
  },
});
export const executor = steamharness.defineExecutor({
  projectType:'workflow',defaultEntrypoint:'generate',entrypoints:[
    steamharness.defineEntrypoint({id:'estimate',title:'Estimate',description:'Estimate a report duration in milliseconds.',readOnly:true,workflow:estimate,
      params:[{name:'topic',flag:'--topic',type:'string',required:true},{name:'steps',flag:'--steps',type:'number',defaultValue:'3',control:'range',range:{min:1,max:20,step:1}}],
      createInput:({paramValues}) => ({errCode:0,errMessage:'',topic:String(paramValues.topic),steps:Number(paramValues.steps),review:false}),
    }),
    steamharness.defineEntrypoint({id:'generate',title:'Generate report',description:'Start a report. Set review to true to request user input before generating.',workflow:generate,
      params:[{name:'topic',flag:'--topic',type:'string',required:true},{name:'steps',flag:'--steps',type:'number',defaultValue:'3',control:'range',range:{min:1,max:20,step:1}},
        {name:'review',flag:'--review',type:'boolean',defaultValue:'false'}],
      createInput:({paramValues}) => ({errCode:0,errMessage:'',topic:String(paramValues.topic),steps:Number(paramValues.steps),review:String(paramValues.review)==='true'}),
    }),
  ],
});
