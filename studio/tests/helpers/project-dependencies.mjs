import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

const src = path.resolve(import.meta.dirname, '../../extensions/studio-workstation/src');
const result = buildSync({ stdin: {contents: `export { NodeAccountWorkspace } from './account-workspace-data-node';
  export { ProjectDependencies } from './project-dependencies-node';`,resolveDir:src}, bundle:true, platform:'node',format:'cjs',write:false });
const api = {exports:{}};
new Function('module','require',result.outputFiles[0].text)(api,createRequire(import.meta.url));
const { NodeAccountWorkspace, ProjectDependencies } = api.exports;
export const origin = 'https://store.example.org';
export const entryId = 'a3778149-5d27-4ae3-8268-2cb13e0f8cf0';
export const releaseId = '92d30620-4479-48ce-a76c-cd07a3cbddea';
export const contract = (...allow) => ({entries:{stock:{type:'workflow',allow}}});

export async function fixture(cleanup) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(),'studio-binding-')));
  cleanup(() => rm(root,{recursive:true,force:true,maxRetries:4}));
  const open = (owner='a') => new NodeAccountWorkspace(owner.repeat(64),path.join(root,'accounts'));
  const workspace = open();
  const create = (current=()=>workspace) => new ProjectDependencies(current,dir=>dir.endsWith('builtin'),()=>origin);
  const manager = create();
  async function project(source, name, overrides) {
    const folder = path.join(root,name);
    const example = path.resolve(import.meta.dirname,'../../examples/project-dependencies',source);
    const document = {...JSON.parse(await readFile(path.join(example,'steamharness.json'),'utf8')),...overrides};
    await mkdir(folder,{recursive:true});
    const save = async edit => {
      Object.assign(document,edit);
      await writeFile(path.join(folder,'steamharness.json'),JSON.stringify(document));
    };
    await save({});
    await writeFile(path.join(folder,'index.ts'),`throw new Error('Dependency discovery must not execute projects');`);
    const uri = pathToFileURL(folder).href;
    const info = {uri,id:document.id,name:document.name};
    const remember = () => workspace.updateHistory(old => ({...old,imported:[...old.imported.filter(item=>item.uri!==uri),
      {...info,...(document.storeInstall && {version:document.version,storeRelease:{entryId:document.storeInstall.entryId,releaseId:document.storeInstall.releaseId}})}]}));
    return {directory:folder,projectId:document.id,uri,save,remember,document};
  }
  const caller = await project('consumer','orders');
  const first = await project('provider','inventory A',{exports:contract('call','read')});
  const second = await project('provider','inventory B');
  const store = await project('provider','installed',{storeInstall:{origin,entryId,releaseId}});
  workspace.updateHistory(old=>({...old,recent:[{uri:caller.uri,label:'Order desk',kind:'folder',lastOpened:1}]}));
  first.remember(); second.remember(); store.remember();
  const command = (state, target) => ({revision:state.revision,caller:state.callers[0].key,alias:'inventory',
    ...(target ? {action:'bind',target:state.providers.find(item=>item.directory===target.directory)?.key} : {action:'revoke'})});
  const edit = async target => manager.edit(command(await manager.snapshot(),target),()=>true);
  return {root,open,workspace,create,project,manager,caller,first,second,store,command,edit};
}
