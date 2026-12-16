import type * as vscode from 'vscode';
import { t } from './localization';
import type { ProjectGrant } from './settings-types';

export type Capability = ProjectGrant['capability'];
export interface GrantTarget { id: string; directory: string; name: string; source: string }
type Stored = Omit<ProjectGrant,'temporary'> & { owner: string };
const key = 'studio.project-grants.v1';
const labels = () => ({account:t('Project account'), system:t('System AI'), custom:t('Custom models'), background:t('Background model use')});

/** Only the host supplies identities. No grant is read from the project or an embedded page. */
export class ProjectGrants {
  private readonly once = new Map<string, Stored>();
  private readonly pending = new Map<string, Promise<boolean>>();
  private readonly listeners = new Set<(id?: string) => void>();
  private known = new Set<string>();
  private revision = 0;
  private readonly changes;
  constructor(private readonly secrets: vscode.SecretStorage, private readonly owner: () => string,
    private readonly digest: (value: string) => string, private readonly window: Pick<typeof vscode.window,'showWarningMessage'>,
    private readonly changed: () => void, private readonly lock: <T>(run:()=>Promise<T>)=>Promise<T> = run=>run()) {
    this.changes = secrets.onDidChange(event => {
      if (event.key !== key) return;
      void this.saved().then(rows => {
        const next = new Set(rows.map(row => row.id));
        for (const id of this.known) if (!next.has(id)) this.invalidate(id);
        this.known = next;
        this.changed();
      }, () => this.invalidate());
    });
  }
  private invalidate(id?: string) {
    this.revision++;
    for (const stop of this.listeners) stop(id);
    this.changed();
  }
  watch(stop: () => void, target: GrantTarget) {
    const listener = (id?: string) => {
      if (!id || (Object.keys(labels()) as Capability[]).some(c => this.id(target,c) === id)) stop();
    };
    this.listeners.add(listener); return () => this.listeners.delete(listener);
  }
  reset() { this.once.clear(); this.invalidate(); }
  dispose() { this.changes.dispose(); this.once.clear(); this.listeners.clear(); this.revision++; }
  private async saved(): Promise<Stored[]> {
    const raw = await this.secrets.get(key);
    const rows = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(rows)) throw new Error(t('Cannot read project permissions.'));
    return rows.filter(item=>item && typeof item.id==='string' && typeof item.name==='string' && typeof item.directory==='string' && Object.hasOwn(labels(),item.capability));
  }
  private id(target: GrantTarget, capability: Capability) {
    return this.digest(JSON.stringify([this.owner(),target.id,target.source,target.directory,capability]));
  }
  async list(): Promise<ProjectGrant[]> {
    const saved = await this.saved();
    return [...saved,...this.once.values()].filter(row=>row.owner===this.owner()).map(({id,name,directory,capability})=>
      ({id,name,directory,capability,temporary:this.once.has(id)}));
  }
  async revoke(id: string) {
    await this.lock(async()=>{
      const rows = await this.saved();
      const next = rows.filter(row=>row.owner!==this.owner() || row.id!==id);
      this.once.delete(id);
      if (next.length !== rows.length) await this.secrets.store(key, JSON.stringify(next));
      this.invalidate(id);
    });
  }
  async allows(target: GrantTarget, capability: Capability, interactive: boolean, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    const owner = this.owner(), id = this.id(target,capability), before = this.revision;
    const valid = () => !signal.aborted && this.owner()===owner && before===this.revision;
    const saved = await this.saved();
    if (!valid()) return false;
    if (this.once.has(id)) return true;
    if (saved.some(row=>row.owner===owner && row.id===id)) { this.known.add(id); return true; }
    if (!interactive) return false;
    let request = this.pending.get(id);
    if (!request) {
      request = (async()=>{
        const once=t('Allow once'), always=t('Always allow');
        const cost=capability==='account' ? t('This project can read your profile and access its own online configuration.')
          : t('Model requests can consume your plan or incur provider charges.');
        const detail = `${target.directory}\n${labels()[capability]}\n${cost}`;
        const action=await this.window.showWarningMessage(t('Allow {0} to use {1}?',target.name,labels()[capability]),{modal:true,detail},once,always,t('Deny'));
        if (!valid() || action!==once && action!==always) return false;
        const record={id,owner,name:target.name,directory:target.directory,capability};
        if (action===once) {
          this.once.set(id,record);
          signal.addEventListener('abort',()=>{if(this.once.get(id)===record){ this.once.delete(id); this.changed(); }},{once:true});
          this.changed();
        } else await this.lock(async()=>{
          const latest = await this.saved();
          if (valid()) {
            await this.secrets.store(key,JSON.stringify([...latest.filter(row=>row.id!==id),record]));
            this.known.add(id);
          }
        });
        return !signal.aborted && owner===this.owner() && (this.once.has(id) || (await this.saved()).some(row=>row.id===id && row.owner===owner));
      })().finally(()=>this.pending.delete(id));
      this.pending.set(id,request);
    }
    return await request && !signal.aborted && this.owner()===owner;
  }
}
