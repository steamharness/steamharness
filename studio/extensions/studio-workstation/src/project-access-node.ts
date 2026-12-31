import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Capability, GrantDecision, GrantTarget, ProjectGrants } from './project-grants';
import { t } from './localization';
import { persistentRejection } from '../../../../shared/project-configuration/model-attributes';
import type { Connection } from './workflow-auth-client';
import type { StudioUserSettings } from './user-settings';
import type { ConfiguredAgentModel } from './user-model-types';

const nonce = () => randomBytes(32).toString('hex');
const forbidden = () => { throw new Error('Access denied'); };
const systemRoutes = new Map([
  ['/system/v1/responses', 'openai-responses'], ['/system/v1/chat/completions', 'openai-completion'], ['/system/v1/messages', 'anthropic'],
]);
const geminiProtocol = 'google-generative-ai';
const geminiSystemPath = /^\/system\/v1beta\/models\/([A-Za-z0-9][A-Za-z0-9._-]{0,149}):streamGenerateContent$/u;
const systemProtocols = new Set([...systemRoutes.values(), geminiProtocol]);
function allowedProtocols(record: { providerType: string; protocols?: string[] }) {
  return (Array.isArray(record.protocols) ? record.protocols : [record.providerType]).filter(p => systemProtocols.has(p));
}
class ModelServiceError extends Error {
  constructor(readonly status: number, readonly retryAfter?: string | null) {
    super(t('SteamHarness Server request failed ({0}).', status));
  }
}

function retryAfterHeader(value?: string | null): string | undefined {
  if (!value) return;
  if (/^\d{1,10}$/.test(value)) return value;
  const date = Date.parse(value);
  if (Number.isFinite(date) && new Date(date).toUTCString() === value) return value;
}

// Bound both time and bytes, including chunked responses. Never return a
// provider body, arbitrary headers, or provider-controlled text to a project.
async function readModelError(response: Response, signal: AbortSignal): Promise<Record<string, unknown> | undefined> {
  if (!response.body) return;
  if (!/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
    await response.body.cancel().catch(() => {});
    return;
  }
  try {
    const body = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream,
      {signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)])});
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of body) {
      if ((size += chunk.length) > 8_192) return;
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString());
    const error = data?.error ?? (data?.errCode === response.status ? data.data : undefined) ?? data;
    if (error && typeof error === 'object' && !Array.isArray(error)) return error;
  } catch { /* Unknown or incomplete errors retain their existing status handling. */ }
}

function modelQuotaError(error: Record<string, unknown> | undefined): {message: string; reason?: string} | undefined {
  if (!error) return;
  const codes = [error.code, error.type, error.reason].filter((value): value is string => typeof value === 'string')
    .map(value => value.toUpperCase());
  // Some gateways only include the window in a structured reason inside the
  // message. Never treat free-form text alone as proof of exhausted quota.
  if (codes.includes('USAGE_LIMIT_EXCEEDED') && typeof error.message === 'string') {
    const reason = /\breason="((?:DAILY|WEEKLY|MONTHLY)_LIMIT_EXCEEDED)"/.exec(error.message)?.[1];
    if (reason) codes.push(reason);
  }
  if (codes.includes('DAILY_LIMIT_EXCEEDED')) return {reason:'DAILY_LIMIT_EXCEEDED', message:t('Daily model quota exhausted. Try again after it resets.')};
  if (codes.includes('WEEKLY_LIMIT_EXCEEDED')) return {reason:'WEEKLY_LIMIT_EXCEEDED', message:t('Weekly model quota exhausted. Try again after it resets.')};
  if (codes.includes('MONTHLY_LIMIT_EXCEEDED')) return {reason:'MONTHLY_LIMIT_EXCEEDED', message:t('Monthly model quota exhausted. Try again after it resets.')};
  if (codes.some(code => ['USAGE_LIMIT_EXCEEDED', 'INSUFFICIENT_QUOTA', 'BILLING_HARD_LIMIT_REACHED'].includes(code))) {
    return {message:t('Model quota exhausted. Check your plan or balance.')};
  }
}

