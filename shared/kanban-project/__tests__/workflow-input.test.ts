import {expect,it} from 'vitest';
import {prepareRunInput,projectParamArgs,validateRunOperation} from '../index';

it('uses the native reasoning default only for the matching effort selector',()=>{
  const field={name:'effort',flag:'--effort',control:'select',type:'string',options:[{value:'high'}]};
  expect(projectParamArgs([field],{effort:'off'})).toEqual(['--effort','high']);
  expect(projectParamArgs([field],{})).toEqual(['--effort','high']);
  expect(projectParamArgs([{...field,control:'text'}],{effort:'off'})).toEqual(['--effort','off']);
});

it('prepares structured arguments with the resolved target form for every execution host',async()=>{
  const fields=[
    {name:'count',type:'number',flag:'--count',control:'range',range:{min:1,max:4}},
    {name:'active',type:'boolean',flag:'--active'},
    {name:'topics',type:'string',multiple:true,flag:'--topics'},
    {name:'filter',type:'string',format:'json',flag:'--filter'},
    {name:'label',type:'string',defaultValue:'first',flag:'--label'},
    {name:'hidden',type:'string',flag:'--hidden'},
  ];
  const input={count:3,active:false,topics:['A','B'],filter:{tag:'A'},hidden:'ignore'};
  const result=await prepareRunInput(fields,input,async args=>{
    expect(args).toContain('first');
    return {label:{value:'second',resolvedOptions:[{value:'second'}]},hidden:{visible:false}};
  });
  expect(result.args).toEqual(['--count','3','--active','false','--topics','["A","B"]','--filter','{"tag":"A"}','--label','second']);
  await expect(prepareRunInput(fields,{count:10})).rejects.toThrow(/between/);
  await expect(prepareRunInput(fields,{count:3},async()=>({label:{resolvedOptions:[{value:'second'}]}}))).rejects.toThrow(/options/);
});

it('rejects undeclared arguments, permission overrides and spoofed discovery requests',async()=>{
  const fields=[{name:'key',type:'string',fixedValue:'host'}, {name:'policy',type:'string',userSetting:{key:'agent.permissionPolicy'}},
    {name:'model',type:'string',userSetting:{key:'agent.model',mode:'fixed'}}];
  for (const name of ['key','policy','model','unknown']) await expect(prepareRunInput(fields,{[name]:'override'})).rejects.toThrow();
  validateRunOperation('jobs',{entryId:'jobs',action:'operations'});
  expect(()=>validateRunOperation('jobs',{entryId:'jobs',action:'operations',actor:{}})).toThrow();
});
