import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { authorizeProjectOperation, isProjectEntryId, projectError, type ProjectDispatch, type ProjectInvocation, type ProjectRoute } from '@steamharness/project-manifest';
import type { ProjectDependencies } from './project-dependencies-node';
import type { Launcher, WebSession } from './workflow-cli-types';
import type { Project } from './workflow-types';

type Source = Pick<Project,'folderPath'|'id'|'entries'>;
type Binding = NonNullable<Awaited<ReturnType<ProjectDependencies['resolve']>>>;
type Lease = { session:Promise<WebSession>; active:number; idle?:ReturnType<typeof setTimeout> };
const scopeKey = (directory:string,id:string) => createHash('sha256').update(JSON.stringify([process.platform==='win32' ? directory.toLowerCase() : directory,id])).digest('hex');

/** A window borrows a target aggregate, never its account token, browser capability or model settings. */
export class ProjectExecutionHost {
  private readonly leases = new Map<string,Lease>();
  constructor(private readonly dependencies:Pick<ProjectDependencies,'resolve'|'watch'>,private readonly launcher:Pick<Launcher,'start'|'inspect'>,
    private readonly trusted:(directory:string)=>Promise<boolean>,private readonly lifetime:AbortSignal,
    private readonly mountedBoard?:(directory:string,request:ProjectDispatch,signal:AbortSignal)=>Promise<unknown>) {
    lifetime.addEventListener('abort',()=>{
      for (const [key,lease] of this.leases) this.release(key,lease);
    },{once:true});
  }

  private release(key:string,lease:Lease) {
    if (this.leases.get(key) !== lease) return;
    this.leases.delete(key); clearTimeout(lease.idle);
    void lease.session.then(session=>session.close()).catch(()=>{});
  }

  private async launch(binding:Binding,request:ProjectInvocation) {
    const {directory,projectId} = binding;
    const inspected = await this.launcher.inspect([directory],{signal:this.lifetime});
    const target = inspected.projects.find(item=>item.id === projectId && item.folderPath === directory
      && item.entryId === request.entryId && item.projectType === request.kind);
    if (!target || target.assistant || target.builtin || target.folderBot || target.entries.some(entry=>entry.webApp && entry.entryId === request.entryId)) {
      throw projectError('PROJECT_HOST_UNAVAILABLE');
    }
    const session = await this.launcher.start({...target,uri:pathToFileURL(directory).href},'editor',this.lifetime,{embedded:true,background:true});
    if (session.ready.project.id !== projectId || !session.dispatchProject) {
      await session.close(); throw projectError('PROJECT_HOST_UNAVAILABLE');
    }
    return session;
  }

  route(source:Source,owner:AbortSignal):ProjectRoute {
    const caller = {directory:source.folderPath,projectId:source.id};
    const scope = scopeKey(source.folderPath,source.id);
    return async (request,signal) => {
      const revoked = new AbortController();
      const active = AbortSignal.any([signal,owner,this.lifetime,revoked.signal]);
      active.throwIfAborted();
      request = structuredClone(request);
      const from = source.entries.find(item=>item.entryId === request.sourceEntryId);
      if (!from || from.webApp || !Array.isArray(request.entryChain) || request.entryChain.length >= 16
        || !isProjectEntryId(request.entryId) || typeof request.alias !== 'string') throw projectError('PROJECT_CAPABILITY_DENIED');
      const resolve = async () => {
        const target = await this.dependencies.resolve(caller,request.alias);
        active.throwIfAborted();
        if (!target) throw projectError('PROJECT_DEPENDENCY_UNBOUND');
        if (request.bindingId !== undefined && request.bindingId !== target.bindingId) throw projectError('PROJECT_BINDING_CHANGED');
        authorizeProjectOperation(request,target.grant,target.exports);
        if (!await this.trusted(caller.directory) || !await this.trusted(target.directory)) throw projectError('PROJECT_CAPABILITY_DENIED');
        active.throwIfAborted();
        return target;
      };
      const target = await resolve();
      const chain = request.entryChain.map(id=>{
        if (isProjectEntryId(id)) return `${scope}:${id}`;
        if (typeof id !== 'string' || !/^[a-f0-9]{64}:[a-z][a-z0-9_-]{0,63}$/.test(id)) throw projectError('PROJECT_CAPABILITY_DENIED');
        return id;
      });
      chain.push(`${scope}:${from.entryId}`);
      const destination = scopeKey(target.directory,target.projectId);
      if (chain.includes(`${destination}:${request.entryId}`) || new Set(chain).size !== chain.length) throw projectError('ENTRY_CALL_CYCLE');
      const dispatch:ProjectDispatch = {alias:request.alias,entryId:request.entryId,kind:request.kind,input:request.input,
        sourceEntryId:from.entryId,sourceRunId:request.sourceRunId,sourceConversationId:request.sourceConversationId,
        entryChain:chain,sourceProjectId:source.id,projectId:target.projectId,targetCopy:target.targetCopy,bindingId:target.bindingId,
        grant:{entries:{[request.entryId]:target.grant.entries[request.entryId]}}};
      const key = JSON.stringify([target.bindingId,request.entryId,target.version]);
      let lease:Lease|undefined;
      const unwatch = this.dependencies.watch(target.bindingId,target.revision,()=>revoked.abort(projectError('PROJECT_DEPENDENCY_UNBOUND')));
      try {
        const check = async () => {
          const current = await resolve();
          if (current.bindingId !== target.bindingId || current.version !== target.version || current.revision !== target.revision) throw projectError('PROJECT_BINDING_CHANGED');
        };
        // Page lookups must never inspect, authorize or start an interactive editor on behalf of a project.
        if (request.kind==='kanban' && !['call','mount'].includes(String(request.input.action))) {
          if (!this.mountedBoard) throw projectError('PROJECT_HOST_UNAVAILABLE');
          await check();
          const value=await this.mountedBoard(target.directory,dispatch,active);
          await check();
          return {bindingId:target.bindingId,value};
        }
        lease = this.leases.get(key);
        if (!lease) {
          if (this.leases.size >= 64) throw projectError('PROJECT_HOST_UNAVAILABLE');
          const created:Lease = {session:this.launch(target,request),active:0};
          this.leases.set(key,created); lease = created;
          void created.session.then(session=>{
            session.onExit(()=>this.release(key,created));
            void session.closed.then(()=>this.release(key,created));
          },()=>this.release(key,created));
        }
        clearTimeout(lease.idle); lease.active++;
        const session = await lease.session;
        await check();
        if (!session.dispatchProject) throw projectError('PROJECT_HOST_UNAVAILABLE');
        const value = await session.dispatchProject(dispatch,active);
        await check();
        return {bindingId:target.bindingId,value};
      } finally {
        unwatch();
        if (lease && --lease.active === 0 && this.leases.get(key) === lease) {
          const idle=lease;
          lease.idle = setTimeout(()=>this.release(key,idle),60_000);
          lease.idle.unref?.();
        }
      }
    };
  }
}
