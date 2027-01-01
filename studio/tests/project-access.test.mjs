import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import chinese from '../extensions/studio-workstation/l10n/bundle.l10n.zh-cn.json' with {type:'json'};
import test from 'node:test';
import { build } from 'esbuild';
import { backgroundModels } from '../extensions/studio-workstation/src/services/background-models.ts';
import capabilities from '../config/capabilities.json' with { type: 'json' };

test('the packaged protocol inventory matches the account model picker and includes Gemini', () => {
  assert.deepEqual(capabilities.systemModelProtocols, capabilities.accountAndModels.systemAiProtocols);
  assert.ok(capabilities.systemModelProtocols.includes('google-generative-ai'));
});

const bundle = await build({stdin:{contents:`export * from './project-access-node'; export * from './project-grants'; export * from './localization'; export * from './conversation-viewer';`,
  resolveDir: fileURLToPath(new URL('../extensions/studio-workstation/src/', import.meta.url))},
  bundle:true,write:false,platform:'node',format:'cjs'});
const mod = {exports:{}};
Function('module','require',bundle.outputFiles[0].text)(mod,createRequire(import.meta.url));
const {ProjectGrants,projectAccess}=mod.exports;
const target={name:'Notes',directory:'/project',id:'notes',source:'local'};
const connection={serverUrl:'https://server.invalid',accessToken:'studio-account-original'};
const custom={id:'custom',source:'third-party',name:'Notes model',apiKind:'openai-completions',model:'notes-1',baseUrl:'https://provider.invalid/v1',apiKey:'original-custom-key'};
const settings={agent:{models:[custom],permissionPolicy:'read-only'}};
const request=(url,token,model,headers={})=>fetch(url,{method:model?'POST':'GET',headers:{authorization:`Bearer ${token}`,'content-type':'application/json',...headers},body:model?JSON.stringify({model}):undefined});
function fixture(t) {
  let saved, owner='user-1', choice='Deny', prompts=0;
  const life=new AbortController();
  const grants=new ProjectGrants({onDidChange:()=>({dispose(){}}),get:async()=>saved,store:async(_key,value)=>{saved=value;}},
    ()=>owner,v=>createHash('sha256').update(v).digest('hex'),{showWarningMessage:async()=>{prompts++;return choice;}},()=>{});
  t.after(()=>{life.abort(); grants.dispose();});
  return {grants,signal:life.signal,select:value=>{choice=value;},switchOwner:()=>{owner='user-2';grants.reset();},get prompts(){return prompts;}};
}
test('permission is bound to account, canonical directory, origin and requested capability',async t=>{
  const f=fixture(t), ask=(p,c='custom',interactive=false)=>f.grants.allows(p,c,interactive,f.signal);
  assert.equal(await ask(target,'custom',true),false);
  f.select('Always allow');
  assert.deepEqual(await Promise.all([ask(target,'custom',true),ask(target,'custom',true)]),[true,true]);
  assert.equal(f.prompts,2);
  assert.equal(await ask({...target,name:'Renamed'}),true);
  for (const change of [{id:'other'},{directory:'/copy'},{source:'store'}]) assert.equal(await ask({...target,...change}),false);
  for (const capability of ['account','system','background']) assert.equal(await ask(target,capability),false);
  f.switchOwner();assert.equal(await ask(target),false);assert.deepEqual(await f.grants.list(),[]);
});

test('allow once does not migrate to a parallel host or a background worker', async t => {
  const f = fixture(t), parallel = new AbortController();
  f.select('Allow once');
  assert.equal(await f.grants.allows(target,'custom',true,f.signal),true);
  assert.equal(await f.grants.allows(target,'custom',false,parallel.signal),false);
  assert.equal(await f.grants.allows(target,'custom',false,f.signal,true),false);
  assert.equal(await f.grants.allows(target,'custom',true,parallel.signal,true),true);
  assert.equal(await f.grants.allows(target,'custom',false,f.signal,true),true);
  parallel.abort();
  assert.equal(await f.grants.allows(target,'custom',false,f.signal,true),false);
  assert.equal(await f.grants.allows(target,'custom',false,f.signal),true);
  assert.equal(f.prompts,2);
});

test('scheduled operations use the selected field, fixed model policy and explicit provider, never a missing fallback', () => {
  const field = { name:'model', userSetting:{ key:'agent.model' } };
  const project = { fields:[field], entrypoints:[{ id:'run', fields:[field] },{ id:'local',fields:[] }] };
  const models = [custom,{id:'official',source:'system'}];
  const ask = (model,entrypointId='run',p=project) => backgroundModels(p,models,{entrypointId,paramValues:{model}});
  assert.deepEqual([...ask('official')],['system']);
  assert.deepEqual([...ask('')],['custom']);
  assert.equal(ask('removed'),undefined);
  assert.deepEqual([...ask('','local')],[]);
  assert.deepEqual([...ask('','run',{ ...project, agentModelPolicy:{ allowThirdParty:false } })],['system']);
  assert.deepEqual([...ask('official','run',{fields:[{...field,userSetting:{...field.userSetting,mode:'fixed'}}]})],['custom']);
});

test('only host-recorded Store upgrades retain a grant across directory replacement', async t=>{
  const parent=await mkdtemp(path.join(tmpdir(),'project-source-'));
  t.after(()=>rm(parent,{recursive:true,force:true}));
  const root=path.join(parent,'app'); await mkdir(root);
  const file=path.join(root,'steamharness.json');
  const save=doc=>writeFile(file,JSON.stringify(doc));
  const identify=receipt=>mod.exports.permissionTarget(root,'demo','Example',undefined,()=>receipt);
  const doc={id:'demo',version:'1.0.0'};
  await save(doc); const original=await identify();
  await save({version:doc.version}); assert.notEqual((await identify()).source,original.source);
  await rm(file); assert.notEqual((await identify()).source,original.source);
  await rename(root,root+'-old'); await mkdir(root); await save(doc);
  assert.notEqual((await identify()).source,original.source);
  const storeInstall={entryId:'entry',origin:'https://store.invalid',releaseId:'v1'};
  const receipt={...doc,storeRelease:{entryId:'entry',releaseId:'v1'}};
  await save({...doc,storeInstall}); const installed=await identify(receipt);
  assert.notEqual((await identify()).source,installed.source);
  await rename(root,root+'-v1');await mkdir(root);
  await save({...doc,version:'1.1.0',storeInstall:{...storeInstall,releaseId:'v2'}});
  assert.notEqual((await identify(receipt)).source,installed.source);
  const next={...doc,version:'1.1.0',storeRelease:{entryId:'entry',releaseId:'v2'}};
  assert.equal((await identify(next)).source,installed.source);
  await save({...doc,version:'1.1.0',storeInstall:{...storeInstall,releaseId:'v2',origin:'https://other.invalid'}});
  assert.notEqual((await identify(next)).source,installed.source);
});