class ProjectPermissionError extends Error {
  constructor(readonly decision: Exclude<GrantDecision,'allowed'> | 'storage', readonly capability: Capability) {
    const label = {account:t('Project account'),system:t('System AI'),custom:t('Custom models'),background:t('Background model use')}[capability];
    super(decision === 'cancelled' ? capability === 'system' ? t('Authorization cancelled: System AI.') : t('Authorization cancelled: {0}.', label)
      : decision === 'denied' ? t('Project access denied: {0}.', label)
      : decision === 'storage' ? t('Cannot access project permissions. Check the Studio data folder and try again.')
      : t('Project access was denied.'));
  }
}
const endpoint = (base: string, route: string) => {
  const origin = new URL(base);
  const url = new URL(base.replace(/\/+$/, '') + route);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash || url.origin !== origin.origin) forbidden();
  return url;
};

export { permissionTarget } from './project-grant-identity-node';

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
  onRotation?(capability: Capability | undefined, connections: [Connection | undefined, Connection | undefined]): void;
  fetcher?: typeof fetch;
}

interface ServerModelGrant {
  id: string;
  name: string;
  models: string[];
  modelDetails: unknown;
  providerType: string;
  protocols?: string[];
  platform: string;
  defaultModelId?: string;
  proxyPath: string;
  credentialToken: string;
  expiresAt: string;
  revalidateOnUse?: boolean;
}

