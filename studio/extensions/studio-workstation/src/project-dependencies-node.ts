import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { compareProjectCapabilities, scopedProjectGrant, type ProjectCapabilities, type ProjectDeclaration } from '@steamharness/project-manifest';
import { localProjectCopyKey, readProjectDeclarationFromDirectory, readProjectDocument } from '@steamharness/project-manifest/node';
import { readProjectReleaseSync } from '@steamharness/project-manifest/release-node';
import type { AccountWorkspace, ProjectHistory } from './account-workspace-data';
import type { DependencyCopy, DependencyEdit, DependencyManager, DependencyRow, DependencyState, ProjectBinding, ProjectCopy } from './project-dependencies';

type Copy = { ref: ProjectCopy; display: DependencyCopy; manifest: ProjectDeclaration; release: boolean; receipt?: string };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalize = (directory: string) => process.platform === 'win32' ? directory.toLowerCase() : directory;

function library(history: ProjectHistory) {
  const imported = new Map(history.imported.map(record => [record.uri, record]));
  const uris = new Set([...history.recent.filter(row => row.kind === 'folder').map(row => row.uri), ...imported.keys()]);
  return [...uris].map(uri => ({ uri, record: imported.get(uri) }));
}

const stored = (ref: ProjectCopy): DependencyCopy => ({ key: ref.key, name: ref.name, directory: fileURLToPath(ref.uri) });
const historyEntries = (grant:ProjectCapabilities) => Object.keys(grant.entries).filter(id=>grant.entries[id].allow.some(action=>action==='readAllHistory'));

function dependency(alias: string, required: ProjectCapabilities | undefined, binding: ProjectBinding | undefined,
  caller: DependencyCopy, copies: Map<string, Copy>): DependencyRow {
  const target = binding && copies.get(binding.target.key);
  const candidates = required ? [...copies.values()].flatMap(copy => {
    if (copy.ref.key === caller.key || (!copy.manifest.exports && copy !== target)) return [];
    return [{ key: copy.ref.key, issues: compareProjectCapabilities(required, copy.manifest.exports) }];
  }) : [];
  const changes = required && binding ? compareProjectCapabilities(scopedProjectGrant(required), binding.grant) : undefined;
  const status = !required ? 'removed' : !binding ? 'unbound' : !target ? 'unavailable'
    : compareProjectCapabilities(required, target.manifest.exports).length ? 'incompatible'
    : changes?.length ? 'review' : 'bound';
  return { alias, required, status, changes, candidates, history:binding ? historyEntries(binding.grant) : [],
    target: binding && (target?.display ?? stored(binding.target)) };
}

/** Reads declarations only. No project code, CLI, model or account connection is started by discovery. */
export class ProjectDependencies implements DependencyManager {
  private readonly listeners = new Set<()=>void>();
  constructor(private readonly current: () => AccountWorkspace | undefined,
    private readonly builtin: (root: string) => boolean, private readonly server: () => string) {}

  private async inspect({uri, record}: ReturnType<typeof library>[number]): Promise<Copy | undefined> {
    try {
      const url = new URL(uri);
      if (url.protocol !== 'file:' || url.host || url.search || url.hash) return;
      const directory = await realpath(fileURLToPath(url));
      if (this.builtin(directory)) return;
      const manifest = await readProjectDeclarationFromDirectory(directory);
      if (record && record.id !== manifest.projectId) return;
      const document = await readProjectDocument(directory);
      const install = document.storeInstall as {origin: string; entryId: string; releaseId: string} | undefined;
      if (install || record?.storeRelease) {
        if (!install || !record?.storeRelease || install.origin !== new URL(this.server()).origin
          || install.entryId !== record.storeRelease.entryId || install.releaseId !== record.storeRelease.releaseId
          || document.id !== record.id || manifest.version !== record.version) return;
      }
      const key = await localProjectCopyKey(directory,manifest.projectId,install);
      const name = manifest.name;
      return { ref: {key, uri, name}, display: {key, directory, name, version: manifest.version, store: !!install},
        manifest, release: !!document.distribution, receipt: install?.releaseId };
    } catch { return; } // A missing or invalid copy cannot authorize any operation.
  }

  private async scan() {
    const workspace = this.current();
    if (!workspace) throw new Error('Project library unavailable.');
    const { history, bindings, revision: bindingRevision } = workspace.readDependencies();
    const entries = library(history), copies = new Map<string, Copy>();
    for (let index = 0; index < entries.length; index += 8) {
      const batch = await Promise.all(entries.slice(index, index + 8).map(item => this.inspect(item)));
      for (const copy of batch) if (copy && !copies.has(copy.ref.key)) copies.set(copy.ref.key, copy);
    }
    if (workspace !== this.current()) throw new Error('Project library changed.');
    const revision = digest([workspace.owner, bindingRevision, [...copies.values()].map(copy => [copy.ref, copy.display,
      copy.receipt, copy.release, copy.manifest.imports, copy.manifest.exports])]);
    return { workspace, copies, bindings, revision, bindingRevision, libraryRevision: digest(entries) };
  }

