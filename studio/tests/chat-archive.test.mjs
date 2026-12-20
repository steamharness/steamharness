import test from 'node:test';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { register } from 'tsx/esm/api';

register();
const { localEntryDirectory } = await import('@steamharness/project-manifest/node');
const { ChatArchive } = await import('../extensions/studio-workstation/src/chat-archive.ts');
const { cleanArchivedChats } = await import('../extensions/studio-workstation/src/chat-archive-cleanup.ts');
const { readBotChats } = await import('../extensions/studio-workstation/src/bot-chat-history.ts');
const { createLocalRuntimePersistence } = await import('../../core/dist/runtime-storage.js');

const fixture = async t => {
  const storage = await mkdtemp(path.join(tmpdir(),'studio-archive-'));
  const index = new ChatArchive(storage);
  t.after(async () => { index.close(); await rm(storage,{recursive:true,force:true}); });
  return {storage,index};
};

test('Studio archives per Bot, protects active, pinned, IM and draft records and remembers a restore',async t=>{
  const {index}=await fixture(t);
  assert.deepEqual(index.policy(), {keep:30,purge:0});
  const chat = i=>({id:randomUUID(), title:'Chat '+i,updatedAt:i,pinnedAt:0,im:false});
  const normal = Array.from({length:33},(_,i)=>chat(i+1));
  const protectedChats=[{...chat(0),im:true},{...chat(0),protected:true},{...chat(0),pinnedAt:1},{...chat(0),status:'running'},{...chat(0),status:'waiting'},{...chat(0),status:'background'}];
  const group=[...normal,...protectedChats];
  const first=index.apply('editor','Editor',group);
  assert.equal(first.visible.length,36);
  assert.deepEqual(index.list().map(r=>r.title),['Chat 3','Chat 2','Chat 1']);
  assert.equal(index.apply('other','Other',normal.slice(0,3)).visible.length,3);
  assert.ok(index.restore('editor',normal[0].id));
  const next=index.apply('editor','Editor',group);
  assert.ok(next.visible.some(c=>c.id===normal[0].id));
  assert.ok(index.list().some(c=>c.id===normal[3].id));
  index.configure({keep:0,purge:0});
  assert.equal(index.apply('editor','Editor',group,new Set([normal[9].id])).changed,1);
  assert.equal(index.apply('editor','Editor',group).expired.length,0);
  assert.equal(index.list().length,4);
  assert.throws(()=>index.configure({keep:-1,purge:1}));
});

test('Opt-in cleanup checks the persisted version and ownership and clears only excess archive records',async t=>{
  const {index,storage}=await fixture(t);
  const source={projectId:randomUUID(),entryId:'main',directory:'/src',uri:'file:///src'};
  const directory=path.join(localEntryDirectory(storage,source.projectId,'main'),'runtime');
  await mkdir(directory,{recursive:true});
  const store=createLocalRuntimePersistence({directory});
  t.after(()=>store.close());
  const records=[];
  for (let i=0;i<6;i++) {
    const id=randomUUID(), lease=await store.acquire(id);
    const state={title:'Chat '+i,updatedAt:i+1, ...(i===5?{draft:{text:'draft'}}:{})};
    records.push(await lease.write({kind:'conversation',key:id,scope:id,revision:0,state,messages:[],queue:[],events:[],values:[]}));
    await lease.close();
  }
  const [group]=await readBotChats({storage,sources:[source]});
  assert.ok(group.sessions.find(chat=>chat.title==='Chat 5').protected);
  index.configure({keep:1,purge:0});
  const first=index.apply(group.key,'Bot',group.sessions);
  assert.equal(first.expired.length,0);
  assert.equal(index.list().length,4);
  assert.equal((await store.list('conversation')).length,6);
  index.configure({keep:1,purge:1});
  const {expired}=index.apply(group.key,'Bot',group.sessions);
  assert.equal(expired.length,3);
  const held=await store.acquire(records[0].key);
  const changed=await store.acquire(records[1].key);
  await changed.write(records[1]); await changed.close();
  const done = process.env.STUDIO_TEST_ARCHIVE_WORKER ? await new Promise((resolve,reject)=>{
    const worker = new Worker(new URL('../extensions/studio-workstation/dist/bot-management-worker.mjs',import.meta.url),
      {execArgv:[],workerData:{archive:{storage,source,expired}}});
    worker.once('message',resolve); worker.once('error',reject);
  }) : await cleanArchivedChats({storage, source, expired});
  assert.deepEqual(done,[records[2].key]);
  await held.close();
  assert.equal((await store.list('conversation')).length,5);
  assert.equal(index.list().length,3);
  const concurrent = new ChatArchive(storage);
  try {
    assert.ok(concurrent.restore(group.key,records[0].key));
    assert.deepEqual(await cleanArchivedChats({storage,source,expired}),[]);
    assert.ok((await store.list('conversation')).some(item=>item.key===records[0].key));
    concurrent.configure({keep:1,purge:0});
    assert.deepEqual(await cleanArchivedChats({storage,source,expired}),[]);
  } finally { concurrent.close(); }
});

