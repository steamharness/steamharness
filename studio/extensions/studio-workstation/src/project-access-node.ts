import { createHash, randomBytes } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Capability, GrantTarget, ProjectGrants } from './project-grants';
import type { Connection } from './workflow-auth-client';
import type { StudioUserSettings } from './user-settings';
import type { ConfiguredAgentModel } from './user-model-types';

const nonce = () => randomBytes(32).toString('hex');
const forbidden = () => { throw new Error('Access denied'); };
const endpoint = (base: string, route: string) => {
  const origin = new URL(base);
  const url = new URL(base.replace(/\/+$/, '') + route);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash || url.origin !== origin.origin) forbidden();
  return url;
};

export async function permissionTarget(directory: string, id: string, name: string, instance?: {id:string;directory:string}): Promise<GrantTarget> {
  const root = await realpath(directory);
  const file = await readFile(join(root, 'steamharness.json'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '{}';
  });
  const manifest = JSON.parse(file);
  if (manifest.id && manifest.id !== id) forbidden();
  const store = manifest.storeInstall;
  const source = JSON.stringify([store ? ['store',store.origin,store.entryId] : [manifest.distribution?.kind ?? 'source'],
    instance && [instance.id,await realpath(instance.directory)]]);
  return { directory: root, id, source, name };
}

