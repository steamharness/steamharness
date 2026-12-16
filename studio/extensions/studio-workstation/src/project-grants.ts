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
export interface GrantTarget { id: string; directory: string; name: string; source: string }
type Stored = Omit<ProjectGrant,'temporary'> & { owner: string };
type Session = AbortSignal | 'background';
export const grantStorageKey = 'studio.project-grants.v1';
const labels = () => ({account:t('Project account'), system:t('System AI'), custom:t('Custom models'), background:t('Background model use')});

/** Only the host supplies identities. No grant is read from the project or an embedded page. */
export class ProjectGrants {
  private readonly once = new Map<string, Map<Session, Stored>>();
  private readonly pending = new WeakMap<AbortSignal, Map<string, Promise<GrantDecision>>>();
  private readonly listeners = new Set<(id?: string, session?: Session) => void>();
  private known = new Set<string>();
  private revision = 0;
  private readonly changes;
  constructor(private readonly storage: GrantStorage, private readonly owner: () => string,
    private readonly digest: (value: string) => string, private readonly window: Pick<typeof vscode.window,'showWarningMessage'>,
    private readonly changed: () => void, private readonly lock: <T>(run:()=>Promise<T>)=>Promise<T> = run=>run()) {
    this.changes = storage.onDidChange(event => {
      if (event.key !== grantStorageKey) return;
      void this.saved().then(rows => {
        const next = new Set(rows.map(row => row.id));
        for (const id of this.known) if (!next.has(id)) this.invalidate(id);
        this.known = next;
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
  reset() { this.once.clear(); this.invalidate(); }
  dispose() { this.changes.dispose(); this.once.clear(); this.listeners.clear(); this.revision++; }
  private async saved(): Promise<Stored[]> {
    const raw = await this.storage.get(grantStorageKey);
    const rows = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(rows)) throw new Error(t('Cannot read project permissions.'));
    return rows.filter(item=>item && typeof item.id==='string' && typeof item.name==='string' && typeof item.directory==='string' && Object.hasOwn(labels(),item.capability));
  }
  private id(target: GrantTarget, capability: Capability) {
    return this.digest(JSON.stringify([this.owner(),target.id,target.source,target.directory,capability]));
  }
  async list(): Promise<ProjectGrant[]> {
    const saved = await this.saved();
    const rows = new Map(saved.filter(row=>row.owner===this.owner()).map(row=>[row.id,row]));
    for (const sessions of this.once.values()) for (const row of sessions.values()) {
      if (row.owner === this.owner() && !rows.has(row.id)) rows.set(row.id,row);
    }
    return [...rows.values()].map(({id,name,directory,capability})=>
      ({id,name,directory,capability,temporary:!saved.some(row=>row.id===id)}));
  }
  async revoke(id: string) {
    await this.lock(async()=>{
      const rows = await this.saved();
      const next = rows.filter(row=>row.owner!==this.owner() || row.id!==id);
      this.once.delete(id);
      if (next.length !== rows.length) await this.storage.store(grantStorageKey, JSON.stringify(next));
      this.invalidate(id);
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
    if (saved.some(row=>row.owner===owner && row.id===id)) { this.known.add(id); return 'allowed'; }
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
        const action=await this.window.showWarningMessage(t('Allow {0} to use {1}?',target.name,labels()[capability]),{modal:true,detail},once,always,t('Deny'));
        if (!valid()) return 'unavailable';
        if (action === undefined) return 'cancelled';
        if (action!==once && action!==always) return 'denied';
        const record={id,owner,name:target.name,directory:target.directory,capability};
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
        } else await this.lock(async()=>{
          const latest = await this.saved();
          if (valid()) {
            await this.storage.store(grantStorageKey,JSON.stringify([...latest.filter(row=>row.id!==id),record]));
            this.known.add(id);
            this.once.delete(id);
          }
        });
        return valid() && (this.once.get(id)?.has(session) || (await this.saved()).some(row=>row.id===id && row.owner===owner)) ? 'allowed' : 'unavailable';
      })().finally(()=>requests.delete(key));
      requests.set(key,request);
    }
    const result = await request;
    return valid() ? result : 'unavailable';
  }
}
