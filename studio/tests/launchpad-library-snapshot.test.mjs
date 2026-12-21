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
const { StudioLaunchpadUnreadPreview } = await source('../upstream/vscode/src/vs/workbench/electron-browser/studioLaunchpadUnreadPreview.ts');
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

test('older snapshots restore multi-entry marks and new snapshots keep inline artwork and Store source identity', () => {
  const a = scope('A'), icon = 'data:image/svg+xml,%3Csvg/%3E';
  const row = { uri:'file:///works/tool', name:'Tool', kind:'folder', distribution:'source', storeImported:true,
    entryTypes:['bot','workflow'], artwork:{accentColor:'#abcdef'}, avatarUrl:icon };
  let raw = JSON.stringify({key:a.key, recent:[], builtins:[row]});
  const cache = new StudioLibrarySnapshot({get:()=>raw, store(_key, value){ raw=value; }});
  assert.deepEqual(cache.read(a).builtins[0].artwork.entryTypes, ['bot','workflow']);
  cache.write(a,[{...row,artwork:{entries:[icon,icon,'https://private.example/icon'],backgroundColor:'#fafafa',files:['private.txt']}}],[]);
  const saved = cache.read(a).recent[0];
  assert.deepEqual(saved.artwork.entries,[icon,icon]); assert.equal(saved.artwork.backgroundColor,'#fafafa');
  assert.equal(saved.storeImported,true); assert.doesNotMatch(raw,/private/u);
});

test('Store appearance is bounded, scoped and display-only; a verified delisting clears the saved overlay', () => {
  const data = new Map();
  const cache = new StudioLibrarySnapshot({get:key=>data.get(key),store:(key,value)=>data.set(key,value)});
  const a=scope('A'), b=scope('B'), id='2620ce6f-f012-46fc-9326-2cf1bf9eb5d0';
  const local = {uri:'file:///works/a',kind:'folder',name:'Local manifest',projectId:id};
  cache.write(a,[local],[]);
  const appearance = cache.readAppearance(a,'zh-cn'); appearance.categoryLabel='筛选';
  const listing = {name:'Listed name',avatarUrl:'data:image/png;base64,'+'A'.repeat(24_000),accentColor:'#112233',backgroundColor:'#abcdef',coverKey:'private key',accessToken:'secret'};
  cache.updateListings(a,'zh-cn',appearance,{[id]:listing},[id]);
  assert.equal(cache.read(a).recent[0].name,'Local manifest');
  assert.deepEqual(cache.readAppearance(a,'zh-cn').listings[id], {name:listing.name,avatarUrl:listing.avatarUrl,accentColor:listing.accentColor,backgroundColor:listing.backgroundColor});
  assert.equal(cache.readAppearance(a,'en').categoryLabel,undefined);
  assert.equal(cache.readAppearance(a,'zh-cn').categoryLabel,'筛选');
  assert.deepEqual(cache.readAppearance(b,'zh-cn').listings,{});
  assert.deepEqual(cache.readAppearance({...a,expiresAt:0},'zh-cn').listings,{});
  const ids=Array.from({length:230},(_,i)=>`2620ce6f-f012-46fc-9326-${String(i).padStart(12,'0')}`);
  cache.updateListings(a,'en',appearance,Object.fromEntries(ids.map(key=>[key,listing])),ids);
  assert.ok(Object.keys(appearance.listings).length<=200);
  for (const value of data.values()) { assert.ok(value.length<=512_000); assert.doesNotMatch(value,/private key|secret/u); }
  cache.updateListings(a,'en',appearance,{},ids);
  assert.deepEqual(cache.readAppearance(a,'en').listings,{});
});

test('the remote index preview retains only scoped labels and known entry types, never links or actions', () => {
  const data = new Map();
  const cache = new StudioLibrarySnapshot({get:key=>data.get(key),store:(key,value)=>data.set(key,value)});
  const a = scope('A'), other = scope('B'), local = scope();
  const rows = [{name:'Remote bot', entryTypes:['bot', 'bot', 'unknown'], uri:'https://private.test/project?token=secret', path:'private', windowId:12}, null, { name:'', entryTypes:[] }];
  cache.writeAppearance(a,'en',{key:a.key,listings:{},remoteRows:rows});
  assert.deepEqual(cache.readAppearance(a,'zh-cn').remoteRows, [{name:'Remote bot',entryTypes:['bot']}]);
  assert.doesNotMatch([...data.values()].join(''), /private|secret|windowId|unknown/);
  assert.equal(cache.readAppearance(other,'en').remoteRows, undefined);
  cache.writeAppearance(local,'en',{key:local.key,listings:{},remoteRows:rows});
  assert.equal(cache.readAppearance(local,'en').remoteRows, undefined);
});

test('the locally restored toolbar avatar contains only its mark and a display-safe image', () => {
  const avatar = url => libraryPreviewScope('dev', true, server, encoded('A', {
    user: { userId:'A', displayName:'测试助手', email:'private@example.test', avatarUrl:url },
  })).avatar;
  const webp = 'data:image/webp;base64,' + 'A'.repeat(74_000);
  assert.deepEqual(avatar(webp), {name:'测', avatarUrl:webp});
  assert.equal(avatar('https://images.example/avatar.png').avatarUrl, 'https://images.example/avatar.png');
  for (const value of ['https://images.example/avatar?key=secret', 'https://me:secret@images.example/a', 'file:///private/a', 'data:text/html,secret']) {
    assert.match(avatar(value).avatarUrl, /^data:image\/svg\+xml,/);
    assert.doesNotMatch(JSON.stringify(avatar(value)), /secret|private|example/);
  }
  assert.equal(scope().avatar, undefined);
});

test('the toolbar restores each unread source until that source confirms its state, and forgets a retired account', () => {
  let raw, writes = 0;
  const storage = { get:()=>raw, store(_k,v){ raw=v; writes++; }, remove(){ raw=undefined; } };
  const a = scope('A'), b = scope('B');
  const first = new StudioLaunchpadUnreadPreview(storage);
  first.select(a); first.unread(a, true, true);
  const restored = new StudioLaunchpadUnreadPreview(storage);
  restored.select(a);
  assert.equal(restored.unread(a, undefined, undefined), true);
  assert.equal(writes, 1);
  assert.equal(restored.unread(a, false, undefined), true);
  assert.equal(restored.unread(a, undefined, false), false);
  assert.deepEqual(JSON.parse(raw), {key:a.key, local:false, social:false});
  restored.unread(a, undefined, true);
  assert.equal(restored.unread({...a,expiresAt:0}, undefined, undefined), false);
  restored.select(b);
  assert.equal(raw, undefined); assert.equal(restored.unread(a, true, true), false);
  assert.equal(restored.unread(b, undefined, undefined), false);
  restored.unread(b, true, undefined); restored.select(scope()); assert.equal(raw, undefined);
});
