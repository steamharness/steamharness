import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
async function source(file, vscode = {}) {
  const { outputFiles } = await build({ entryPoints: [fileURLToPath(new URL(file, import.meta.url))], bundle: true,
    platform: 'node', format: 'cjs', external: ['vscode'], write: false });
  const module = { exports: {} };
  new Function('module','exports','require',outputFiles[0].text)(module, module.exports, id => id === 'vscode' ? vscode : require(id));
  return module.exports;
}
const { libraryPreviewScope } = await source('../extensions/studio-workstation/src/desktop-library-preview.ts');
const { StudioLibrarySnapshot } = await source('../upstream/vscode/src/vs/workbench/electron-browser/studioLibrarySnapshot.ts');
const server = 'http://localhost:7126';
const encoded = (userId, extra) => JSON.stringify({ serverUrl: server, accessToken: 'secret-token', user: { userId, email: 'private@example.test' }, ...extra });
const scope = (user, channel = 'dev') => libraryPreviewScope(channel, true, server, user && encoded(user));

test('desktop preview identity is local, service/channel bound and never contains a credential', () => {
  const a = scope('A');
  assert.match(a.key, /^[a-f0-9]{64}$/u); assert.match(a.owner, /^[a-f0-9]{64}$/u);
  assert.doesNotMatch(JSON.stringify(a), /secret-token|private@example|localhost/u);
  assert.equal(libraryPreviewScope('dev',true,'http://127.0.0.1:7126',encoded('A')).key,a.key);
  assert.notEqual(a.key,scope('B').key); assert.notEqual(a.key,scope('A','stable').key);
  assert.notEqual(scope().key,libraryPreviewScope('dev',false,server).key);
  assert.notEqual(scope().key,libraryPreviewScope('dev',true,'https://another.example').key);
  for (const bad of ['{', '', encoded(''), encoded('A',{serverUrl:'https://another.example'}), encoded('A',{expiresAt:'invalid'}), encoded('A',{expiresAt:'2000-01-01'}), encoded('A',{accessToken:''})]) {
    assert.equal(libraryPreviewScope('dev',true,server,bad),undefined);
  }
});

test('a slow previous session read cannot republish the signed-out account or expose its credential', async () => {
  const handlers = new Map(), published = [], pending = Promise.withResolvers();
  const api = { commands: { registerCommand(id, handler){handlers.set(id,handler);return {dispose(){}};},
    async executeCommand(_id, scope){published.push(scope);} } };
  const {registerDesktopLibraryPreview} = await source('../extensions/studio-workstation/src/desktop-library-preview.ts',api);
  let change, read = () => pending.promise;
  const sessions={ get:() => read(), onDidChange(fn){change=fn;return {dispose(){}};} };
  const context={subscriptions:[]};
  try {
    registerDesktopLibraryPreview(context,'dev',true,server,sessions);
    read=async()=>undefined; change({key:'studio.project.account.dev'});
    await new Promise(resolve=>setImmediate(resolve));
    pending.resolve(encoded('A'));await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(published.map(p=>p.owner),['local']);
    read=async()=>encoded('B');await handlers.get('studio.internalGetLibraryPreviewScope')();
    assert.equal(published.at(-1).owner,scope('B').owner);
    read=async()=>{throw new Error('unavailable');};await handlers.get('studio.internalGetLibraryPreviewScope')();
    assert.equal(published.at(-1),null);
  } finally {context.subscriptions.forEach(d=>d.dispose());}
});

test('preview writes only bounded card fields; verified removal and empty libraries replace history', () => {
  let value, writes = 0;
  const cache = new StudioLibrarySnapshot({ get: () => value, store(_key, text) { value=text; writes++; } });
  const a = scope('A'), b = scope('B');
  const row = {uri:'file:///works/a',name:'Project A',kind:'folder',projectType:'bot',distribution:'source',windowId:9,dirty:true,missing:true,
    pinnedAt:123,description:'secret description',entries:[{entryId:'secret entry',type:'bot'},{type:'workflow'}],artwork:{accentColor:'#112233',files:['secret filename']},avatarUrl:'https://private.example/avatar'};
  row.projectId = '2620ce6f-f012-46fc-9326-2cf1bf9eb5d0';
  const builtin = {...row,name:'Builtin',uri:'file:///works/b'};
  cache.write(a,[row],[builtin]); cache.write(a,[row],[builtin]); assert.equal(writes,1);
  assert.deepEqual(cache.read(a).recent[0].entryTypes, ['bot','workflow']); assert.equal(cache.read(a).recent[0].projectId,row.projectId);
  assert.doesNotMatch(value,/secret|private\.example|windowId|dirty|missing/u);
  assert.equal(cache.read(a).builtins[0].builtin,true); assert.equal(cache.read(b),undefined);
  assert.equal(cache.read(a).recent[0].pinnedAt,123); assert.equal(cache.read(a).builtins[0].pinnedAt,undefined);
  cache.write(a,[{...row,uri:'https://example.test/a'}, {...row,uri:'file:///works/a?secret'}],[]);
  assert.deepEqual(cache.read(a),{recent:[],builtins:[]});
  cache.write(a,Array.from({length:500},(_,i)=>({...row,uri:`file:///a/${i}`,avatarUrl:'data:image/png;base64,'+'x'.repeat(8000)})),[]);
  assert.ok(value.length<=512_000); assert.ok(cache.read(a).recent.length<=200);
  value='{'; assert.equal(cache.read(a),undefined);
});
