import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir, rename, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { fixture, origin, entryId, releaseId, contract } from './helpers/project-dependencies.mjs';

const setup = t => fixture(fn=>t.after(fn));
const row = async manager => (await manager.snapshot()).callers[0].dependencies[0];
const active = () => true;

test('removing an imported source copy revokes its grants even when it stays in recent folders',async t=>{
  const {workspace,manager,caller,first,edit}=await setup(t);
  assert.equal(await edit(first),true);
  workspace.updateHistory(old=>({...old,recent:[...old.recent,{uri:first.uri,label:'Recent source',kind:'folder',lastOpened:9}]}));
  assert.ok(await manager.resolve(caller,'inventory'));
  workspace.updateHistory(old=>({...old,imported:old.imported.filter(record=>record.uri!==first.uri)}));
  assert.equal(await manager.resolve(caller,'inventory'),undefined);
  first.remember();
  assert.equal((await row(manager)).status,'unbound');
  assert.equal(await edit(first),true);
  caller.remember();
  workspace.updateHistory(old=>({...old,imported:old.imported.filter(record=>record.uri!==caller.uri)}));
  assert.equal(workspace.readDependencies().bindings.length,0);
});

test('readAllHistory is separately granted per binding and never carried across replacement',async t=>{
  const {manager,caller,first,second,edit} = await setup(t);
  const declaration=contract('call','read','readAllHistory');
  await caller.save({imports:{inventory:declaration}});
  for (const target of [first,second]) await target.save({exports:declaration});
  assert.equal(await edit(first),true);
  const get = () => manager.resolve(caller,'inventory');
  const change = async (entryId,enabled) => {
    const state = await manager.snapshot();
    return manager.edit({revision:state.revision,caller:state.callers[0].key,alias:'inventory',action:'history',entryId,enabled},active);
  };
  const bound=await get();
  assert.deepEqual(bound.grant,contract('call','read'));
  assert.equal((await row(manager)).status,'bound');
  assert.equal(await change('other',true),false);
  assert.equal(await change('stock',true),true);
  assert.deepEqual((await row(manager)).history,['stock']);
  assert.deepEqual((await get()).grant,declaration);
  assert.equal(await change('stock',false),true);
  assert.equal((await get()).bindingId,bound.bindingId);
  assert.deepEqual((await get()).grant,contract('call','read'));
  await change('stock',true);await edit(second);
  assert.deepEqual((await get()).grant,contract('call','read'));
});

test('uses the entire library, scopes grants by account and copy, and never writes into a project',async t=>{
  const {manager,workspace,caller,first,second,store,edit,open,create,project} = await setup(t);
  const duplicate = await project('consumer','other order'); duplicate.remember();
  (await project('provider','builtin')).remember();
  const before = await manager.snapshot();
  assert.equal(before.callers.length,2);
  assert.equal(before.providers.length,3);
  assert.equal(before.providers.filter(item=>item.store).length,1);
  assert.equal(new Set(before.providers.map(item=>item.key)).size,3);
  assert.equal(before.callers[0].dependencies[0].status,'unbound');
  assert.equal(await edit(first),true);
  const restored = open();
  const otherWindow = create(()=>restored);
  const binding = await otherWindow.resolve(caller,'inventory');
  assert.equal(binding.directory,first.directory);
  assert.deepEqual(binding.grant,contract('call'));
  assert.equal(await otherWindow.resolve(duplicate,'inventory'),undefined);
  assert.equal(await otherWindow.resolve({...caller,projectId:first.projectId},'inventory'),undefined);
  assert.equal(await otherWindow.resolve(caller,'undeclared'),undefined);
  assert.equal(open('b').readDependencies().bindings.length,0);
  assert.equal(workspace.readDependencies().bindings.length,1);
  for(const copy of [caller,first,second,store]) {
    assert.deepEqual((await readdir(copy.directory)).sort(),['index.ts','steamharness.json']);
    assert.deepEqual(JSON.parse(await readFile(path.join(copy.directory,'steamharness.json'),'utf8')),copy.document);
  }
});

test('rejects stale approvals, inactive settings, forged targets and concurrent writes',async t=>{
  const {manager,workspace,caller,first,second,command,open,create} = await setup(t);
  const state = await manager.snapshot(), input = command(state,first);
  assert.equal(await manager.edit(input,()=>false),false);
  for (const extra of [{target:input.caller},{target:first.directory},{alias:'constructor'},{action:'grant'}]) {
    assert.equal(await manager.edit({...input,...extra},active),false);
  }
  const parallel = open(), other = create(()=>parallel);
  const results = await Promise.all([manager.edit(input,active),other.edit(command(state,second),active)]);
  assert.equal(results.filter(Boolean).length,1);
  assert.equal(workspace.readDependencies().bindings.length,1);
  const previous = await other.resolve(caller,'inventory');
  const alternate = previous.directory===first.directory ? second : first;
  const updated = await other.snapshot();
  assert.equal(await manager.edit(command(updated,alternate),active),true);
  assert.equal(await other.edit(command(updated),active),false);
  const current = await other.resolve(caller,'inventory');
  assert.equal(current.directory,alternate.directory);
  assert.notEqual(current.bindingId,previous.bindingId);
  assert.equal(await manager.edit(command(await manager.snapshot()),active),true);
  assert.equal(await other.resolve(caller,'inventory'),undefined);
  assert.equal(await other.edit(input,active),false); // a revoke also invalidates the initial unbound snapshot
});

