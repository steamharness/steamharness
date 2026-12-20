import type { RuntimeApi } from 'steamharness/runtime-api';
declare const steamharness: RuntimeApi;

const order = steamharness.defineProject({
  name:'orderCheck',
  async run({sku}: {errCode:number; errMessage:string; sku:string},context) {
    const inventory = context.entries.project('inventory');
    const required = inventory.list();
    try {
      const stock = await inventory.workflow('stock').call('lookup',{sku});
      return {errCode:0,errMessage:'',required,stock};
    } catch (error) {
      if ((error as {code?:string}).code !== 'PROJECT_DEPENDENCY_UNBOUND') throw error;
      return {errCode:0,errMessage:'',required,status:'PROJECT_DEPENDENCY_UNBOUND'};
    }
  },
});
export const executor = steamharness.defineExecutor({
  projectType:'workflow',defaultEntrypoint:'check',
  entrypoints:[steamharness.defineEntrypoint({
    id:'check',title:'Check order',workflow:order,
    params:[{name:'sku',flag:'--sku',type:'string',required:true,defaultValue:'A-17'}],
    createInput:({paramValues})=>({errCode:0,errMessage:'',sku:String(paramValues.sku)}),
  })],
});