type Custom = Extract<ConfiguredAgentModel,{source:'third-party'}>;
// A new host gets a new port and bearer. The CLI can recognize the same
// provider endpoint after a reconnect without knowing its URL or API key.
function customRoute(model: Custom) {
  const endpointId = createHash('sha256').update(model.baseUrl.replace(/\/+$/, '')).digest('hex');
  return `/custom/${model.id}/${endpointId}/v1`;
}
interface AccessOptions {
  target: GrantTarget;
  grants?: ProjectGrants;
  trustedBuiltin: boolean;
  background: boolean;
  signal: AbortSignal;
  current(): Promise<boolean>;
  fetcher?: typeof fetch;
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size=0;
  for await (const chunk of req) {
    if ((size+=chunk.length)>50*1024*1024) forbidden();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** This relay only accepts project-scoped capabilities. No client-supplied destination, cookie or redirect is forwarded. */
export async function projectAccess(options: AccessOptions) {
  const {target, grants, background, trustedBuiltin} = options;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([options.signal,lifetime.signal]);
  const fetcher = options.fetcher ?? fetch;
  const custom = new Map<string,{model:Custom; key:string}>();
  const system = new Map<string,{key:string;id:string;models:string[];providerType:string}>();
  let project: Connection | undefined, ai: Connection | undefined;
  let projectKey=nonce(), aiKey=nonce(), requests = new AbortController();
  const invalidate = () => { requests.abort(); requests = new AbortController(); };
  const unwatch = grants?.watch(invalidate,target);
  const allowed = async (capability: Capability, interactive = !background) => {
    if (signal.aborted || !await options.current()) return false;
    if (background && !await grants?.allows(target,'background',false,signal)) return false;
    const ok = trustedBuiltin && !background || !!await grants?.allows(target,capability,interactive && !background,signal);
    return ok && !signal.aborted && await options.current();
  };
  async function catalog(connection: Connection, abort: AbortSignal) {
    const response = await fetcher(endpoint(connection.serverUrl,'/api/ai/catalog'), {redirect:'error',credentials:'omit',signal:abort,
      headers:{Authorization:`Bearer ${connection.accessToken}`}});
    if (!response.ok) forbidden();
    const payload = await response.json() as {errCode:number;data:{credentials:Array<{id:string; name:string; models:string[]; modelDetails:unknown;
      providerType:string;platform:string;defaultModelId?:string;proxyPath:string;credentialToken:string;expiresAt:string}>}};
    if (payload.errCode!==0 || !Array.isArray(payload.data?.credentials)) forbidden();
    return payload.data.credentials;
  }
  async function route(req: IncomingMessage, res: ServerResponse) {
    if (req.headers.host!==address || req.headers.origin || req.headers.cookie || !req.url?.startsWith('/') || req.url.includes('\\')) return forbidden();
    const url = new URL(req.url,origin);
    if (url.origin!==origin || url.hash || url.pathname+url.search!==req.url) return forbidden();
    const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1] ?? req.headers['x-api-key'];
    const path=url.pathname;
    const json=(data:unknown)=>{res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify({errCode:0,errMessage:'',data}));};
    const closed = new AbortController();
    res.on('close',()=>closed.abort());
    const requestSignal = () => AbortSignal.any([signal,closed.signal,requests.signal]);
    let response: Response;
    const fileRoot=`/api/projects/${encodeURIComponent(target.id)}/configurations/files`;
    const writeFile = req.method==='POST' && path===fileRoot;
    const readFile = req.method==='GET' && path.startsWith(fileRoot+'/') && /^[a-z0-9_-]+$/i.test(path.slice(fileRoot.length+1));
    if (token===projectKey && project && (readFile || writeFile)) {
      const keys = ['entryId','target',...(writeFile ? ['fileName','mimeType','key','field'] : [])];
      if (!target.id || [...url.searchParams.keys()].some(key=>!keys.includes(key) || url.searchParams.getAll(key).length!==1)) return forbidden();
      const body=writeFile ? new Uint8Array(await readBody(req)) : undefined;
      if (!await allowed('account',false) || token!==projectKey || !project) return forbidden();
      response=await fetcher(endpoint(project.serverUrl,path+url.search),{method:req.method,body,redirect:'error',credentials:'omit',signal:requestSignal(),
        headers:{Authorization:`Bearer ${project.accessToken}`,'Content-Type':req.headers['content-type']??'application/octet-stream'}});
    } else if (token===projectKey && project && req.method==='GET') {
      const root=`/api/projects/${encodeURIComponent(target.id)}`;
      if ((path!=='/api/auth/me' && path!==root) || url.search || !await allowed('account',false) || token!==projectKey || !project) return forbidden();
      response=await fetcher(endpoint(project.serverUrl,path),{redirect:'error',credentials:'omit',signal:requestSignal(),headers:{Authorization:`Bearer ${project.accessToken}`}});
      if (!response.ok) return forbidden();
      const {data} = await response.json() as {data: {profile: {userId:string;displayName:string;email:string|null};access: {effectiveRole:string}}};
      if (path===root) return json({access:{effectiveRole:data.access.effectiveRole}});
      const {userId,email,displayName}=data.profile;
      return json({profile:{userId,email,displayName}});
    } else if (token===aiKey && ai && req.method==='GET' && !url.search && ['/api/ai/catalog','/api/ai/usage'].includes(path)) {
      if (!await allowed('system') || token!==aiKey || !ai) return forbidden();
      if (path==='/api/ai/catalog') {
        const records = await catalog(ai,requestSignal());
        if (token!==aiKey) return forbidden();
        const credentials = records.map(({id,name,models,modelDetails,platform,providerType,defaultModelId,expiresAt})=>{
          const key = system.get(id)?.key ?? nonce();
          system.set(id,{key,id,models,providerType});
          return {id,name,models,modelDetails,platform,providerType,defaultModelId,expiresAt,proxyPath:'/system/v1',credentialToken:key};
        });
        return json({credentials,fetchedAt:new Date().toISOString(),warnings:[]});
      }
      response=await fetcher(endpoint(ai.serverUrl,path),{redirect:'error',credentials:'omit',signal:requestSignal(),headers:{Authorization:`Bearer ${ai.accessToken}`}});
    } else {
      if (req.method!=='POST'||url.search||!/^application\/json(?:;|$)/i.test(req.headers['content-type']??'')) return forbidden();
      const input=JSON.parse((await readBody(req)).toString()), model=input.model;
      if (typeof model!=='string' || !model) return forbidden();
      let targetUrl: URL, key: string, anthropic: boolean;
      const entry = Array.from(custom.values()).find(item=>item.key===token);
      if (entry) {
        const item=entry.model;
        anthropic=item.apiKind==='anthropic-messages';
        const suffix=anthropic ? '/messages' : item.apiKind==='openai-completions' ? '/chat/completions' : '/responses';
        if (model!==item.model || path!==customRoute(item)+suffix || !await allowed('custom') || custom.get(item.id)!==entry) return forbidden();
        targetUrl=endpoint(anthropic ? item.baseUrl.replace(/\/v1\/?$/,'') : item.baseUrl, (anthropic?'/v1':'')+suffix);
        key=item.apiKey;
      } else {
        const record=Array.from(system.values()).find(item=>item.key===token);
        if (!record || !ai || !record.models.includes(model) || !await allowed('system') || system.get(record.id)!==record) return forbidden();
        anthropic=record.providerType==='anthropic';
        const suffix=anthropic?'/messages':'/responses';
        if (path!==`/system/v1${suffix}`) return forbidden();
        const connection=ai;
        const live=(await catalog(connection,requestSignal())).find(item=>item.id===record.id && item.providerType===record.providerType && item.models.includes(model));
        if (!live || connection!==ai || !/^\/api\/[a-z0-9/-]+\/v1$/.test(live.proxyPath)) return forbidden();
        targetUrl=endpoint(connection.serverUrl,live.proxyPath+suffix);
        key=live.credentialToken;
      }
      const headers:Record<string,string>={'Content-Type':'application/json'};
      if (anthropic) { headers['x-api-key']=key; headers['anthropic-version']='2023-06-01'; }
      else headers.Authorization=`Bearer ${key}`;
      response=await fetcher(targetUrl,{method:'POST',body:JSON.stringify(input),headers,redirect:'error',credentials:'omit',signal:requestSignal()});
    }
    if (!response.ok) {await response.body?.cancel();res.writeHead(response.status);res.end();return;}
    res.writeHead(response.status,{'content-type':response.headers.get('content-type')??'application/json','cache-control':'no-store'});
    if (response.body) await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream),res);
    else res.end();
  }
  const server=createServer({requestTimeout:30_000},(req,res)=>{
    void route(req,res).catch(()=>{ if (res.headersSent) res.destroy(); else {res.writeHead(403);res.end();} });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const socket=server.address();
  if (!socket || typeof socket==='string') throw new Error('Unavailable loopback');
  const address=`127.0.0.1:${socket.port}`, origin=`http://${address}`;
  const dispose=()=>{ unwatch?.();server.close();server.closeAllConnections();requests.abort();custom.clear();system.clear(); };
  if (signal.aborted) {dispose();signal.throwIfAborted();}
  signal.addEventListener('abort',dispose,{once:true});
  const same=(a?:Connection,b?:Connection)=>a?.accessToken===b?.accessToken && a?.serverUrl===b?.serverUrl;
  return {
    close:()=>lifetime.abort(), allowed,
    auth(next?:Connection,nextAi?:Connection): [Connection|undefined,Connection|undefined] {
      if (!same(project,next)) {project=next;projectKey=nonce();invalidate();}
      if (!same(ai,nextAi)) {ai=nextAi;aiKey=nonce();system.clear();invalidate();}
      return [project && {serverUrl:origin,accessToken:projectKey},ai && {serverUrl:origin,accessToken:aiKey}];
    },
    settings(settings:StudioUserSettings): StudioUserSettings {
      const retained=new Set<string>();
      const models=settings.agent.models?.map(model=>{
        if (model.source==='system') return model;
        retained.add(model.id);
        let entry=custom.get(model.id);
        if (!entry || JSON.stringify(entry.model)!==JSON.stringify(model)) {
          entry={model,key:nonce()}; custom.set(model.id,entry);
        }
        return {...model,apiKey:entry.key,baseUrl:origin+customRoute(model)};
      });
      for (const id of custom.keys()) if (!retained.has(id)) custom.delete(id);
      return {agent:{...settings.agent,models}};
    },
  };
}
