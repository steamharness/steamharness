import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import chinese from '../extensions/studio-workstation/l10n/bundle.l10n.zh-cn.json' with {type:'json'};
import test from 'node:test';
import { build } from 'esbuild';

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
