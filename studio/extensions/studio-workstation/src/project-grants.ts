import type * as vscode from 'vscode';
import { t } from './localization';
import type { ProjectGrant } from './settings-types';

export type Capability = ProjectGrant['capability'];
export type GrantDecision = 'allowed' | 'denied' | 'cancelled' | 'unavailable';
export interface GrantStorage {
  get(key: string): Promise<string | undefined>;
  store(key: string, value: string): Promise<void>;
  onDidChange: vscode.Event<{key: string}>;
}
export class SettingsLockBusyError extends Error {}
export interface GrantTarget {
  id: string; directory: string; name: string; source: string;
  /** Exact pre-upgrade identity of this same installation, computed by the host. */
  legacy?: { directory: string; source: string };
}
type Stored = Omit<ProjectGrant,'temporary'> & { owner: string; legacyId?: string };
type Saved = { rows: Stored[]; revoked: Set<string> };
type Session = AbortSignal | 'background';
export const grantStorageKey = 'studio.project-grants.v1';
const labels = () => ({account:t('Project account'), system:t('System AI'), custom:t('Custom models'), background:t('Background model use')});

/** Only the host supplies identities. No grant is read from the project or an embedded page. */
export class ProjectGrants {
  onRequest?: (target:GrantTarget, capability:Capability)=>(()=>void)|undefined;
  private readonly once = new Map<string, Map<Session, Stored>>();
  private readonly pending = new WeakMap<AbortSignal, Map<string, Promise<GrantDecision>>>();
  private readonly listeners = new Set<(id?: string, session?: Session) => void>();
  private readonly known = new Set<string>();
  private revision = 0;
  private readonly changes;
  constructor(private readonly storage: GrantStorage, private readonly owner: () => string,
    private readonly digest: (value: string) => string, private readonly window: Pick<typeof vscode.window,'showWarningMessage'>,
    private readonly changed: () => void, private readonly lock: <T>(run:()=>Promise<T>)=>Promise<T> = run=>run()) {
    this.changes = storage.onDidChange(event => {
      if (event.key !== grantStorageKey) return;
      void this.saved().then(({rows}) => {
        const next = new Set(rows.map(row => row.id));
        // Only issued permissions can be revoked. Moving another window's
        // unused legacy entry to a stable ID must not cancel an open prompt.
        for (const id of this.known) if (!next.has(id)) {
          this.known.delete(id);
          this.invalidate(id);
        }
        this.changed();
      }, () => this.invalidate());
    });
  }
  private invalidate(id?: string, session?: Session) {
    if (!session) this.revision++;
    for (const stop of this.listeners) stop(id,session);
    this.changed();
  }
  watch(stop: (capability?: Capability) => void, target: GrantTarget, session?: Session) {
    const listener = (id?: string, expired?: Session) => {
      if (expired && expired !== session) return;
      if (!id) return stop();
      const capability = (Object.keys(labels()) as Capability[]).find(c => this.id(target,c) === id);
      if (capability) stop(capability);
    };
    this.listeners.add(listener); return () => this.listeners.delete(listener);
  }
  reset() { this.once.clear(); this.known.clear(); this.invalidate(); }
  dispose() { this.changes.dispose(); this.once.clear(); this.listeners.clear(); this.revision++; }
  private async saved(): Promise<Saved> {
    const raw = await this.storage.get(grantStorageKey);
    const rows = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(rows)) throw new Error(t('Cannot read project permissions.'));
    return {
      rows: rows.filter(item=>item && typeof item.id==='string' && typeof item.owner==='string' && typeof item.name==='string' && typeof item.directory==='string' && Object.hasOwn(labels(),item.capability)),
      revoked: new Set(rows.flatMap(item => typeof item?.revoked === 'string' ? [item.revoked] : [])),
    };
  }
  private store({rows, revoked}: Saved) {
    // Keep the array format. A revocation marker contains only the scoped
    // digest and is never interpreted as an active grant by older hosts.
    return this.storage.store(grantStorageKey, JSON.stringify([...rows, ...Array.from(revoked, id => ({revoked:id}))]));
  }
  private async writeLocked<T>(run: () => Promise<T>): Promise<T> {
    // Multiple hosts may encounter the same legacy grant on startup. Only
    // retry acquisition. Each writer re-reads the file after getting the lock.
    for (let attempt = 0; ; attempt++) {
      try { return await this.lock(run); }
      catch (error) {
        if (!(error instanceof SettingsLockBusyError) || attempt === 5) throw error;
        await new Promise(resolve => setTimeout(resolve, 10 * 2 ** attempt));
      }
    }
  }
  private id(target: Omit<GrantTarget, 'name'>, capability: Capability) {
    return this.digest(JSON.stringify([this.owner(),target.id,target.source,target.directory,capability]));
  }
  async list(): Promise<ProjectGrant[]> {
    const {rows:saved} = await this.saved();
    const rows = new Map(saved.filter(row=>row.owner===this.owner()).map(row=>[row.id,row]));
    for (const sessions of this.once.values()) for (const row of sessions.values()) {
      if (row.owner === this.owner() && !rows.has(row.id)) rows.set(row.id,row);
    }
    return [...rows.values()].map(({id,name,directory,capability})=>
      ({id,name,directory,capability,temporary:!saved.some(row=>row.id===id)}));
  }
  async revoke(id: string) {
    const owner = this.owner();
    await this.writeLocked(async()=>{
      const saved = await this.saved();
      if (owner !== this.owner()) return;
      // A settings window may still show the old ID during migration.
      const removed = saved.rows.filter(row => row.owner === owner && (row.id === id || row.legacyId === id));
      if (removed.length) {
        saved.rows = saved.rows.filter(row => !removed.includes(row));
        for (const row of removed) {
          // Several device numbers may have outstanding old records. Never
          // re-import one after a user revokes the stable permission.
          if (row.legacyId) saved.revoked.add(row.id);
        }
        await this.store(saved);
      }
      for (const key of new Set([id, ...removed.map(row => row.id)])) {
        this.once.delete(key);
        this.known.delete(key);
        this.invalidate(key);
      }
    });
  }
  async allows(target: GrantTarget, capability: Capability, interactive: boolean, signal: AbortSignal, background = false): Promise<boolean> {
    return await this.decide(target, capability, interactive, signal, background) === 'allowed';
  }
  async decide(target: GrantTarget, capability: Capability, interactive: boolean, signal: AbortSignal, background = false): Promise<GrantDecision> {
    signal.throwIfAborted();
    const owner = this.owner(), id = this.id(target,capability), before = this.revision;
    // A foreground approval belongs to this running project only. Background
    // workers are short-lived and reuse the separately approved binding.
    const session = background ? 'background' : signal;
    const valid = () => !signal.aborted && this.owner()===owner && before===this.revision;
    const saved = await this.saved();
    if (!valid()) return 'unavailable';
    if (this.once.get(id)?.has(session)) return 'allowed';
    const matches = (row: Stored) => row.owner === owner && row.capability === capability && row.id === id;
    if (saved.rows.some(matches)) { this.known.add(id); return 'allowed'; }
    const legacyId = target.legacy && this.id({id:target.id, ...target.legacy}, capability);
    const legacy = (row: Stored) => !!legacyId && !row.legacyId && row.id === legacyId && row.owner === owner &&
      row.capability === capability && row.directory === target.legacy?.directory;
    const record = {id,owner,name:target.name,directory:target.directory,capability,legacyId};
    if (!saved.revoked.has(id) && saved.rows.some(legacy)) {
      // Recheck under the same cross-window write lock used for revocation.
      // Never infer consent from the display name or directory alone.
      const migrated = await this.writeLocked(async () => {
        const latest = await this.saved();
        if (!valid() || latest.revoked.has(id)) return false;
        if (latest.rows.some(matches)) return true;
        if (!latest.rows.some(legacy)) return false;
        latest.rows = latest.rows.map(row => legacy(row) ? record : row);
        await this.store(latest);
        return true;
      });
      if (!migrated || !(await this.saved()).rows.some(matches) || !valid()) return 'unavailable';
      this.known.add(id);
      return 'allowed';
    }
    if (!interactive) return 'unavailable';
    const requests = this.pending.get(signal) ?? new Map<string,Promise<GrantDecision>>();
    this.pending.set(signal, requests);
    const key = `${background}:${id}`;
    let request = requests.get(key);
    if (!request) {
      request = (async(): Promise<GrantDecision>=>{
        const once=t('Allow once'), always=t('Always allow');
        const cost=capability==='account' ? t('This project can read your profile and access its own online configuration.')
          : t('Model requests can consume your plan or incur provider charges.');
        const detail = `${target.directory}\n${labels()[capability]}\n${cost}`;
        const settle=this.onRequest?.(target,capability);
        const action=await Promise.resolve(this.window.showWarningMessage(t('Allow {0} to use {1}?',target.name,labels()[capability]),{modal:true,detail},once,always,t('Deny'))).finally(settle);
        if (!valid()) return 'unavailable';
        if (action === undefined) return 'cancelled';
        if (action!==once && action!==always) return 'denied';
        if (action===once) {
          const sessions = this.once.get(id) ?? new Map<Session,Stored>();
          this.once.set(id,sessions);
          sessions.set(session,record);
          signal.addEventListener('abort',()=>{
            if (this.once.get(id)?.get(session) !== record) return;
            sessions.delete(session);
            if (!sessions.size) this.once.delete(id);
            this.invalidate(id,session);
          },{once:true});
          this.changed();
        } else await this.writeLocked(async()=>{
          const latest = await this.saved();
          if (valid()) {
            latest.rows = [...latest.rows.filter(row=>!matches(row) && !legacy(row)),record];
            latest.revoked.delete(id);
            await this.store(latest);
            this.known.add(id);
            this.once.delete(id);
          }
        });
        return valid() && (this.once.get(id)?.has(session) || (await this.saved()).rows.some(matches)) ? 'allowed' : 'unavailable';
      })().finally(()=>requests.delete(key));
      requests.set(key,request);
    }
    const result = await request;
    return valid() ? result : 'unavailable';
  }
}
