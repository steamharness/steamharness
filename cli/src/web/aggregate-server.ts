import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { authorizeProjectOperation, projectError, PROJECT_UUID_PATTERN, selectProjectEntry, type ProjectDispatch, type ProjectOperation } from '@steamharness/project-manifest';
import { nativeBotId, readProjectManifestFromDirectory } from '@steamharness/project-manifest/node';
import { startEntryWebServer, type WebOptions } from './server';
import type { Project } from './workflow-types';
import { t } from './localization';
import { sharedWebLogin } from './account-auth';
import type { AggregateEntryCall } from './entry-conversations';
import { studioPreviewMount } from './studio-preview-mount';
import { BoardViews } from './board-views';
import { validateBoardOperation, validateBotOperation, validateRunOperation } from '@steamharness/kanban-project';

function validateOperation({kind, entryId, input}: ProjectOperation) {
  if ((kind === 'bot' ? input.type : input.action) === 'mount') return;
  if (kind === 'bot') validateBotOperation(input);
  else if (kind === 'workflow') validateRunOperation(entryId,input);
  else validateBoardOperation(entryId,input);
}

type EntryHost = Awaited<ReturnType<typeof startEntryWebServer>>;
const escape = (value: string) => value.replace(/[&<>"']/g, value => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[value]!));

/** One public HTTP service; each registered entry owns its controllers and state. */
export async function startAggregateWebServer(options: WebOptions) {
  const directory = options.host?.assistantProjectDir ?? options.projectDir;
  const folderBot = options.host?.folderBot;
  const readManifest = async () => {
    if (folderBot && !await realpath(folderBot.directory).then(async resolved => resolved === folderBot.directory && (await stat(resolved)).isDirectory()).catch(() => false)) {
      throw new Error('The local Bot folder is unavailable or has changed.');
    }
    const declaration = await readProjectManifestFromDirectory(directory);
    if (!folderBot) return declaration;
    const entry = selectProjectEntry(declaration, options.entryId);
    if (entry.entryId !== declaration.defaultEntry || entry.type !== 'bot' || entry.folderContext !== true || declaration.projectId !== folderBot.projectId) {
      throw new Error('The local Bot entry or its folder support has changed.');
    }
    return { ...declaration, entries: [entry] };
  };
  let manifest = await readManifest();
  const selectedId = selectProjectEntry(manifest, options.entryId).entryId;
  const credentials = { capability: randomBytes(32).toString('hex'), cookie: `project_web_${randomBytes(8).toString('hex')}` };
  const entries = new Map<string, EntryHost>(), failures = new Map<string, string>();
  const boards = new BoardViews(id => closing || replacing ? undefined : entries.get(id)?.kanbanController);
  const entryObservers = new Set<(entryId:string) => void>();
  const starting = new Map<string, Promise<void>>();
  let activeCalls = 0;
  const trackCall = async (call: () => Promise<unknown>) => {
    activeCalls++;
    try { return await call(); } finally { activeCalls--; }
  };
  const invokeEntry = async (call: AggregateEntryCall): Promise<unknown> => {
    if (closing || replacing) throw new Error('The aggregate execution host changed.');
    call.abortSignal?.throwIfAborted();
    if (call.projectId !== manifest.projectId) throw new Error("The aggregate project identity changed.");
    if (call.dependency && call.viaBoard && call.action === 'workflow-control') {
      const runtime = entries.get(call.entryId);
      if (!runtime || call.input.action !== 'call' || call.entryChain!.length >= 16) throw projectError('PROJECT_CAPABILITY_DENIED');
      return trackCall(()=>runtime.invokeEntry({...call,entryChain:[...call.entryChain!,call.viaBoard!]}));
    }
    const source = selectProjectEntry(manifest, call.sourceEntryId);
    if (call.action === 'project') {
      if (!options.projectRoute || options.remoteViewer || options.host?.assistant || folderBot || call.readOnly || source.webApp
        || (source.type !== 'kanban' && (!call.sourceRunId || !call.sourceConversationId))) throw projectError('PROJECT_DEPENDENCY_UNBOUND');
      const {alias,kind,entryId,bindingId} = call.input as unknown as ProjectOperation;
      const input = structuredClone(call.input.input) as Record<string,unknown>;
      const request = {alias,kind,entryId,input,bindingId};
      const required = typeof alias === 'string' && manifest.imports && Object.hasOwn(manifest.imports,alias) ? manifest.imports[alias] : undefined;
      authorizeProjectOperation(request,required,required);
      const boardRequestId = source.type === 'kanban' && kind === 'bot' && input.type === 'send' ? input.requestId : undefined;
      if (source.type === 'kanban' && kind === 'bot' && !['list','mount'].includes(String(input.type))) {
        const id = nativeBotId(input.sessionId as string,`${manifest.projectId}:${alias}:${entryId}`);
        input.sessionId = id;
        if (input.requestId !== undefined) input.requestId = nativeBotId(input.requestId as string,id);
      }
      validateOperation(request);
      return trackCall(async()=>{
        const result = await options.projectRoute!({...request,sourceEntryId:source.entryId,sourceRunId:call.sourceRunId,
          sourceConversationId:call.sourceConversationId,entryChain:call.entryChain ?? []},call.abortSignal ?? new AbortController().signal);
        if (boardRequestId === undefined || boardRequestId === input.requestId) return result;
        // The board correlates the ack with its submitted key and reconnects with the native UUID.
        const value = result.value as {replies:Record<string,unknown>[]};
        return {...result,value:{...value,replies:value.replies.map(reply=>reply.type==='sent' && reply.requestId===input.requestId
          ? {...reply,requestId:boardRequestId,nativeRequestId:input.requestId} : reply)}};
      });
    }
    const target = selectProjectEntry(manifest, call.entryId);
    const fromExecutor = source.type === 'bot' || source.type === 'workflow';
    if ((call.action === 'kanban' || call.action === 'runs' || call.action === 'bot') && (!fromExecutor || call.readOnly || options.remoteViewer || !call.sourceRunId || !call.sourceConversationId)) {
      throw Object.assign(new Error('A local Bot or Workflow execution is required.'),{code:'ENTRY_RUNTIME_UNAVAILABLE'});
    }
    if (call.action === 'kanban-bot-list' && source.type !== 'kanban') throw new Error('A Kanban source is required.');
    if (call.action === 'bot') validateBotOperation(call.input);
    if (call.action === 'runs') {
      validateRunOperation(call.entryId,call.input);
      call = {...call,action:call.input.action === 'describe' ? 'workflow-description' : 'workflow-control'};
    }
    const expected = call.action === 'kanban' ? 'kanban' : call.action.startsWith('workflow') ? 'workflow' : 'bot';
    if (target.type !== expected) throw new Error('The entry does not support this operation.');
    if (call.action === 'bot' || call.action === 'workflow-control' || call.action === 'kanban') {
      const chain = [...(call.entryChain ?? []),source.entryId];
      if (call.viaBoard) chain.push(call.viaBoard);
      if (chain.includes(target.entryId) || chain.length > 16) throw Object.assign(new Error('Circular entry call or maximum call depth exceeded.'),{code:'ENTRY_CALL_CYCLE'});
      // A board forwards with the original caller. Count both hops on the mapped execution only once.
      if (call.action !== 'kanban') call = {...call,entryChain:chain};
    }
    const runtime = entries.get(call.entryId);
    if (!runtime) throw new Error('The target entry is unavailable.');
    return trackCall(() => runtime.invokeEntry(call));
  };
  let origin = '', closing = false, replacing = false, resetting: Promise<void> | undefined;
  let host = options.host;
  const catalog = () => ({ projectId: manifest.projectId, name: manifest.name, defaultEntry: manifest.defaultEntry, entries: manifest.entries.map(entry => {
    const running = entries.get(entry.entryId);
    return { entryId: entry.entryId, name: entry.name, type: entry.type, projectCard: entry.projectCard, href: `/entries/${entry.entryId}/`, status: failures.has(entry.entryId) ? 'error' : running?.running ? 'running' : running ? 'idle' : 'starting' };
  }) });
  const matches = (value: string) => { const input = Buffer.from(value), expected = Buffer.from(credentials.capability); return input.length === expected.length && timingSafeEqual(input, expected); };
  const launch = (entryId: string): Promise<void> => {
    if (starting.has(entryId)) return starting.get(entryId)!;
    failures.delete(entryId);
    const pending = (async () => {
      try {
        const runtime = await startEntryWebServer({ ...options, runtimePersistence: options.runtimePersistenceForEntry?.(entryId) ?? options.runtimePersistence, host, projectDir: directory, entryId,
          mount: { boards, preview: async (target, input, actor) => {
            if (closing || replacing || options.remoteViewer || target.source !== 'local') throw projectError('PROJECT_CAPABILITY_DENIED');
            const entry = entries.get(target.entryId!);
            if (!entry || entry.project.id !== manifest.projectId || entry.project.projectType !== input.kind) throw projectError('PROJECT_HOST_UNAVAILABLE');
            return entry.invokeEntry({action:'preview',entryId:target.entryId!,input,sourceEntryId:entryId,projectId:manifest.projectId,actor});
          }, observeEntries: notify => { entryObservers.add(notify); return () => entryObservers.delete(notify); }, entryChanged: () => {
            if (closing || replacing) return;
            for (const notify of entryObservers) notify(entryId);
            if (entries.get(entryId)?.project.projectType === 'workflow') for (const entry of entries.values()) entry.kanbanController?.workflowChanged(entryId);
          }, openRunView: async (source, target) => {
            if (closing || replacing || source.projectId !== manifest.projectId || source.entryId !== entryId ||
              selectProjectEntry(manifest, entryId).type !== 'kanban' || selectProjectEntry(manifest, target.entryId).type !== 'workflow') {
              throw new Error('Invalid Workflow view target.');
            }
            const runtime = entries.get(target.entryId);
            if (!runtime) throw Object.assign(new Error('Workflow unavailable.'), { code: 'ENTRY_RUNTIME_UNAVAILABLE' });
            return runtime.openRunView(source, target);
          }, openConversationView: (source, target, emit) => {
            if (closing || replacing || source.projectId !== manifest.projectId || source.entryId !== entryId) throw new Error('The aggregate host changed.');
            if (selectProjectEntry(manifest, source.entryId).type !== 'kanban') throw new Error('The source is not a Kanban.');
            if (selectProjectEntry(manifest, target.entryId).type !== 'bot') throw new Error('The target is not a Bot.');
            const runtime = entries.get(target.entryId);
            if (!runtime) throw Object.assign(new Error('Conversation entry unavailable.'), { code: 'ENTRY_RUNTIME_UNAVAILABLE' });
            return runtime.openConversationView(source, target, emit);
          }, origin, basePath: `/entries/${entryId}`, catalog, identityChanged: reset, reloadProject: () => reload(entryId), invokeEntry,
          } }, credentials);
        if (closing) await runtime.close(); else entries.set(entryId, runtime);
      } catch (error) { failures.set(entryId, error instanceof Error ? error.message : String(error)); }
    })().finally(() => starting.delete(entryId));
    starting.set(entryId, pending); return pending;
  };
  const busyError = () => new Error(t('The project is busy or waiting for input. Try again when it is idle.'));
  const assertIdle = () => {
    if (activeCalls > 0 || [...entries.values()].some(entry => entry.reloadBusy)) throw busyError();
  };
  const reload = async (requestedEntry?: string) => {
    if (closing || resetting) throw new Error(t('The project is already reloading. Try again shortly.'));
    if (requestedEntry) assertIdle();
    else replacing = true;
    const operation = (async () => {
      // An invalid declaration must not take the current project offline.
      const next = await readManifest();
      await Promise.all([...starting.values()]);
      if (requestedEntry) {
        // Let ordinary requests (including draft writes) settle without cancelling any runs.
        const deadline = new AbortController();
        const timeout = delay(5_000, 'timeout', { signal: deadline.signal, ref: false }).catch(() => undefined);
        try {
          for (;;) {
            assertIdle();
            const requests = [...entries.values()].flatMap(entry => entry.pendingMessages);
            if (requests.length === 0) break;
            if (await Promise.race([Promise.allSettled(requests), timeout]) === 'timeout') throw busyError();
          }
        } finally { deadline.abort(); }
      }
      replacing = true;
      await Promise.all([...entries.values()].map(entry => entry.close()));
      entries.clear(); failures.clear();
      manifest = next;
      if (!closing) await Promise.all(manifest.entries.map(entry => launch(entry.entryId)));
      return requestedEntry && !next.entries.some(entry => entry.entryId === requestedEntry) ? next.defaultEntry : undefined;
    })().finally(() => { replacing = false; resetting = undefined; });
    // Host updates and shutdown wait for the attempt, not its browser-facing result.
    resetting = operation.then(() => undefined, () => undefined);
    return operation;
  };
  const reset = () => {
    if (closing || resetting) return;
    void reload().catch(error => process.stderr.write(`Aggregate project reload: ${String(error)}\n`));
  };
  const recovery = (entryId: string, mount: string, nonce: string) => {
    const entry = selectProjectEntry(manifest, entryId);
    const links = manifest.entries.map(item => `<option value="${escape(item.entryId)}"${item.entryId === entryId ? ' selected' : ''}>${escape(item.name)} · ${escape(item.type)}</option>`).join('');
    return `<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(manifest.name)} / ${escape(entry.name)}</title><body><main><h1>${escape(manifest.name)} / ${escape(entry.name)}</h1><label>${escape(t('Project window'))} <select>${links}</select></label><p role="alert">${escape(t('This entry could not start. Fix its declaration or dependencies, then try again.'))}</p><pre></pre><button>${escape(t('Check again'))}</button></main><script nonce="${nonce}">
const mount=${JSON.stringify(mount)}, prefix=mount+'/entries/${entryId}', projectId=${JSON.stringify(manifest.projectId)}, session=new URLSearchParams(location.hash.slice(1)).get('session');
if(session){history.replaceState(null,'',location.pathname);}
const auth=session?fetch(prefix+'/api/session',{method:'POST',headers:{Authorization:'Bearer '+session}}):Promise.resolve();
document.querySelector('select').onchange=event=>{const entryId=event.target.value;if(parent!==window)parent.postMessage({type:'workflow-open-entry',version:1,projectId,entryId},'*');else location.assign(mount+'/entries/'+entryId+'/');};
document.querySelector('button').onclick=async event=>{event.target.disabled=true;try{await auth;const response=await fetch(prefix+'/api/retry',{method:'POST',headers:session?{Authorization:'Bearer '+session}:{}});const result=await response.json();if(!response.ok)throw new Error(result.message);if(result.ready)location.reload();else document.querySelector('pre').textContent=result.message;}catch(error){document.querySelector('pre').textContent=String(error);}finally{event.target.disabled=false;}};
</script></body></html>`;
  };
  const server = createServer((request, response) => {
    void (async () => {
      if (folderBot?.background) { response.writeHead(404); response.end(); return; }
      const url = new URL(request.url ?? '/', origin);
      if (url.pathname === '/') { response.writeHead(302, { Location: `/entries/${manifest.entries.some(item => item.entryId === selectedId) ? selectedId : manifest.defaultEntry}/${url.search}` }); response.end(); return; }
      const match = /^\/entries\/([a-z][a-z0-9_-]{0,63})(\/.*)?$/.exec(url.pathname);
      if (!match || !manifest.entries.some(entry => entry.entryId === match[1])) { response.writeHead(404); response.end('Unknown project entry.'); return; }
      if (!match[2]) { response.writeHead(302, { Location: `${url.pathname}/${url.search}` }); response.end(); return; }
      const entryId = match[1]!, runtime = entries.get(entryId);
      if (runtime) { request.url = `${match[2]}${url.search}`; runtime.handle(request, response); return; }
      if (match[2] === '/api/host-workflow-schedule') { response.writeHead(404).end(); return; }
      response.setHeader('Content-Type','application/json; charset=utf-8'); response.setHeader('Cache-Control','no-store');
      response.setHeader('X-Content-Type-Options','nosniff'); response.setHeader('Referrer-Policy','no-referrer');
      const requestOrigin = `http://${request.headers.host}`;
      const forwarded = !!host && ['127.0.0.1','localhost','[::1]'].includes(new URL(requestOrigin).hostname);
      const embeddedRecovery = !!host && match[2] === '/' && request.method === 'GET' && request.headers['sec-fetch-dest'] === 'iframe' && !request.headers.origin;
      if (request.headers.host !== new URL(origin).host && !forwarded || request.headers.origin && request.headers.origin !== requestOrigin || request.headers['sec-fetch-site'] === 'cross-site' && !embeddedRecovery) { response.writeHead(403); response.end(JSON.stringify({message:'Invalid request origin.'})); return; }
      if (match[2] === '/api/session' || match[2] === '/api/retry') {
        const cookie = String(request.headers.cookie ?? '').split(';').map(value => value.trim()).find(value => value.startsWith(`${credentials.cookie}=`))?.slice(credentials.cookie.length + 1) ?? '';
        if (!matches(String(request.headers.authorization ?? '').replace(/^Bearer /,'')) && !matches(cookie)) { response.writeHead(401); response.end(JSON.stringify({message:'Invalid session.'})); return; }
        if (request.method !== 'POST') { response.writeHead(405); response.end('{}'); return; }
        if (match[2] === '/api/session') { response.setHeader('Set-Cookie',`${credentials.cookie}=${credentials.capability}; HttpOnly; SameSite=Strict; Path=/`); response.end('{"ok":true}'); return; }
        await resetting; await launch(entryId);
        response.end(JSON.stringify({ready:entries.has(entryId),message:failures.get(entryId)})); return;
      }
      const nonce = randomBytes(16).toString('base64url');
      response.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'`);
      response.setHeader('Content-Type','text/html; charset=utf-8'); response.end(recovery(entryId, host ? studioPreviewMount(request) : '', nonce));
    })().catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); });
  });
  server.on('upgrade', (request, socket, head) => {
    try {
      if (!host || folderBot?.background || !studioPreviewMount(request) || !request.url) { socket.destroy(); return; }
      const url = new URL(request.url, origin);
      const match = /^\/entries\/([a-z][a-z0-9_-]{0,63})\/studio-app(\/.*)$/.exec(url.pathname);
      const kanban = match && entries.get(match[1]!)?.kanbanController;
      const app = kanban && kanban.hostedPreview;
      if (!match || !app) { socket.destroy(); return; }
      request.url = match[2] + url.search;
      app.handleUpgrade(request, socket, head, origin);
    } catch { socket.destroy(); }
  });
  if (!options.cliBackground) {
    await new Promise<void>((resolve,reject) => { server.once('error',reject); server.listen(options.port ?? 0,'127.0.0.1',() => { server.off('error',reject); resolve(); }); });
    origin = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
  } else origin = 'http://127.0.0.1';
  await Promise.all(manifest.entries.map(entry => launch(entry.entryId)));
  if (folderBot && !entries.has(selectedId)) {
    await new Promise<void>(resolve => server.close(() => resolve()));
    throw new Error(failures.get(selectedId) ?? 'The local folder Bot could not start.');
  }
  const current = () => entries.get(selectedId) ?? entries.values().next().value;
  const project = (): Project => {
    const runtime = current(); if (runtime) return runtime.project;
    const entry = selectProjectEntry(manifest,manifest.entries.some(item => item.entryId === selectedId) ? selectedId : undefined);
    return {id:manifest.projectId,entryId:entry.entryId,name:entry.name,aggregateName:manifest.name,entries:manifest.entries,defaultEntry:manifest.defaultEntry,
      uri:directory,folderPath:directory,entryRoot:path.resolve(directory,entry.root),projectType:entry.type,fields:[],entrypoints:[]};
  };
  return {
    origin, url:`${origin}/entries/${selectedId}/#session=${credentials.capability}`,
    invokeEntry,
    get backgroundBusy() {
      return !!(activeCalls || starting.size || resetting || [...entries.values()].some(entry=>{
        const controller=entry.projectController;
        return (controller ? controller.occupiedIds.some(id=>controller.isExecuting(id)) : entry.running) || entry.pendingMessages.length;
      }));
    },
    // Only commands issued by the terminal itself may start the selected entry without a source entry.
    async terminalTask(kind:'workflow'|'bot',entryId:string,input:Record<string,unknown>,scope:string,signal:AbortSignal) {
      signal.throwIfAborted();
      const target=selectProjectEntry(manifest,entryId), runtime=entries.get(entryId);
      if (!options.cliBackground || closing || replacing || target.type!==kind || target.webApp) throw projectError('PROJECT_HOST_UNAVAILABLE');
      if (!runtime) throw new Error(failures.get(entryId) ?? 'The target entry is unavailable.');
      validateOperation({alias:'terminal',kind,entryId,input});
      return trackCall(()=>runtime.invokeEntry({entryId,projectId:manifest.projectId,action:kind==='bot'?'bot':'workflow-control',input,
        sourceEntryId:'terminal',sourceConversationId:scope,sourceRunId:String(input.requestId ?? input.runId ?? scope),
        entryChain:[`${scope}:terminal`],actor:{isSystemAdmin:false},abortSignal:signal}));
    },
    // Private host endpoint. No HTTP route accepts a grant or a source identity.
    async dispatchProject(request:ProjectDispatch,signal:AbortSignal) {
      signal.throwIfAborted();
      const {entryId,kind,input,sourceProjectId,bindingId,entryChain,sourceEntryId,sourceConversationId,sourceRunId} = request;
      if (closing || replacing || options.remoteViewer || options.host?.assistant || folderBot || manifest.projectId !== request.projectId
        || !PROJECT_UUID_PATTERN.test(bindingId) || !PROJECT_UUID_PATTERN.test(sourceProjectId) || !Array.isArray(entryChain)
        || !entryChain.length || entryChain.length > 16) throw projectError('PROJECT_CAPABILITY_DENIED');
      const access = authorizeProjectOperation(request,request.grant,manifest.exports);
      validateOperation(request);
      const target = selectProjectEntry(manifest,entryId), runtime = entries.get(entryId);
      if (!runtime || target.type !== kind || target.webApp || runtime.project.id !== request.projectId) throw projectError('PROJECT_HOST_UNAVAILABLE');
      return trackCall(()=>runtime.invokeEntry({projectId:manifest.projectId,sourceEntryId,sourceConversationId,sourceRunId,entryId,
        action:(kind==='bot' ? input.type : input.action)==='mount' ? 'preview' : kind === 'workflow' ? 'workflow-control' : kind, input,entryChain,
        dependency:{sourceProjectId,bindingId,targetCopy:request.targetCopy,allow:access.allow},
        actor:{isSystemAdmin:false},abortSignal:signal}));
    },
    gitCommand: async (entryId: string, input: import('./bot-git-types').GitCommand) => {
      const target = entries.get(entryId);
      if (closing || resetting || replacing || !target) throw new Error('Conversation entry unavailable.');
      return trackCall(() => target.gitCommand(input));
    },
    hostTurn: async (entryId: string, input: Record<string, unknown>) => {
      const target = entries.get(entryId);
      if (closing || replacing || !target || selectProjectEntry(manifest,entryId).type !== 'bot') throw new Error('Conversation entry unavailable.');
      return trackCall(() => target.hostTurn(input));
    },
    get manifest() { return manifest; }, get project() { return project(); },
    // Check and stop admitting new work in the same turn. Busy hosts will
    // receive another request once Studio has rechecked the replacement.
    beginRuntimeRefresh() {
      if (closing || resetting || replacing || starting.size || activeCalls ||
        [...entries.values()].some(entry => entry.reloadBusy || entry.kanbanController?.methods.running || entry.pendingMessages.length || entry.hasQueuedInput)) return false;
      replacing = true;
      return true;
    },
    hostDetached: () => { for (const entry of entries.values()) entry.hostDetached(); },
    get configurations() { return current()?.configurations; }, get controller() { return current()?.controller; },
    get restrictedConfigurationEntries() { return [...entries].filter(([, entry]) => entry.configurations?.state.profilePolicy).map(([id]) => id); },
    get webAppConfigurations() { return Object.fromEntries([...entries].filter(([, entry]) => entry.project.kanban?.webApp).map(([id, entry]) => [id, entry.kanbanController!.configuration()])); },
    get projectController() { return current()?.projectController; }, get kanbanController() { return current()?.kanbanController; },
    entryUrl:(entryId:string) => { selectProjectEntry(manifest,entryId); return `${origin}/entries/${entryId}/#session=${credentials.capability}`; },
    readModelRequest: (entryId: string, sessionId: string, messageId: string, executionId: string) => resetting ? undefined : entries.get(entryId)?.readModelRequest(sessionId, messageId, executionId),
    setHostUserSettings:async (value:Parameters<EntryHost['setHostUserSettings']>[0]) => { host={...host,surface:host?.surface??'editor',userSettings:value}; await resetting; await Promise.all([...entries.values()].map(entry => entry.setHostUserSettings(value))); },
    setHostResourceProjects:(value:string[]) => { host={...host,surface:host?.surface??'editor',resourceProjects:value}; for (const entry of entries.values()) entry.setHostResourceProjects(value); },
    setHostWebApps:async (value:Parameters<EntryHost['setHostWebApps']>[0]) => { host={...host,surface:host?.surface??'editor',webApps:value}; await resetting; await Promise.all([...entries.values()].map(entry => entry.setHostWebApps(value))); },
    setHostConnection:async (...[value, ai]:Parameters<EntryHost['setHostConnection']>) => { host={...host,surface:host?.surface??'editor',connection:value,systemAiConnection:ai}; await resetting; await Promise.all([...entries.values()].map(entry => entry.setHostConnection(value, ai))); },
    close:async () => {
      closing=true; await resetting; await Promise.all([...starting.values()]);
      try { await Promise.all([...entries.values()].map(entry => entry.close())); }
      finally {
        // Entry subscribers must detach before cancelling login emits an account change.
        sharedWebLogin(credentials).cancel();
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      }
    },
  };
}
