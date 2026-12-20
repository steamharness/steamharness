import type { RuntimeApi } from 'steamharness/runtime-api';
declare const steamharness: RuntimeApi;

const stock = steamharness.defineProject({
  name: 'stockLookup',
  async run({sku}: {errCode:number; errMessage:string; sku:string}) {
    return {errCode:0, errMessage:'', sku, available:sku === 'A-17' ? 24 : 0};
  },
});
export const executor = steamharness.defineExecutor({
  projectType:'workflow', defaultEntrypoint:'lookup',
  entrypoints:[steamharness.defineEntrypoint({
    id:'lookup', title:'Check stock', readOnly:true, workflow:stock,
    params:[{name:'sku',flag:'--sku',type:'string',required:true,defaultValue:'A-17'}],
    createInput:({paramValues})=>({errCode:0,errMessage:'',sku:String(paramValues.sku)}),
  })],
});