function reusableCatalog(records: ServerModelGrant[]) {
  return records.length > 0 && records.every(r => r.revalidateOnUse === true && Date.parse(r.expiresAt) > Date.now());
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
  const system = new Map<string,{key:string;id:string;models:string[];protocols:string[];grant?:ServerModelGrant}>();
  // The relay outlives individual CLI workers. Keep only grants whose login
  // and billing permissions the server checks again on every dispatch.
  let snapshot: { records: ServerModelGrant[]; refreshAt: number } | undefined;
  let currentRefresh: { promise: Promise<ServerModelGrant[]>; supersededBy?: Promise<ServerModelGrant[]> } | undefined;
  let catalogStale = false;
  const forgetCatalog = () => { snapshot = undefined; currentRefresh = undefined; catalogStale = false; };
  let project: Connection | undefined, ai: Connection | undefined;
  let projectKey=nonce(), aiKey=nonce(), requests = new AbortController();
  const invalidate = () => { forgetCatalog(); requests.abort(); requests = new AbortController(); };
  let retired = false;
  const scopedAuth = (): [Connection | undefined, Connection | undefined] => [
    project && { serverUrl: origin, accessToken: projectKey }, ai && { serverUrl: origin, accessToken: aiKey },
  ];
  const rotate = (capability?: Capability) => {
    if (capability === 'background' && !background) return;
    const all = !capability || capability === 'background';
    if (all || capability === 'account') { projectKey = nonce(); project = undefined; }
    if (all || capability === 'system') { aiKey = nonce(); system.clear(); }
    if (all || capability === 'custom') custom.clear();
    if (!capability) ai = undefined;
    invalidate();
    if (!retired && !signal.aborted) options.onRotation?.(capability,scopedAuth());
  };
  const current = async () => {
    if (retired || signal.aborted) return false;
    if (await options.current().catch(() => false)) return !retired && !signal.aborted;
    // Do not revive an old bearer when an identity is changed back later.
    retired = true; rotate(); return false;
  };
  const allowed = async (capability: Capability, interactive = !background, report = false) => {
    const generation = requests;
    if (!await current()) return false;
    if (background && !await grants?.allows(target,'background',false,signal,true)) return false;
    if (trustedBuiltin && !background) return generation === requests;
    if (!grants) return false;
    const decision = await grants.decide(target,capability,interactive && !background,signal,background).catch(() => {
      throw new ProjectPermissionError('storage', capability);
    });
    if (generation !== requests || !await current() || generation !== requests) return false;
    if (report && decision !== 'allowed') throw new ProjectPermissionError(decision, capability);
    return decision === 'allowed';
  };
  // Core owns retry budgets. Only classify upstream failures here, never replay
  // a model POST or turn a revoked capability into a transient network error.
  async function modelFetch(url: URL, init: RequestInit & {signal: AbortSignal}) {
    try { return await fetcher(url, init); }
    catch (error) {
      if (init.signal.aborted) return forbidden();
      throw new ModelServiceError(error instanceof Error && error.name === 'TimeoutError' ? 504 : 502);
    }
  }
  function refreshCatalog(connection: Connection, fresh = false) {
    if (currentRefresh && !fresh && !catalogStale) return currentRefresh.promise;
    const previous = currentRefresh;
    catalogStale = false;
    // A worker may abandon its 15 s attempt. Keep a slow upstream read alive
    // across attempts, with room for another read in Core's two-minute budget.
    const deadline = AbortSignal.timeout(55_000);
    const abort = AbortSignal.any([requests.signal, signal, deadline]);
    const entry: { promise: Promise<ServerModelGrant[]>; supersededBy?: Promise<ServerModelGrant[]> } = {
      promise: undefined as unknown as Promise<ServerModelGrant[]>,
    };
    const pending = fetchCatalog(connection, abort).then(records => {
      if (abort.aborted) return forbidden();
      if (entry.supersededBy) return entry.supersededBy;
      if (currentRefresh !== entry) return forbidden();
      snapshot = reusableCatalog(records) ? {records,refreshAt:Date.now()+30_000} : undefined;
      // A refresh can finish after a worker has already received a catalog.
      // Narrow its existing scopes immediately. Only a new GET can expand them.
      const available = new Map(records.map(r => [r.id,r]));
      for (const [id, scoped] of system) {
        const next = available.get(id);
        if (!next) { system.delete(id); continue; }
        scoped.models = scoped.models.filter(model => next.models.includes(model));
        scoped.protocols = scoped.protocols.filter(protocol => allowedProtocols(next).includes(protocol));
        scoped.grant = next.revalidateOnUse === true ? next : undefined;
      }
      return records;
    }).catch(error => {
      if (currentRefresh === entry && error instanceof ModelServiceError && [401,403,404].includes(error.status)) {
        snapshot = undefined;
        system.clear();
      }
      if (!abort.aborted && entry.supersededBy) return entry.supersededBy;
      if (deadline.aborted) throw new ModelServiceError(504);
      throw error;
    }).finally(() => { if (currentRefresh === entry) currentRefresh = undefined; });
    entry.promise = pending;
    if (previous) previous.supersededBy = pending;
    currentRefresh = entry;
    return pending;
  }
  async function catalog(connection: Connection, caller: AbortSignal, fresh = false) {
    if (caller.aborted || connection !== ai) return forbidden();
    const cached = snapshot;
    if (!fresh && !catalogStale && cached && reusableCatalog(cached.records)) {
      if (Date.now() >= cached.refreshAt) {
        cached.refreshAt = Date.now()+30_000;
        void refreshCatalog(connection).catch(() => {});
      }
      return cached.records;
    }
    return refreshCatalog(connection, fresh);
  }
  async function fetchCatalog(connection: Connection, abort: AbortSignal) {
    const response = await modelFetch(endpoint(connection.serverUrl,'/api/ai/catalog'), {redirect:'error',credentials:'omit',signal:abort,
      headers:{Authorization:`Bearer ${connection.accessToken}`,'X-SteamHarness-AI-Protocol':geminiProtocol}});
    if (!response.ok) {
      await response.body?.cancel().catch(()=>{});
      if (abort.aborted) return forbidden();
      throw new ModelServiceError(response.status, response.headers.get('retry-after'));
    }
    const payload = await response.json().catch(() => {
      if (abort.aborted) return forbidden();
      throw new ModelServiceError(502);
    }) as {errCode:number;data:{credentials:ServerModelGrant[]}};
    if (payload?.errCode!==0) throw new ModelServiceError(403);
    if (!Array.isArray(payload.data?.credentials)) throw new ModelServiceError(502);
    return payload.data.credentials;
  }
  async function route(req: IncomingMessage, res: ServerResponse) {
    if (retired || req.headers.host!==address || req.headers.origin !== undefined || req.headers.cookie !== undefined || !req.url?.startsWith('/') || req.url.includes('\\')) return forbidden();
    const url = new URL(req.url,origin);
    if (url.origin!==origin || url.hash || url.pathname+url.search!==req.url) return forbidden();
    const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1] ?? req.headers['x-api-key'] ?? req.headers['x-goog-api-key'];
    const path=url.pathname;
    const json=(data:unknown)=>{res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify({errCode:0,errMessage:'',data}));};
    const closed = new AbortController();
    res.on('close',()=>closed.abort());
    // Capture the generation before awaiting consent or I/O. A cancelled
    // request must never continue with the next account's signal.
    const requestSignal = AbortSignal.any([signal,closed.signal,requests.signal]);
    let response: Response;
    const fileRoot=`/api/projects/${encodeURIComponent(target.id)}/configurations/files`;
    const writeFile = req.method==='POST' && path===fileRoot;
    const readFile = req.method==='GET' && path.startsWith(fileRoot+'/') && /^[a-z0-9_-]+$/i.test(path.slice(fileRoot.length+1));
    if (token===projectKey && project && (readFile || writeFile)) {
      const keys = ['entryId','target',...(writeFile ? ['fileName','mimeType','key','field'] : [])];
      if (!target.id || [...url.searchParams.keys()].some(key=>!keys.includes(key) || url.searchParams.getAll(key).length!==1)) return forbidden();
      const body=writeFile ? new Uint8Array(await readBody(req)) : undefined;
      if (!await allowed('account',false) || token!==projectKey || !project) return forbidden();
      response=await fetcher(endpoint(project.serverUrl,path+url.search),{method:req.method,body,redirect:'error',credentials:'omit',signal:requestSignal,
        headers:{Authorization:`Bearer ${project.accessToken}`,'Content-Type':req.headers['content-type']??'application/octet-stream'}});
    } else if (token===projectKey && project && req.method==='GET') {
      const root=`/api/projects/${encodeURIComponent(target.id)}`;
      if ((path!=='/api/auth/me' && path!==root) || url.search || !await allowed('account',false) || token!==projectKey || !project) return forbidden();
      response=await fetcher(endpoint(project.serverUrl,path),{redirect:'error',credentials:'omit',signal:requestSignal,headers:{Authorization:`Bearer ${project.accessToken}`}});
      if (!response.ok) return forbidden();
      const {data} = await response.json() as {data: {profile: {userId:string;displayName:string;email:string|null};access: {effectiveRole:string}}};
      if (!await current() || requestSignal.aborted || token !== projectKey) return forbidden();
      if (path===root) return json({access:{effectiveRole:data.access.effectiveRole}});
      const {userId,email,displayName}=data.profile;
      return json({profile:{userId,email,displayName}});
    } else if (token===aiKey && ai && req.method==='GET' && !url.search && ['/api/ai/catalog','/api/ai/usage'].includes(path)) {
      if (!await allowed('system', !background, true) || token!==aiKey || !ai) return forbidden();
      if (path==='/api/ai/catalog') {
        const fresh = typeof req.headers['cache-control'] === 'string' &&
          /(?:^|,)\s*no-cache(?:\s*=|\s*,|\s*$)/i.test(req.headers['cache-control']);
        let records = await catalog(ai,requestSignal,fresh);
        const reusable = reusableCatalog(records);
        if (!await current() || requestSignal.aborted || token!==aiKey) return forbidden();
        // A background refresh or denial may have superseded the cached read
        // while checking the project. Never restore a withdrawn grant.
        if (reusable) {
          if (!snapshot) return forbidden();
          records = snapshot.records;
        }
        const available = new Set(records.map(record => record.id));
        for (const id of system.keys()) if (!available.has(id)) system.delete(id);
        const nativeGemini = req.headers['x-steamharness-ai-protocol'] === geminiProtocol;
        const credentials = records.filter(item => nativeGemini || item.providerType !== geminiProtocol).map(item=>{
          const {id,name,models,modelDetails,platform,providerType,defaultModelId,expiresAt}=item;
          const protocols=allowedProtocols(item);
          const key = system.get(id)?.key ?? nonce();
          // Only the host retains the server credential. Reuse is opt-in:
          // the server must check the originating login on every model POST.
          system.set(id,{key,id,models,protocols,grant:item.revalidateOnUse === true ? item : undefined});
          return {id,name,models,modelDetails,platform,providerType,protocols,defaultModelId,expiresAt,
            proxyPath:providerType===geminiProtocol ? '/system/v1beta' : '/system/v1',credentialToken:key};
        });
        return json({credentials,fetchedAt:new Date().toISOString(),warnings:[]});
      }
      response=await fetcher(endpoint(ai.serverUrl,path),{redirect:'error',credentials:'omit',signal:requestSignal,headers:{Authorization:`Bearer ${ai.accessToken}`}});
    } else {
      const geminiModel = geminiSystemPath.exec(path)?.[1];
      if (req.method!=='POST'||(geminiModel ? url.search!=='?alt=sse' : url.search)||!/^application\/json(?:;|$)/i.test(req.headers['content-type']??'')) return forbidden();
      const input = JSON.parse((await readBody(req)).toString());
      if (!input || typeof input !== 'object' || Array.isArray(input) || geminiModel && Object.hasOwn(input, 'model')) return forbidden();
      const model = geminiModel ?? input.model;
      if (typeof model!=='string' || !model) return forbidden();
      let targetUrl: URL, key: string, anthropic: boolean, systemId: string | undefined;
      const entry = Array.from(custom.values()).find(item=>item.key===token);
      if (entry) {
        const item=entry.model;
        anthropic=item.apiKind==='anthropic-messages';
        const suffix=anthropic ? '/messages' : item.apiKind==='openai-completions' ? '/chat/completions' : '/responses';
        if (model!==item.model || path!==customRoute(item)+suffix || !await allowed('custom', !background, true) || custom.get(item.id)!==entry) return forbidden();
        targetUrl=endpoint(anthropic ? item.baseUrl.replace(/\/v1\/?$/,'') : item.baseUrl, (anthropic?'/v1':'')+suffix);
        key=item.apiKey;
      } else {
        const record=Array.from(system.values()).find(item=>item.key===token);
        const protocol = geminiModel ? geminiProtocol : systemRoutes.get(path);
        if (!record || !ai || !record.models.includes(model) || !protocol || !record.protocols.includes(protocol)) return forbidden();
        // Concurrent catalog reads replace the record object while retaining
        // its scoped key. Recheck the grant itself after each asynchronous step.
        const stillGranted = () => {
          const latest = system.get(record.id);
          return latest?.key===record.key && latest.protocols.includes(protocol) && latest.models.includes(model);
        };
        if (!await allowed('system', !background, true) || requestSignal.aborted || !stillGranted()) return forbidden();
        anthropic=protocol==='anthropic';
        const suffix = geminiModel ? path.slice('/system/v1beta'.length) + '?alt=sse' : path.slice('/system/v1'.length);
        const proxyPath = geminiModel ? /^\/api\/[a-z0-9/-]+\/v1beta$/ : /^\/api\/[a-z0-9/-]+\/v1$/;
        const connection=ai;
        systemId = record.id;
        const cached = system.get(record.id)?.grant;
        const live = cached && Date.parse(cached.expiresAt) - Date.now() > 60_000 ? cached
          : (await catalog(connection,requestSignal)).find(item=>item.id===record.id);
        if (!live || !allowedProtocols(live).includes(protocol) || !live.models.includes(model) ||
          !await current() || requestSignal.aborted || connection!==ai || !stillGranted() ||
          (live.revalidateOnUse === true && !(Date.parse(live.expiresAt) > Date.now())) ||
          !proxyPath.test(live.proxyPath)) return forbidden();
        targetUrl=endpoint(connection.serverUrl,live.proxyPath+suffix);
        key=live.credentialToken;
      }
      const headers:Record<string,string>={'Content-Type':'application/json'};
      if (anthropic) { headers['x-api-key']=key; headers['anthropic-version']='2023-06-01'; }
      else if (geminiModel) headers['x-goog-api-key']=key;
      else headers.Authorization=`Bearer ${key}`;
      if (requestSignal.aborted) return forbidden();
      response=await modelFetch(targetUrl,{method:'POST',body:JSON.stringify(input),headers,redirect:'error',credentials:'omit',signal:requestSignal});
      if (systemId && (response.status === 401 || response.status === 403)) {
        const scoped = system.get(systemId);
        if (scoped?.grant?.credentialToken === key) {
          forgetCatalog();
          for (const item of system.values()) item.grant = undefined;
        }
      }
      if (systemId && response.status === 502) {
        const detail = await readModelError(response, requestSignal);
        if (requestSignal.aborted) return forbidden();
        if (detail?.code === 'AI_GATEWAY_AUTH_REJECTED') {
          res.writeHead(502,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
          res.end(JSON.stringify({error:{code:detail.code,message:t('The model reply was interrupted.')}}));
        } else {
          res.writeHead(502); res.end();
        }
        return;
      }
      const persistent = input.reasoning?.experimental?.persistent || input.reasoning?.effort === 'disabled';
      if ((systemId && response.status===400) || (persistent && [400,403,422].includes(response.status))) {
        const detail = await readModelError(response, requestSignal);
        if (requestSignal.aborted) return forbidden();
        if (systemId && response.status===400 && (detail?.code === 'AI_MODEL_HISTORY_REJECTED' ||
          (typeof detail?.message === 'string' && /^The `reasoning_text` in the thinking mode must be passed back to the API\./.test(detail.message)))) {
          res.writeHead(400,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
          res.end(JSON.stringify({error:{code:'AI_MODEL_HISTORY_REJECTED',message:t('The model reply was interrupted.')}}));
          return;
        }
        const code = persistent && persistentRejection(response.status, detail);
        if (code) {
          const message = code === 'PERSISTENT_CLOCK_UNSUPPORTED'
            ? t('This endpoint does not support the hosted clock required by Persistent.')
            : t('This endpoint does not support Persistent reasoning.');
          res.writeHead(response.status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
          res.end(JSON.stringify({error:{code,message}}));
        } else {
          res.writeHead(response.status);
          res.end();
        }
        return;
      }
      if (response.status === 429) {
        const detail = await readModelError(response, requestSignal);
        const quota = modelQuotaError(detail);
        if (requestSignal.aborted) return forbidden();
        const delay = retryAfterHeader(response.headers.get('retry-after'));
        const error = systemId && detail?.code === 'AI_ADMISSION_BUSY'
          ? {code:'AI_ADMISSION_BUSY',message:t('Model capacity is still busy.')}
          : quota ? {code:'insufficient_quota', ...quota}
          : {code:'rate_limit_exceeded', message:t('Too many model requests. Try again later.')};
        res.writeHead(429, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...(delay && {'Retry-After':delay})});
        res.end(JSON.stringify({error}));
        return;
      }
    }
    if (requestSignal.aborted) {await response.body?.cancel();return forbidden();}
    if (!response.ok) {await response.body?.cancel();res.writeHead(response.status);res.end();return;}
    res.writeHead(response.status,{'content-type':response.headers.get('content-type')??'application/json','cache-control':'no-store'});
    if (response.body) await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream),res,{signal:requestSignal});
    else res.end();
  }
  const server=createServer({requestTimeout:30_000},(req,res)=>{
    void route(req,res).catch(error=>{
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      if (error instanceof ModelServiceError || (req.method==='GET' && req.url==='/api/ai/catalog' && !(error instanceof ProjectPermissionError))) {
        // Never forward the upstream body, exception text, credentials or arbitrary headers.
        const status = error instanceof ModelServiceError ? error.status : 403;
        const message = error instanceof ModelServiceError ? error.message : t('Project access was denied.');
        const delay = error instanceof ModelServiceError && retryAfterHeader(error.retryAfter);
        res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...(delay && {'Retry-After':delay})});
        res.end(JSON.stringify({errCode:status,errMessage:message,error:{message}}));
        return;
      }
      if (!(error instanceof ProjectPermissionError)) { res.writeHead(403); res.end(); return; }
      const code = `studio_project_access_${error.decision}`;
      // Core reads the Server envelope; custom providers read error.message.
      // Never include raw upstream or filesystem errors in either representation.
      res.writeHead(403,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
      const errCode = error.decision === 'cancelled' ? 40301 : error.decision === 'denied' ? 40302 : 403;
      res.end(JSON.stringify({errCode,errMessage:error.message,data:{code,capability:error.capability},
        error:{type:'permission_error',code,message:error.message}}));
    });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const socket=server.address();
  if (!socket || typeof socket==='string') throw new Error('Unavailable loopback');
  const address=`127.0.0.1:${socket.port}`, origin=`http://${address}`;
  const unwatch = grants?.watch(rotate,target,background ? 'background' : signal);
  const dispose=()=>{ unwatch?.();server.close();server.closeAllConnections();forgetCatalog();requests.abort();custom.clear();system.clear(); };
  if (signal.aborted) {dispose();signal.throwIfAborted();}
  signal.addEventListener('abort',dispose,{once:true});
  const same=(a?:Connection,b?:Connection)=>a?.accessToken===b?.accessToken && a?.serverUrl===b?.serverUrl;
  return {
    close:()=>lifetime.abort(), allowed,
    auth(next?:Connection,nextAi?:Connection): [Connection|undefined,Connection|undefined] {
      if (!same(project,next)) {project=next;projectKey=nonce();invalidate();}
      if (!same(ai,nextAi)) {ai=nextAi;aiKey=nonce();system.clear();invalidate();}
      return retired || signal.aborted ? [undefined,undefined] : scopedAuth();
    },
    settings(settings:StudioUserSettings): StudioUserSettings {
      const retained=new Set<string>();
      if (snapshot && settings.agent.models?.some(model =>
        model.source === 'system' &&
        !snapshot!.records.some(record => record.id === model.credentialId && record.models.includes(model.model)))) {
        catalogStale = true;
      }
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
