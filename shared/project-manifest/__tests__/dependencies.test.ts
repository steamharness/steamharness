import { expect, it } from 'vitest';
import { compareProjectCapabilities, normalizeProjectManifest, parseProjectDependencies,
  projectManifestForDistribution, readProjectDeclaration, type ProjectCapabilities } from '../index';

const contract = {entries:{
  assistant:{type:'bot',allow:['ask','send']},
  render:{type:'workflow',allow:['start','read']},
  dashboard:{type:'kanban',allow:['mount']},
}} satisfies ProjectCapabilities;
const document = {
  id: '3bd18168-f4f6-486b-842c-ab9f8098d9d4', name:'Examples', version:'1.0.0', defaultEntry:'assistant',
  entries:[{entryId:'assistant',name:'Chat',root:'.',entry:'bot.ts',type:'bot'},
    {entryId:'render',name:'Render',root:'.',entry:'api.ts',type:'workflow'},
    {entryId:'dashboard',name:'Board',root:'.',type:'kanban'}],
  imports:{'video-tools':contract}, exports:contract,
};

it('validates portable imports and exports for source, registration, and child entries',()=>{
  const manifest = readProjectDeclaration(projectManifestForDistribution(document));
  expect(manifest).toMatchObject({imports:document.imports,exports:contract});
  expect(normalizeProjectManifest(manifest)).toEqual(manifest);
  expect(manifest.imports?.['video-tools']?.entries.render?.allow).not.toBe(contract.entries.render.allow);
  const child = {...document,entries:[...document.entries.slice(0,2),{entryId:'dashboard',root:'board'}]};
  expect(readProjectDeclaration(child,{board:{name:'Board',type:'kanban'}}).exports).toEqual(contract);
  expect(()=>readProjectDeclaration(child,{board:{name:'Other',type:'bot',entry:'index.ts'}})).toThrow('exports.entries.dashboard');
  expect(()=>readProjectDeclaration(child,{board:{name:'Board',type:'kanban',imports:document.imports}})).toThrow('unsupported');
  expect(()=>normalizeProjectManifest({...manifest,entries:manifest.entries.slice(1)})).toThrow('exports.entries.assistant');
});

it('rejects unknown targets and capabilities the exported board cannot provide',()=>{
  const publish = (entries:object) => readProjectDeclaration({...document,exports:{entries}});
  expect(()=>publish({missing:contract.entries.render})).toThrow('exports.entries.missing');
  expect(()=>publish({render:contract.entries.assistant})).toThrow('exports.entries.render');
  expect(()=>publish({dashboard:{type:'kanban',allow:['call']}})).toThrow('businessMethods');
  expect(()=>projectManifestForDistribution({...document,exports:{entries:{dashboard:{type:'kanban',allow:['call']}}}})).toThrow('businessMethods');
  const webApp = {...document,entries:[...document.entries.slice(0,2),{...document.entries[2],webApp:{service:'board'}}]};
  expect(()=>readProjectDeclaration(webApp)).toThrow('cannot mount');
  expect(()=>projectManifestForDistribution(webApp)).toThrow('cannot mount');
  const methods = {'tasks.list':{entryId:'render',entrypointId:'list'}};
  expect(readProjectDeclaration({...document,entries:[...document.entries.slice(0,2),
    {...document.entries[2],businessMethods:methods}],exports:{entries:{dashboard:{type:'kanban',allow:['call']}}}}).exports).toBeDefined();
});

it('rejects credentials, bindings, paths, unsafe aliases and inconsistent permissions before distribution',()=>{
  const entry = (value:unknown) => ({entries:{assistant:value}});
  for (const bad of [null,[],{}, {entries:{}}, {entries:[]}, {...contract,projectDir:'/local'}, {...contract,grant:true},
    {...contract,projectId:document.id},{entries:{'../child':contract.entries.assistant}},
    entry({type:'bot',allow:['ask'],token:'private'}),entry({type:'service',allow:['ask']}),
    ...[[],['ask','ask'],['*'],['approve'],['start'],[null],'ask',undefined].map(allow=>entry({type:'bot',allow})),
    entry({type:'workflow',allow:['resume']}),entry({type:'kanban',allow:['send']})]) {
    expect(()=>projectManifestForDistribution({...document,imports:{tools:bad}})).toThrow('imports');
    expect(()=>readProjectDeclaration({...document,exports:bad})).toThrow('exports');
  }
  for (const key of ['','../project','A','a/b','constructor','__proto__','a'.repeat(65)]) {
    expect(()=>parseProjectDependencies({imports:{[key]:contract}})).toThrow('alias');
  }
  const many = (size:number, value:unknown) => Object.fromEntries(Array.from({length:size},(_,i)=>[`key${i}`,value]));
  expect(()=>parseProjectDependencies({imports:many(65,contract)})).toThrow('64');
  expect(()=>parseProjectDependencies({exports:{entries:many(65,contract.entries.assistant)}})).toThrow('64');
  expect(()=>parseProjectDependencies({imports:many(5,{entries:many(64,contract.entries.assistant)})})).toThrow('256');
});

it('compares requested capabilities as a subset without treating unexported entries as public',()=>{
  expect(compareProjectCapabilities(contract)).toHaveLength(3);
  expect(compareProjectCapabilities(contract,{entries:{...contract.entries,assistant:{type:'bot',allow:['read','send','ask']}}})).toEqual([]);
  expect(compareProjectCapabilities(contract,{entries:{assistant:{type:'bot',allow:['ask']},render:contract.entries.dashboard}})).toEqual([
    {entryId:'assistant',reason:'missing-capabilities',missing:['send']},
    {entryId:'render',reason:'type-mismatch'}, {entryId:'dashboard',reason:'not-exported'},
  ]);
});