test('revoked model bearers cannot ask again or become usable when a fresh grant is approved', async t=>{
  const f=fixture(t); f.select('Always allow');
  let valid=true, calls=0;
  const relay=await projectAccess({...f,target,current:async()=>valid,fetcher:async()=>{calls++;return new Response('ok');}});
  const token=()=>relay.settings(settings).agent.models[0];
  const send=model=>request(model.baseUrl+'/chat/completions',model.apiKey,model.model);
  const first=token(); assert.equal((await send(first)).status,200);
  await f.grants.revoke((await f.grants.list())[0].id);
  assert.equal((await send(first)).status,403); assert.equal(f.prompts,1);
  const second=token(); assert.notEqual(first.apiKey,second.apiKey);
  assert.equal((await send(second)).status,200); assert.equal((await send(first)).status,403);
  f.switchOwner(); assert.equal((await send(second)).status,403); assert.equal(f.prompts,2);
  const third=token(); valid=false; assert.equal((await send(third)).status,403);
  valid=true; assert.equal((await send(third)).status,403); assert.equal(calls,2);
});

test('model protocols share a scoped grant and are checked again before each request',async t=>{
  const f=fixture(t);f.select('Always allow');
  const issued={id:'model:one',providerType:'openai-responses',models:['one'],protocols:['openai-responses','openai-completion','anthropic'],proxyPath:'/api/ai/proxy/v1',credentialToken:'private'};
  const calls=[];
  const relay=await projectAccess({...f,target,current:async()=>true,fetcher:async(url,options)=>{
    if (options.method!=='POST') return Response.json({errCode:0,data:{credentials:[issued]}});
    calls.push(String(url));return new Response('ok');
  }});
  const [,ai]=relay.auth(undefined,connection);
  const [entry]=(await (await request(ai.serverUrl+'/api/ai/catalog',ai.accessToken)).json()).data.credentials;
  const send=path=>request(ai.serverUrl+entry.proxyPath+path,entry.credentialToken,'one');
  for(const path of ['/messages','/responses','/chat/completions'])assert.equal((await send(path)).status,200);
  issued.protocols.pop();assert.equal((await send('/messages')).status,403);
  assert.equal(calls.length,3);
});
test('session-bound model credentials skip catalog reads while rechecking each local grant and upstream denial', async t => {
  const f=fixture(t); f.select('Always allow');
  let reads=0, posts=0, status=200;
  const relay=await projectAccess({...f,target,current:async()=>true,fetcher:async (url,options)=>{
    if (url.pathname==='/api/ai/catalog') {
      reads++;
      return Response.json({errCode:0,data:{credentials:[{
        id:'one',providerType:'openai-responses',models:['one'],proxyPath:'/api/ai/proxy/v1',
        revalidateOnUse:true,expiresAt:new Date(Date.now()+3600000).toISOString(),credentialToken:'private-'+reads,
      }]}});
    }
    posts++;
    assert.equal(options.headers.Authorization,'Bearer private-'+reads);
    return new Response('private-message',{status});
  }});
  const [,ai]=relay.auth(undefined,connection);
  const data=await (await request(ai.serverUrl+'/api/ai/catalog',ai.accessToken)).json();
  assert.doesNotMatch(JSON.stringify(data),/private-|revalidateOnUse|studio-account-original/);
  const [record]=data.data.credentials;
  const post=()=>request(ai.serverUrl+record.proxyPath+'/responses',record.credentialToken,'one');
  assert.deepEqual((await Promise.all([post(),post()])).map(r=>r.status),[200,200]);
  assert.equal(reads,1);
  status=401;
  assert.equal((await post()).status,401);
  assert.equal(posts,3);
  status=200;
  assert.equal((await post()).status,200);
  assert.equal(reads,2);
  await f.grants.revoke((await f.grants.list())[0].id);
  assert.equal((await post()).status,403);
  assert.equal(posts,4);
});