test('The archive host separates accounts, restores into the catalogue and requires cleanup confirmation', async t => {
  const {storage}=await fixture(t);
  const {outputFiles:[bundle]}=await build({
    entryPoints:[fileURLToPath(new URL('../extensions/studio-workstation/src/chat-archive-service.ts',import.meta.url))],
    platform:'node',format:'cjs',bundle:true,write:false,external:['vscode'],
  });
  const require=createRequire(import.meta.url), module={exports:{}};
  let archive, confirm=false, prompts=0;
  const vscode={
    workspace:{isTrusted:true},env:{language:'en'},
    window:{showWarningMessage:async(_,options,button)=>{assert.ok(options.modal);prompts++;return confirm?button:undefined;}},
    commands:{registerCommand:(_,command)=>{archive=command;},executeCommand:async()=>{}}
  };
  runInNewContext(bundle.text,{module,exports:module.exports,Buffer,process,require:id=>id==='vscode'?vscode:require(id)});
  const account={}, scope={workspace:{owner:'first'},data:storage,lifetime:new AbortController()};
  let active=scope;
  const service=new module.exports.ChatArchiveService({extensionUri:{fsPath:storage},subscriptions:[]},account,async()=>active);
  const source={projectId:randomUUID(),entryId:'main',directory:'/src',uri:'file:///src'};
  const key=JSON.stringify(['bot',source.projectId,source.entryId,null]);
  const sessions=Array.from({length:32},(_,i)=>({id:randomUUID(),title:'Item '+i,updatedAt:i+1,pinnedAt:0,im:false}));
  const list=()=>service.filter(active,[{key,sessions,uris:[source.uri]}],[source],new Map([[key,'Project']]),new Set())[0].sessions;
  assert.equal(list().length,30);
  const first=await account.archiveSettings({action:'list'});
  assert.equal(first.rows.length,2);
  assert.equal(await archive('other',key,[sessions[4].id]),false);
  assert.equal((await archive('first',key,[sessions[4].id]))[0],sessions[4].id);
  assert.equal(list().length,29);
  await account.archiveSettings({action:'restore',scope:first.scope,groupId:key,id:sessions[4].id});
  assert.equal(list()[0].id,sessions[4].id);
  const policy={action:'policy',scope:first.scope,keep:30,purge:50};
  assert.equal((await account.archiveSettings(policy)).policy.purge,0);
  confirm=true;
  assert.equal((await account.archiveSettings(policy)).policy.purge,50);
  assert.equal(prompts,2);
  scope.lifetime.abort();
  active={workspace:{owner:'next'},data:(await fixture(t)).storage,lifetime:new AbortController()};
  assert.equal((await account.archiveSettings({action:'list'})).rows.length,0);
  await assert.rejects(account.archiveSettings({action:'restore',scope:first.scope,groupId:key,id:sessions[1].id}));
  active.lifetime.abort();
});