test('switching accounts while reviewing a matching library never grants the new account access',async t=>{
  const {create,workspace,open,first,command} = await setup(t);
  const other = open('b');
  other.updateHistory(()=>workspace.readHistory());
  let current = workspace;
  const manager = create(()=>current);
  const request = command(await manager.snapshot(),first);
  current = other;
  assert.equal(await manager.edit(request,active),false);
  assert.equal(other.readDependencies().bindings.length,0);
  assert.equal(workspace.readDependencies().bindings.length,0);
});

test('requires confirmation for new capabilities and disables removed or mismatched exports',async t=>{
  const {manager,caller,first,second,edit,command} = await setup(t);
  assert.equal(await edit(first),true);
  const old = await manager.snapshot();
  await caller.save({imports:{inventory:contract('call','read')}});
  assert.equal(await manager.edit(command(old,first),active),false);
  assert.equal((await row(manager)).status,'review');
  assert.equal(await manager.resolve(caller,'inventory'),undefined);
  assert.equal(await edit(second),false);
  assert.equal(await edit(first),true);
  assert.deepEqual((await manager.resolve(caller,'inventory')).grant,contract('call','read'));
  await first.save({exports:contract('call')});
  assert.equal((await row(manager)).status,'incompatible');
  assert.equal(await manager.resolve(caller,'inventory'),undefined);
  await caller.save({imports:{inventory:contract('call')}});
  assert.deepEqual((await manager.resolve(caller,'inventory')).grant,contract('call'));
  await caller.save({imports:{}});
  assert.equal((await row(manager)).status,'removed');
  assert.equal(await manager.resolve(caller,'inventory'),undefined);
  assert.equal(await edit(),true);
  assert.equal((await manager.snapshot()).callers.length,0);
});

test('Store copies require host records and matching origin and receipt, and survive compatible upgrades only',async t=>{
  const {workspace,manager,caller,store,edit,project} = await setup(t);
  const spoof = await project('provider','spoof',{storeInstall:{origin,entryId,releaseId}});
  workspace.updateHistory(old=>({...old,recent:[...old.recent,{uri:spoof.uri,label:'Spoof',kind:'folder',lastOpened:2}]}));
  assert.equal((await manager.snapshot()).providers.length,3);
  assert.equal(await edit(store),true);
  const old = await manager.resolve(caller,'inventory');
  await store.save({version:'0.2.0',storeInstall:{origin,entryId,releaseId:crypto.randomUUID()}});
  assert.equal(await manager.resolve(caller,'inventory'),undefined);
  store.remember();
  assert.equal((await manager.resolve(caller,'inventory')).bindingId,old.bindingId);
  await store.save({storeInstall:{...store.document.storeInstall,origin:'https://wrong.example.org'}});
  assert.equal(await manager.resolve(caller,'inventory'),undefined);
  await store.save({storeInstall:{...store.document.storeInstall,origin},exports:contract('start')});
  assert.equal((await row(manager)).status,'incompatible');
  assert.equal(await manager.resolve(caller,'inventory'),undefined);
  workspace.updateHistory(old=>({...old,imported:old.imported.filter(record=>record.uri!==store.uri),
    recent:[...old.recent,{uri:store.uri,label:'Recently opened store copy',kind:'folder',lastOpened:3}]}));
  store.remember();
  assert.equal((await row(manager)).status,'unbound');
});

test('missing, relocated and replaced copies never silently inherit approval',async t=>{
  const {workspace,manager,caller,first,edit,project,root} = await setup(t);
  assert.equal(await edit(first),true);
  await rename(first.directory,path.join(root,'backup'));
  assert.equal((await row(manager)).status,'unavailable');
  await project('provider','inventory A');
  assert.equal(await manager.resolve(caller,'inventory'),undefined);
  await rm(first.directory,{recursive:true});
  await symlink(path.join(root,'backup'),first.directory,'junction');
  assert.equal(await manager.resolve(caller,'inventory'),undefined);
  workspace.updateHistory(old=>({...old,recent:[]}));
  assert.equal(workspace.readDependencies().bindings.length,0);
});