test('the system relay pins Gemini native streaming to the granted path model', async t => {
  const f = fixture(t);
  f.select('Always allow');
  const protocol = 'google-generative-ai', model = 'gemini-4-carbon';
  const proxyPath = '/api/auth/sub2api/llm-proxy/v1beta';
  const suffix = `/models/${model}:streamGenerateContent?alt=sse`;
  const body = { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] };
  let posts = 0;
  const relay = await projectAccess({ ...f, target, current: async () => true, fetcher: async (url, init) => {
    const headers = new Headers(init.headers);
    if (url.pathname === '/api/ai/catalog') {
      assert.equal(headers.get('x-steamharness-ai-protocol'), protocol);
      return Response.json({ errCode: 0, data: { credentials: [{ id: 'carbon', providerType: protocol, models: [model],
        proxyPath, credentialToken: 'server-scoped-key', expiresAt: new Date(Date.now() + 3600_000).toISOString(), revalidateOnUse: true }] } });
    }
    posts++;
    assert.equal(url.pathname + url.search, proxyPath + suffix);
    assert.equal(headers.get('x-goog-api-key'), 'server-scoped-key');
    assert.deepEqual(JSON.parse(init.body), body);
    return new Response('data: fixture\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  const [, ai] = relay.auth(undefined, connection);
  const read = headers => request(ai.serverUrl + '/api/ai/catalog', ai.accessToken, undefined, headers).then(res => res.json());
  assert.deepEqual((await read()).data.credentials, []);
  const { data } = await read({ 'x-steamharness-ai-protocol': protocol });
  assert.doesNotMatch(JSON.stringify(data), /server-scoped-key|studio-account-original/);
  const [record] = data.credentials;
  const post = (path, input = body) => fetch(ai.serverUrl + record.proxyPath + path, { method: 'POST',
    headers: { 'x-goog-api-key': record.credentialToken, 'content-type': 'application/json' }, body: JSON.stringify(input) });
  assert.equal((await post(suffix.replace(model, 'gemini-4-neon'))).status, 403);
  assert.equal((await post(suffix, { ...body, model: 'gemini-4-neon' })).status, 403);
  assert.equal((await post(suffix.replace('?alt=sse', '?alt=json'))).status, 403);
  assert.equal(await (await post(suffix)).text(), 'data: fixture\n\n');
  await f.grants.revoke((await f.grants.list())[0].id);
  assert.equal((await post(suffix)).status, 403);
  assert.equal(posts, 1);
});

test('new workers share an active catalog while a single refresh is slow, with hard expiry and logout',async t=>{
  const f=fixture(t), started=Promise.withResolvers(), slow=Promise.withResolvers();
  let reads=0, now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const relay=await projectAccess({...f,target,trustedBuiltin:true,current:async()=>true,fetcher:async()=>{
    if (++reads===2) { started.resolve(); await slow.promise; }
    return Response.json({errCode:0,data:{credentials:[{
      id:'one',providerType:'openai-responses',models:['one'],proxyPath:'/api/ai/proxy/v1',
      revalidateOnUse:true,expiresAt:new Date(now+3600000).toISOString(),credentialToken:'secret-'+reads,
    }]}});
  }});
  const [,ai]=relay.auth(undefined,connection);
  const read=()=>request(ai.serverUrl+'/api/ai/catalog',ai.accessToken);
  const first=await (await read()).json();
  assert.equal((await read()).status,200);
  assert.equal(reads,1);
  now+=31_000;
  try {
    const warm=read();
    await started.promise;
    assert.deepEqual((await (await warm).json()).data.credentials,first.data.credentials);
    assert.deepEqual((await (await read()).json()).data.credentials,first.data.credentials);
    assert.equal(reads,2);
  } finally { slow.resolve(); }
  await new Promise(resolve=>setImmediate(resolve));
  now+=3600000;
  assert.equal((await read()).status,200);
  assert.equal(reads,3);
  relay.auth();
  assert.equal((await read()).status,403);
  assert.doesNotMatch(JSON.stringify(first),/secret-|revalidateOnUse/);
});

test('a failed refresh in the final minute keeps an active grant only until expiration',async t=>{
  const f=fixture(t);
  let reads=0, posts=0, now=Date.now();
  const expiry=now+45000;
  t.mock.method(Date,'now',()=>now);
  const relay=await projectAccess({...f,target,trustedBuiltin:true,current:async()=>true,fetcher:async (_url,init)=>{
    if(init.method==='POST'){
      posts++;
      if(posts===1) throw new TypeError('fetch failed');
      return new Response('done');
    }
    if(++reads>1) return new Response(null,{status:503});
    return Response.json({errCode:0,data:{credentials:[{
      id:'model',providerType:'openai-responses',models:['one'],proxyPath:'/api/ai/proxy/v1',
      revalidateOnUse:true,expiresAt:new Date(expiry).toISOString(),credentialToken:'private',
    }]}});
  }});
  const [,ai]=relay.auth(undefined,connection);
  const read=()=>request(ai.serverUrl+'/api/ai/catalog',ai.accessToken);
  const [item]=(await (await read()).json()).data.credentials;
  const post=()=>request(ai.serverUrl+item.proxyPath+'/responses',item.credentialToken,'one');
  assert.equal((await post()).status,502);
  assert.equal(posts,1);
  now+=31000;
  assert.equal((await read()).status,200);
  assert.equal((await post()).status,200);
  assert.equal(reads,2);
  now=expiry;
  assert.equal((await post()).status,503);
  assert.equal(posts,2);
});

test('a fast refresh during project validation publishes the newer model scope',async t=>{
  const f=fixture(t);
  let now=Date.now(), reads=0;
  t.mock.method(Date,'now',()=>now);
  const relay=await projectAccess({...f,target,trustedBuiltin:true,current:async()=>{
    await new Promise(resolve=>setImmediate(resolve)); return true;
  },fetcher:async()=>Response.json({errCode:0,data:{credentials:[{
    id:'one',providerType:'openai-responses',models:['revision-'+(++reads)],proxyPath:'/api/ai/proxy/v1',
    revalidateOnUse:true,expiresAt:new Date(now+3600000).toISOString(),credentialToken:'secret',
  }]}})});
  const [,ai]=relay.auth(undefined,connection);
  const read=async()=> (await (await request(ai.serverUrl+'/api/ai/catalog',ai.accessToken)).json()).data.credentials[0];
  const one=await read();
  now+=31_000;
  const two=await read();
  assert.deepEqual(two.models,['revision-2']);
  assert.equal((await request(ai.serverUrl+one.proxyPath+'/responses',one.credentialToken,'revision-1')).status,403);
});

test('a cancelled catalog waiter leaves its replacement connected to the original read',async t=>{
  const f=fixture(t), started=Promise.withResolvers(), release=Promise.withResolvers();
  let reads=0;
  const relay=await projectAccess({...f,target,trustedBuiltin:true,current:async()=>true,fetcher:async(_url,init)=>{
    reads++; started.resolve(init.signal); await release.promise;
    return Response.json({errCode:0,data:{credentials:[]}});
  }});
  const [,ai]=relay.auth(undefined,connection);
  const url=ai.serverUrl+'/api/ai/catalog', caller=new AbortController();
  const first=fetch(url,{headers:{authorization:'Bearer '+ai.accessToken},signal:caller.signal});
  const signal=await started.promise;
  caller.abort(); await assert.rejects(first);
  const second=request(url,ai.accessToken);
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(signal.aborted,false);release.resolve();
  assert.equal((await second).status,200);
  assert.equal(reads,1);
});

test('history rejections retain only the recovery code and never expose provider details',async t=>{
  const f=fixture(t);
  const relay=await projectAccess({...f,target,trustedBuiltin:true,current:async()=>true,fetcher:async url=>
    url.pathname==='/api/ai/catalog' ? Response.json({errCode:0,data:{credentials:[{
      id:'one',providerType:'openai-responses',models:['one'],proxyPath:'/api/ai/proxy/v1',credentialToken:'private',
    }]}}) : Response.json({error:{message:'The `reasoning_text` in the thinking mode must be passed back to the API. (request_id: secret)'}},{status:400})});
  const [,ai]=relay.auth(undefined,connection);
  const [entry]=(await (await request(ai.serverUrl+'/api/ai/catalog',ai.accessToken)).json()).data.credentials;
  const result=await request(ai.serverUrl+entry.proxyPath+'/responses',entry.credentialToken,'one');
  assert.equal(result.status,400);
  assert.deepEqual((await result.json()).error,{code:'AI_MODEL_HISTORY_REJECTED',message:'The model reply was interrupted.'});
});

test('only recognized system model failures preserve their codes across the relay',async t=>{
  const f=fixture(t);
  let status=502, code='AI_GATEWAY_AUTH_REJECTED';
  const relay=await projectAccess({...f,target,trustedBuiltin:true,current:async()=>true,fetcher:async url=>
    url.pathname==='/api/ai/catalog' ? Response.json({errCode:0,data:{credentials:[{
      id:'one',providerType:'openai-responses',models:['one'],proxyPath:'/api/ai/proxy/v1',credentialToken:'private',
    }]}}) : Response.json({error:{code,message:'private-message',secret:'private-key'}},{status})});
  const [,ai]=relay.auth(undefined,connection);
  const [entry]=(await (await request(ai.serverUrl+'/api/ai/catalog',ai.accessToken)).json()).data.credentials;
  const post=()=>request(ai.serverUrl+entry.proxyPath+'/responses',entry.credentialToken,'one');
  for ([status,code] of [[502,'AI_GATEWAY_AUTH_REJECTED'],[429,'AI_ADMISSION_BUSY']]) {
    const result=await post();
    assert.equal(result.status,status);
    const body=await result.json();
    assert.equal(body.error.code,code);
    assert.doesNotMatch(JSON.stringify(body),/private/);
    if (status===502) {
      assert.equal(body.error.message,'The model reply was interrupted.');
      mod.exports.configureLocalization(chinese,'zh-CN');
      try {
        assert.deepEqual((await (await post()).json()).error,{code,message:'模型回复中断。'});
      } finally { mod.exports.configureLocalization({},'en'); }
    }
  }
  status=502; code='private-unrecognized';
  assert.equal(await (await post()).text(),'');
});

test('revoking System AI while looking up a credential aborts the turn and rotates both proxy tokens',async t=>{
  const f=fixture(t);f.select('Always allow');
  const issued={id:'plan',providerType:'openai-responses',models:['one'],proxyPath:'/api/ai/proxy/v1',credentialToken:'private'};
  const pending=Promise.withResolvers(), release=Promise.withResolvers();
  let reads=0,posts=0,rotated;
  const relay=await projectAccess({...f,target,current:async()=>true,onRotation:(_,keys)=>{rotated=keys;},fetcher:async(url,options)=>{
    if (options.method==='POST') {posts++;return new Response('unexpected');}
    if (++reads===2) {pending.resolve(options.signal);await release.promise;}
    return Response.json({errCode:0,data:{credentials:[issued]}});
  }});
  const [,ai]=relay.auth(undefined,connection);
  const read=key=>request(ai.serverUrl+'/api/ai/catalog',key);
  const catalog=await (await read(ai.accessToken)).json();
  const entry=catalog.data.credentials[0];
  const run=()=>request(ai.serverUrl+entry.proxyPath+'/responses',entry.credentialToken,'one');
  const job=run(); const signal=await pending.promise;
  await f.grants.revoke((await f.grants.list())[0].id);
  assert.ok(signal.aborted); release.resolve();
  assert.equal((await job).status,403);assert.equal(posts,0);
  assert.notEqual(rotated[1].accessToken,ai.accessToken);
  assert.equal((await read(ai.accessToken)).status,403);
  assert.equal((await read(rotated[1].accessToken)).status,200);
  assert.equal((await run()).status,403);assert.equal(posts,0);
});
test('conversation identity contains only the avatar; account roles and credentials stay in the host',()=>{
  const avatarUrl='data:image/webp;base64,YWJj';
  const user={userId:'private-identity',displayName:'Name',email:'name@example.test',avatarUrl};
  const state={...connection,user,status:'authenticated'};
  assert.deepEqual(mod.exports.conversationViewer(state), {version:1,signedIn:true,avatarUrl});
  assert.deepEqual(mod.exports.conversationViewer({...state,status:'signed-out'}),{version:1,signedIn:false});
  const unsafe=mod.exports.conversationViewer({...state,user:{...user,avatarUrl:'https://example.test/avatar?token=secret'}});
  assert.match(unsafe.avatarUrl,/^data:image\/svg/);
  assert.doesNotMatch(JSON.stringify(unsafe), /private-identity|token|example.test/);
});

test('cancel and deny return distinct localized results without reaching either model service', async t=>{
  const f=fixture(t); let calls=0;
  const relay=await projectAccess({...f,target,current:async()=>true,fetcher:async()=>{calls++;throw Error('not expected');}});
  const [,ai]=relay.auth(undefined,connection);
  const [model]=relay.settings(settings).agent.models;
  t.after(()=>mod.exports.configureLocalization({},'en'));
  for (const zh of [false,true]) {
    mod.exports.configureLocalization(zh?chinese:{},zh?'zh-CN':'en');
    for(const cancel of [true,false]) {
      f.select(cancel?undefined:zh?'拒绝':'Deny');
      for(const [response,label] of [[await request(ai.serverUrl+'/api/ai/catalog',ai.accessToken),zh?'系统 AI':'System AI'],
        [await request(model.baseUrl+'/chat/completions',model.apiKey,model.model),zh?'自定义模型':'Custom models']]) {
        const body = await response.json();
        assert.equal(response.status,403);
        assert.equal(body.errCode,cancel?40301:40302);
        assert.equal(body.errMessage,zh?(cancel?`已取消本次${label}${label==='系统 AI'?' ':''}授权。`:`已拒绝此项目使用${label}。`):
          (cancel?`Authorization cancelled: ${label}.`:`Project access denied: ${label}.`));
        assert.equal(body.error.message,body.errMessage);
        assert.doesNotMatch(JSON.stringify(body),/original|HTTP 403|invalid response/);
      }
    }
  }
  assert.equal(calls,0); assert.deepEqual(await f.grants.list(),[]);
});
test('custom requests use a scoped endpoint, enforce the selected model and deny a revoked grant',async t=>{
  const f=fixture(t), calls=[];
  const relay=await projectAccess({...f,target,current:async()=>true,fetcher:async(url,init)=>{
    calls.push([String(url),init.headers.Authorization,init.redirect]);return new Response('ok');
  }});
  const [model]=relay.settings(settings).agent.models;
  assert.doesNotMatch(JSON.stringify(model),/original-custom-key|provider.invalid/);
  const url=model.baseUrl+'/chat/completions';
  assert.equal((await request(url,model.apiKey,model.model)).status,403);
  f.select('Allow once');
  for(const [path,key,id] of [[url,'bad',model.model],[url,model.apiKey,'other'],[url+'/other',model.apiKey,model.model]])
    assert.equal((await request(path,key,id)).status,403);
  assert.equal((await request(url,model.apiKey,model.model,{origin:'https://page.invalid'})).status,403);
  assert.equal(calls.length,0);
  assert.equal(await (await request(url,model.apiKey,model.model)).text(),'ok');
  assert.deepEqual(calls,[['https://provider.invalid/v1/chat/completions','Bearer original-custom-key','error']]);
  const [row]=await f.grants.list();assert.equal(row.temporary,true);
  await f.grants.revoke(row.id); f.select('Deny');
  assert.equal((await request(url,model.apiKey,model.model)).status,403);
  relay.close();await assert.rejects(request(url,model.apiKey,model.model));
});
test('custom models keep protocol, attributes and stream through a scoped relay after reconnect', async t => {
  const f = fixture(t); f.select('Always allow');
  for (const [apiKind,suffix] of [['openai-responses','/responses'],['openai-completions','/chat/completions'],['anthropic-messages','/messages']]) {
    const make = () => projectAccess({...f,target,current:async()=>true,fetcher:async(url,init)=>{
      assert.equal(url.href,custom.baseUrl+suffix);
      assert.equal(init.redirect,'error');
      const headers = new Headers(init.headers);
      assert.equal(headers.get(apiKind==='anthropic-messages'?'x-api-key':'authorization'),apiKind==='anthropic-messages'?custom.apiKey:`Bearer ${custom.apiKey}`);
      assert.equal(headers.get('x-forwarded-host'),null);
      assert.deepEqual(JSON.parse(init.body),{model:custom.model,stream:true});
      return new Response('data: ok\n\n',{headers:{'content-type':'text/event-stream'}});
    }});
    const modelAttributes = {custom:{reasoning:true}};
    const snapshot = relay => relay.settings({agent:{...settings.agent,models:[{...custom,apiKind}],modelAttributes}}).agent;
    const relay=await make(), next=await make();
    const previous=snapshot(relay).models[0], current=snapshot(next).models[0];
    assert.deepEqual(snapshot(next).modelAttributes,modelAttributes);
    assert.notEqual(previous.apiKey,current.apiKey);
    assert.notEqual(previous.baseUrl,current.baseUrl);
    assert.equal(new URL(previous.baseUrl).pathname,new URL(current.baseUrl).pathname);
    assert.equal((await request(current.baseUrl+suffix,previous.apiKey,current.model)).status,403);
    const auth=apiKind==='anthropic-messages'?{'x-api-key':current.apiKey}:{authorization:`Bearer ${current.apiKey}`};
    const result=await fetch(current.baseUrl+suffix,{method:'POST',headers:{...auth,'content-type':'application/json','x-forwarded-host':'invalid.example'},body:JSON.stringify({model:current.model,stream:true})});
    assert.equal(result.headers.get('content-type'),'text/event-stream');
    assert.equal(await result.text(),'data: ok\n\n');
    relay.close(); next.close();
  }
});

test('System AI catalog preserves retryable failures without exposing upstream errors or headers',async t=>{
  const f=fixture(t);
  let fetchCatalog;
  const relay=await projectAccess({...f,target,trustedBuiltin:true,current:async()=>true,fetcher:()=>fetchCatalog()});
  const [,ai]=relay.auth(undefined,connection);
  for (const [reply,status,delay] of [
    [()=>{throw new TypeError('private-network-detail');},502],
    [()=>new Response('private-body',{status:503,headers:{'Retry-After':'3','Set-Cookie':'private-cookie'}}),503,'3'],
    [()=>new Response('private-body',{status:429,headers:{'Retry-After':'private-header'}}),429],
    [()=>new Response('private-body',{status:403}),403],
    [()=>new Response('private-body',{status:401}),401],
    [()=>new Response('not JSON'),502],
  ]) {
    fetchCatalog=reply;
    const response=await request(ai.serverUrl+'/api/ai/catalog',ai.accessToken);
    assert.equal(response.status,status);
    assert.equal(response.headers.get('retry-after'),delay??null);
    assert.equal(response.headers.get('set-cookie'),null);
    const body=await response.json();
    assert.equal(body.errCode,status); assert.ok(body.errMessage);
    assert.doesNotMatch(JSON.stringify(body),/private-|studio-account-original/);
  }
  const denied=await request(ai.serverUrl+'/api/ai/catalog','invalid');
  assert.equal(denied.status,403); assert.equal((await denied.json()).errCode,403);
});

test('model throttling forwards only a validated retry delay and a safe error code, without replaying the POST',async t=>{
  const f=fixture(t);
  let reply,posts=0;
  const relay=await projectAccess({...f,target,trustedBuiltin:true,current:async()=>true,fetcher:async(url,init)=>{
    if(init.method==='POST'){posts++;return reply;}
    return Response.json({errCode:0,data:{credentials:[{id:'group',providerType:'openai-responses',models:['one'],
      proxyPath:'/api/ai/proxy/v1',credentialToken:'private-token'}]}});
  }});
  const [,ai]=relay.auth(undefined,connection);
  const [item]=(await (await request(ai.serverUrl+'/api/ai/catalog',ai.accessToken)).json()).data.credentials;
  const date=new Date(Date.now()+30_000).toUTCString();
  for (const [delay,body,code] of [
    ['30',null,'rate_limit_exceeded'],
    [date,'<html>private-body</html>','rate_limit_exceeded'],
    ['private-header',JSON.stringify({error:{code:'private-code',message:'private-message'}}),'rate_limit_exceeded'],
    ['1',JSON.stringify({error:{code:'insufficient_quota',message:'private-message'}}),'insufficient_quota'],
    ['3',JSON.stringify({error:{code:'insufficient_quota',message:'x'.repeat(16_384)}}),'rate_limit_exceeded'],
  ]) {
    reply=new Response(body,{status:429,headers:{'content-type':'application/json','Retry-After':delay,
      'set-cookie':'private-cookie','x-private':'private-value'}});
    const before=posts;
    const response=await request(ai.serverUrl+item.proxyPath+'/responses',item.credentialToken,'one');
    assert.equal(posts,before+1);
    assert.equal(response.status,429);
    assert.equal(response.headers.get('retry-after'),delay==='private-header'?null:delay);
    assert.equal(response.headers.get('set-cookie'),null);assert.equal(response.headers.get('x-private'),null);
    const error=await response.json();
    assert.equal(error.error.code,code);assert.ok(error.error.message);
    assert.doesNotMatch(JSON.stringify(error),/private-|studio-account-original/);
  }
});

test('the model relay distinguishes an unsupported clock from generic 400 responses without forwarding private details', async t => {
  const f = fixture(t);
  const model = 'gpt-6.3-astra';
  let status = 400, rejection = {}, posts = 0;
  const relay = await projectAccess({ ...f, target, trustedBuiltin: true, current: async () => true, fetcher: async url => {
    if (url.pathname === '/api/ai/catalog') return Response.json({ errCode: 0, data: { credentials: [{
      id: 'plan', providerType: 'openai-responses', models: [model], proxyPath: '/api/ai/proxy/v1', credentialToken: 'private-token',
    }] } });
    posts++;
    return Response.json(rejection, { status, headers: { 'x-private': 'private-header' } });
  } });
  const [, ai] = relay.auth(undefined, connection);
  const [record] = (await (await request(ai.serverUrl + '/api/ai/catalog', ai.accessToken)).json()).data.credentials;
  const send = (persistent = true) => fetch(ai.serverUrl + record.proxyPath + '/responses', { method: 'POST',
    headers: { authorization: 'Bearer ' + record.credentialToken, 'content-type': 'application/json' },
    body: JSON.stringify({ model, reasoning: persistent === 'codex' ? { effort: 'disabled' }
      : persistent ? { experimental: { persistent: { deadline: '24h' } } } : { effort: 'max' } }),
  });
  t.after(() => mod.exports.configureLocalization({}, 'en'));
  for (const zh of [true, false]) {
    mod.exports.configureLocalization(zh ? chinese : {}, zh ? 'zh-CN' : 'en');
    rejection = { error: { type: 'invalid_request_error', message: 'Unsupported tool type: clock', details: 'private-endpoint' } };
    const response = await send();
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('x-private'), null);
    const result = await response.json();
    assert.equal(result.error.code, 'PERSISTENT_CLOCK_UNSUPPORTED');
    assert.match(result.error.message, zh ? /托管 clock/ : /hosted clock/);
    assert.doesNotMatch(JSON.stringify(result), /private-|invalid_request_error/);
    rejection = { error: { param: 'reasoning.effort', message: "Invalid value: 'disabled'.", details: 'private-endpoint' } };
    const codex = await (await send('codex')).json();
    assert.equal(codex.error.code, 'PERSISTENT_REASONING_UNSUPPORTED');
    assert.match(codex.error.message, zh ? /持续推理/ : /Persistent reasoning/);
    assert.doesNotMatch(JSON.stringify(codex), /private-|disabled/);
    assert.equal(await (await send(false)).text(), '');
  }
  for (const message of ['Unsupported tool type: read', 'invalid input', 'Unsupported tool type: clock (private)', 'private'.repeat(2048)]) {
    rejection = { error: { message } };
    assert.equal(await (await send()).text(), '');
  }
  status = 403;
  rejection = { errCode: 403, data: { code: 'PERSISTENT_REASONING_UNSUPPORTED' }, errMessage: 'private-message' };
  const denied = await send();
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, 'PERSISTENT_REASONING_UNSUPPORTED');
  assert.equal(posts, 11);
});

test('model quota windows survive the relay in both languages without leaking provider text',async t=>{
  const f=fixture(t);
  let body;
  const relay=await projectAccess({...f,target,trustedBuiltin:true,current:async()=>true,fetcher:async()=>Response.json(body,{status:429})});
  const [model]=relay.settings(settings).agent.models;
  t.after(()=>mod.exports.configureLocalization({},'en'));
  for(const zh of [true,false]) {
    mod.exports.configureLocalization(zh?chinese:{},zh?'zh-CN':'en');
    for(const [detail,expected,reason] of [
      [{code:'USAGE_LIMIT_EXCEEDED',message:'error: code=429 reason="DAILY_LIMIT_EXCEEDED" message="daily usage limit exceeded" metadata=map[private-data]'},zh?/今日/:/daily/i,'DAILY_LIMIT_EXCEEDED'],
      [{code:'usage_limit_exceeded',reason:'WEEKLY_LIMIT_EXCEEDED'},zh?/本周/:/weekly/i,'WEEKLY_LIMIT_EXCEEDED'],
      [{type:'MONTHLY_LIMIT_EXCEEDED'},zh?/本月/:/monthly/i,'MONTHLY_LIMIT_EXCEEDED'],
      [{code:'USAGE_LIMIT_EXCEEDED'},zh?/额度已用完/:/quota exhausted/i],
      [{code:'RATE_LIMIT_EXCEEDED',message:'private-data DAILY_LIMIT_EXCEEDED'},undefined],
    ]) {
      body={error:detail};
      const response=await request(model.baseUrl+'/chat/completions',model.apiKey,model.model);
      assert.equal(response.status,429);
      const result=await response.json();
      assert.equal(result.error.code,expected?'insufficient_quota':'rate_limit_exceeded');
      if(expected) assert.match(result.error.message,expected);
      assert.equal(result.error.reason,reason);
      assert.doesNotMatch(result.error.message,/private-data|metadata|LIMIT_EXCEEDED/);
    }
  }
});

test('a transient catalog failure before a System AI model call never starts the upstream model',async t=>{
  const f=fixture(t);
  let reads=0,posts=0;
  const relay=await projectAccess({...f,target,trustedBuiltin:true,current:async()=>true,fetcher:async(url,init)=>{
    if (init.method==='POST') { posts++;return new Response('stream'); }
    if (++reads===2) throw new TypeError('private-network-detail');
    return Response.json({errCode:0,data:{credentials:[{id:'group',providerType:'openai-responses',models:['one'],
      proxyPath:'/api/ai/proxy/v1',credentialToken:'private-token'}]}});
  }});
  const [,ai]=relay.auth(undefined,connection);
  const [item]=(await (await request(ai.serverUrl+'/api/ai/catalog',ai.accessToken)).json()).data.credentials;
  const call=()=>request(ai.serverUrl+item.proxyPath+'/responses',item.credentialToken,'one');
  const failure=await call();
  assert.equal(failure.status,502); assert.doesNotMatch(await failure.text(),/private-/); assert.equal(posts,0);
  assert.equal((await call()).status,200); assert.equal(posts,1);
});

for (const retained of [true,false]) test(`concurrent catalog refresh rechecks the current System AI grant and model (retained=${retained})`,async t=>{
  const f=fixture(t), checking=Promise.withResolvers(), resume=Promise.withResolvers();
  let hold=false,posts=0;
  const issued={id:'group',providerType:'openai-responses',models:['one'],proxyPath:'/api/ai/proxy/v1',credentialToken:'private-token'};
  const relay=await projectAccess({...f,target,trustedBuiltin:true,current:async()=>{
    if (hold) { hold=false;checking.resolve();await resume.promise; }
    return true;
  },fetcher:async(_url,init)=>{
    if (init.method==='POST') {posts++;return new Response('stream');}
    return Response.json({errCode:0,data:{credentials:[issued]}});
  }});
  const [,ai]=relay.auth(undefined,connection);
  const read=async()=> (await (await request(ai.serverUrl+'/api/ai/catalog',ai.accessToken)).json()).data.credentials[0];
  const initial=await read();
  hold=true;
  const pending=request(ai.serverUrl+initial.proxyPath+'/responses',initial.credentialToken,'one');
  try {
    await checking.promise;
    issued.models=retained?['one','two']:['two'];
    await read();
    issued.models=['one','two']; // The scoped grant must also allow the model, not just the next upstream lookup.
  } finally {resume.resolve();}
  assert.equal((await pending).status,retained?200:403);
  assert.equal(posts,retained?1:0);
});

test('system access never returns the server credential, enforces provider paths and rotates on logout',async t=>{
  const f=fixture(t); f.select('Always allow');
  const issued={id:'group',name:'Example',platform:'example',providerType:'openai-responses',models:['one'],
    proxyPath:'/api/ai/proxy/v1',credentialToken:'original-provider-token',expiresAt:new Date(Date.now()+60000).toISOString()};
  const relay=await projectAccess({...f,target,current:async()=>true,fetcher:async(url,init)=>{
    if (url.pathname==='/api/ai/catalog') return Response.json({errCode:0,data:{credentials:[issued]}});
    assert.equal(url.href,'https://server.invalid/api/ai/proxy/v1/responses');
    assert.equal(init.headers.Authorization,'Bearer original-provider-token');return new Response('stream');
  }});
  const [project,ai]=relay.auth(connection,connection);
  const url=ai.serverUrl+'/api/ai/catalog';
  assert.equal((await request(url,project.accessToken)).status,403);
  const view=await (await request(url,ai.accessToken)).json();
  assert.equal(view.errMessage,'', 'Core requires the full Server response envelope');
  assert.doesNotMatch(JSON.stringify(view),/original-provider-token|studio-account-original/);
  const [item]=view.data.credentials;
  const endpoint=ai.serverUrl+item.proxyPath+'/responses';
  assert.equal((await request(endpoint,item.credentialToken,'other')).status,403);
  assert.equal(await (await request(endpoint,item.credentialToken,'one')).text(),'stream');
  relay.auth();assert.equal((await request(url,ai.accessToken)).status,403);
  assert.equal((await request(endpoint,item.credentialToken,'one')).status,403);
});
test('background requests require a second grant and never open prompts',async t=>{
  const f=fixture(t);f.select('Always allow');
  await f.grants.allows(target,'custom',true,f.signal);
  const relay=await projectAccess({...f,target,background:true,current:async()=>true,fetcher:async()=>new Response('ok')});
  const [model]=relay.settings(settings).agent.models;
  const call=()=>request(model.baseUrl+'/chat/completions',model.apiKey,model.model);
  assert.equal((await call()).status,403);assert.equal(f.prompts,1);
  await f.grants.allows(target,'background',true,f.signal);
  assert.equal((await call()).status,200);assert.equal(f.prompts,2);
});

test('no-cache catalog reads and updated system model settings refresh a warm snapshot immediately', async t => {
  const f = fixture(t);
  f.select('Always allow');
  const protocol = 'google-generative-ai';
  const base = {
    id: 'model:gpt-6.2-sol', name: 'GPT-6.2 Sol', platform: 'System AI', providerType: 'openai-responses',
    models: ['gpt-6.2-sol'], proxyPath: '/api/auth/sub2api/llm-proxy/v1',
    credentialToken: 'sol-token', expiresAt: new Date(Date.now() + 3600_000).toISOString(), revalidateOnUse: true,
  };
  const neon = {
    id: 'model:gemini-4-neon', name: 'Gemini 4 Neon', platform: 'System AI', providerType: protocol,
    protocols: [protocol], models: ['gemini-4-neon'], proxyPath: '/api/auth/sub2api/llm-proxy/v1beta',
    credentialToken: 'neon-token', expiresAt: new Date(Date.now() + 3600_000).toISOString(), revalidateOnUse: true,
  };
  const carbon = {
    id: 'model:gemini-4-carbon', name: 'Gemini 4 Carbon', platform: 'System AI', providerType: protocol,
    protocols: [protocol], models: ['gemini-4-carbon'], proxyPath: '/api/auth/sub2api/llm-proxy/v1beta',
    credentialToken: 'carbon-token', expiresAt: new Date(Date.now() + 3600_000).toISOString(), revalidateOnUse: true,
  };
  let stage = 0;
  let reads = 0;
  const relay = await projectAccess({ ...f, target, trustedBuiltin: true, current: async () => true, fetcher: async (url) => {
    if (url.pathname === '/api/ai/catalog') {
      reads++;
      const credentials = stage === 0 ? [base] : stage === 1 ? [base, neon] : [base, neon, carbon];
      return Response.json({ errCode: 0, data: { credentials } });
    }
    return new Response('ok');
  } });
  const [, ai] = relay.auth(undefined, connection);
  const read = (headers = {}) => request(ai.serverUrl + '/api/ai/catalog', ai.accessToken, undefined, {
    'x-steamharness-ai-protocol': protocol, ...headers,
  }).then(res => res.json());

  // 1. Prime snapshot with only GPT-6.2 Sol.
  assert.deepEqual((await read()).data.credentials.map(c => c.id), ['model:gpt-6.2-sol']);
  assert.equal(reads, 1);

  // 2. Enabling gemini-4-neon upstream: a no-cache read bypasses the warm snapshot immediately.
  stage = 1;
  assert.deepEqual((await read()).data.credentials.map(c => c.id), ['model:gpt-6.2-sol']);
  assert.equal(reads, 1);
  assert.deepEqual((await read({ 'cache-control': 'no-cache' })).data.credentials.map(c => c.id), ['model:gpt-6.2-sol', 'model:gemini-4-neon']);
  assert.equal(reads, 2);

  // 3. Pushing updated user settings that include gemini-4-carbon invalidates the warm snapshot on the next normal read.
  stage = 2;
  relay.settings({ agent: { models: [
    { id: 'sys-carbon', name: 'Gemini 4 Carbon', source: 'system', credentialId: 'model:gemini-4-carbon', model: 'gemini-4-carbon' },
  ] } });
  assert.deepEqual((await read()).data.credentials.map(c => c.id), ['model:gpt-6.2-sol', 'model:gemini-4-neon', 'model:gemini-4-carbon']);
  assert.equal(reads, 3);
});

test('a no-cache refresh superseding an in-flight catalog read resolves both callers with fresh data and never returns 403', async t => {
  const f = fixture(t);
  const protocol = 'google-generative-ai';
  const base = {
    id: 'model:gpt-6.2-sol', name: 'GPT-6.2 Sol', platform: 'System AI', providerType: 'openai-responses',
    models: ['gpt-6.2-sol'], proxyPath: '/api/auth/sub2api/llm-proxy/v1',
    credentialToken: 'sol-token', expiresAt: new Date(Date.now() + 3600_000).toISOString(), revalidateOnUse: true,
  };
  const neon = {
    id: 'model:gemini-4-neon', name: 'Gemini 4 Neon', platform: 'System AI', providerType: protocol,
    protocols: [protocol], models: ['gemini-4-neon'], proxyPath: '/api/auth/sub2api/llm-proxy/v1beta',
    credentialToken: 'neon-token', expiresAt: new Date(Date.now() + 3600_000).toISOString(), revalidateOnUse: true,
  };
  const firstStarted = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  let reads = 0;
  const relay = await projectAccess({ ...f, target, trustedBuiltin: true, current: async () => true, fetcher: async (url) => {
    if (url.pathname === '/api/ai/catalog') {
      const n = ++reads;
      if (n === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
        return Response.json({ errCode: 0, data: { credentials: [base] } });
      }
      return Response.json({ errCode: 0, data: { credentials: [base, neon] } });
    }
    return new Response('ok');
  } });
  const [, ai] = relay.auth(undefined, connection);
  const read = (headers = {}) => request(ai.serverUrl + '/api/ai/catalog', ai.accessToken, undefined, {
    'x-steamharness-ai-protocol': protocol, ...headers,
  });

  const first = read();
  await firstStarted.promise;
  // Supersede the slow in-flight read with a fresh no-cache read that completes first.
  const secondRes = await read({ 'cache-control': 'no-cache' });
  assert.equal(secondRes.status, 200);
  assert.deepEqual((await secondRes.json()).data.credentials.map(c => c.id), ['model:gpt-6.2-sol', 'model:gemini-4-neon']);

  // Now let the older in-flight read finish: caller 1 must still get 200 with fresh records, not 403 or stale records.
  releaseFirst.resolve();
  const firstRes = await first;
  assert.equal(firstRes.status, 200);
  assert.deepEqual((await firstRes.json()).data.credentials.map(c => c.id), ['model:gpt-6.2-sol', 'model:gemini-4-neon']);
  assert.equal(reads, 2);
});