  async snapshot(): Promise<DependencyState> {
    const { copies, bindings, revision } = await this.scan();
    const sources = new Map([...copies].filter(([, copy]) => Object.keys(copy.manifest.imports ?? {}).length)
      .map(([key, copy]) => [key, copy.display]));
    for (const {caller} of bindings) sources.set(caller.key, copies.get(caller.key)?.display ?? stored(caller));
    const callers = [...sources.values()].map(caller => {
      const imports = copies.get(caller.key)?.manifest.imports;
      const saved = new Map(bindings.filter(row => row.caller.key === caller.key).map(row => [row.alias, row]));
      const aliases = new Set([...Object.keys(imports ?? {}), ...saved.keys()]);
      return { ...caller, dependencies: [...aliases].map(alias => dependency(alias, imports?.[alias], saved.get(alias), caller, copies)) };
    });
    const providers = [...copies.values()].filter(copy => copy.manifest.exports || bindings.some(row => row.target.key === copy.ref.key));
    return { revision, callers, providers: providers.map(copy => copy.display) };
  }

  async edit(input: DependencyEdit, active: () => boolean): Promise<boolean> {
    if (!input || !active() || typeof input.revision !== 'string' || typeof input.caller !== 'string'
      || typeof input.alias !== 'string' || !['bind','revoke','history'].includes(input.action)) return false;
    const { workspace, copies, bindings, revision, bindingRevision, libraryRevision } = await this.scan();
    if (input.revision !== revision || !active()) return false;
    const remaining = bindings.filter(row => row.caller.key !== input.caller || row.alias !== input.alias);
    if (input.action === 'bind') {
      const caller = copies.get(input.caller), target = copies.get(input.target);
      const imports = caller?.manifest.imports;
      if (!caller || !target || caller === target || !imports || !Object.hasOwn(imports, input.alias)) return false;
      const grant = imports[input.alias];
      if (compareProjectCapabilities(grant, target.manifest.exports).length) return false;
      for (const copy of [caller, target]) if (copy.release && !readProjectReleaseSync(copy.display.directory)) return false;
      remaining.push({id: randomUUID(), caller: caller.ref, alias: input.alias, target: target.ref, grant:scopedProjectGrant(grant)});
    } else if (input.action === 'history') {
      const saved = bindings.find(row=>row.caller.key===input.caller && row.alias===input.alias);
      if (!saved || typeof input.enabled!=='boolean' || typeof input.entryId!=='string') return false;
      const history = new Set(historyEntries(saved.grant));
      if (input.enabled === history.has(input.entryId)) return false;
      if (input.enabled) {
        const required = copies.get(input.caller)?.manifest.imports?.[input.alias];
        const target = copies.get(saved.target.key);
        if (!required || !target || !historyEntries(required).includes(input.entryId)
          || compareProjectCapabilities(required,target.manifest.exports).length
          || compareProjectCapabilities(scopedProjectGrant(required),saved.grant).length) return false;
        history.add(input.entryId);
        remaining.push({...saved,grant:scopedProjectGrant(required,[...history])});
      } else {
        history.delete(input.entryId);
        remaining.push({...saved,grant:scopedProjectGrant(saved.grant,[...history])});
      }
    }
    // Never hold the SQLite write lock while scanning the filesystem or waiting for the user.
    const changed = workspace.updateDependencies(bindingRevision, (history, rows) => active() && workspace === this.current()
      && digest(library(history)) === libraryRevision ? remaining : rows);
    if (changed) for (const notify of this.listeners) notify();
    return changed;
  }

  /** Abort pending RPCs on a local edit and observe changes committed by other Studio windows. */
  watch(bindingId:string, revision:string, cancel:()=>void) {
    const owner = this.current();
    const check = () => {
      try {
        const row = owner === this.current() && owner?.readDependencies().bindings.find(item=>item.id===bindingId);
        if (!row || digest(row)!==revision) cancel();
      } catch { cancel(); }
    };
    this.listeners.add(check);
    const interval = setInterval(check,300);
    interval.unref();
    return () => { clearInterval(interval); this.listeners.delete(check); };
  }

  /** Host-only lookup. Never reuse a settings snapshot or pass the stored grant through unchecked. */
  async resolve(source: { directory: string; projectId: string }, alias: string) {
    const workspace = this.current();
    if (!workspace) return;
    const { history, bindings } = workspace.readDependencies();
    const entries = library(history);
    const root = await realpath(source.directory).catch(() => undefined);
    if (!root) return;
    for (const row of bindings) {
      if (row.alias !== alias) continue;
      const from = entries.find(entry => entry.uri === row.caller.uri), to = entries.find(entry => entry.uri === row.target.uri);
      if (!from || !to) continue;
      const [caller, target] = await Promise.all([this.inspect(from), this.inspect(to)]);
      if (!caller || caller.ref.key !== row.caller.key || normalize(root) !== normalize(caller.display.directory)
        || caller.manifest.projectId !== source.projectId || target?.ref.key !== row.target.key) continue;
      const requested = caller.manifest.imports?.[alias];
      if (!requested) return;
      const grant = scopedProjectGrant(requested,historyEntries(row.grant));
      if (!target.manifest.exports || compareProjectCapabilities(requested, target.manifest.exports).length
        || compareProjectCapabilities(grant, row.grant).length) return;
      for (const copy of [caller, target]) if (copy.release && !readProjectReleaseSync(copy.display.directory)) return;
      const latest = workspace.readDependencies();
      if (workspace !== this.current() || !latest.bindings.some(current => current.id === row.id && digest(current.grant)===digest(row.grant))
        || digest(library(latest.history)) !== digest(entries)) return;
      return { bindingId: row.id, revision:digest(row), directory: target.display.directory, projectId: target.manifest.projectId,targetCopy:target.ref.key,
        version: digest([target.manifest,target.receipt,grant]),
        exports: target.manifest.exports, grant };
    }
    return undefined;
  }
}
