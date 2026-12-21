import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import inventory from '../config/capabilities.json' with { type: 'json' };

const require = createRequire(import.meta.url);
const src = fileURLToPath(new URL('../extensions/studio-workstation/src/', import.meta.url));
const common = { bundle: true, platform: 'node', format: 'cjs', external: ['vscode'] };

test('message search uses only current trusted Bot history and stops on cancellation or account change', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'studio-search-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worker = path.join(root, 'history.cjs');
  await build({ ...common, entryPoints: [path.join(src, 'project-usage-worker.ts')], outfile: worker });
  const { outputFiles: [bundle] } = await build({ ...common, write: false, stdin: {
    resolveDir: src, contents: `export { createBotChatRuntime } from './bot-chat-runtime';
      export { registerBotChatView } from './bot-chat-view';
      export { localEntryDirectory } from '@steamharness/project-manifest/node';`,
  } });
  const commands = new Map(), module = { exports:{} }, disposable = { dispose() {} };
  const vscode = { workspace: { isTrusted:true }, Disposable: { from: () => disposable },
    commands: { registerCommand(name, fn) { commands.set(name, fn); return disposable; } },
    window: { registerWebviewViewProvider: () => disposable } };
  runInNewContext(bundle.text, { module, exports:module.exports, Buffer, URL, process, setTimeout, clearTimeout,
    AbortController, AbortSignal, require: name => name === 'vscode' ? vscode : require(name) });
  const { createBotChatRuntime, registerBotChatView, localEntryDirectory } = module.exports;
  const scope = { workspace:{owner:'a'}, data:root, lifetime:new AbortController() };
  const projectId = randomUUID(), id = randomUUID(), folder = path.join(root,'project');
  await mkdir(folder);
  await writeFile(path.join(folder,'steamharness.json'),JSON.stringify({id:projectId,name:'Search',version:'1.0.0',defaultEntry:'main',
    entries:[{entryId:'main',type:'bot',name:'Bot',root:'.',entry:'index.ts'}]}));
  const data = path.join(localEntryDirectory(root,projectId,'main'),'runtime');
  await mkdir(data,{recursive:true});
  const db = new DatabaseSync(path.join(data,'history.sqlite'));
  db.exec('CREATE TABLE history(kind TEXT,key TEXT,deleted INTEGER,record TEXT)');
  db.prepare('INSERT INTO history VALUES(?,?,?,?)').run('conversation',id,0,JSON.stringify({
    state:{title:'One'},messages:[{value:{role:'user',content:'Searchable sentence'}}],
  }));
  db.close();
  let trusted = true, archived = false;
  const archive = { filter: (_,groups) => archived ? groups.map(group=>({...group,sessions:[]})) : groups };
  const botChats = createBotChatRuntime(worker,async()=>scope,{trusted:async()=>trusted,isBuiltinProjectDirectory:()=>false},'bot',archive);
  registerBotChatView({botChats},()=>assert.fail('Searching must not mount a project'));
  assert.ok(inventory.services.includes('studio.internalSearchBotChats'));
  const search = commands.get('studio.internalSearchBotChats');
  const list = () => commands.get('studio.internalListBotChats')('a',[{uri:pathToFileURL(folder).href,projectId,entryId:'main'}]);
  assert.equal((await search('a','sentence')).length,0);
  const {groups} = await list();
  assert.equal(groups[0].sessions.length,1);
  assert.doesNotMatch(JSON.stringify(groups),/Searchable sentence/);
  assert.equal((await search('a','sentence'))[0]?.id,id);
  assert.equal((await search('other','sentence')).length,0);
  const pending = search('a','sentence');
  await search('a','');
  assert.equal((await pending).length,0);
  trusted = false;
  assert.equal((await search('a','sentence')).length,0);
  trusted = true;
  archived = true;
  await list();
  assert.equal((await search('a','sentence')).length,0);
  archived = false;
  await list();
  scope.lifetime.abort();
  assert.equal((await search('a','sentence')).length,0);
});
