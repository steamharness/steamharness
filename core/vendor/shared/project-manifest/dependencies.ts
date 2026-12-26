import { isProjectKind, type ProjectKind } from '@steamharness/project-types';
import { isProjectEntryId, PROJECT_ENTRY_ID_PATTERN } from './identity';
import type { ProjectEntry } from './index';

/** Portable declarations only. A binding, its location and the user's grants belong to the host. */
export const PROJECT_CAPABILITIES = Object.freeze({
  bot: Object.freeze(['ask', 'send', 'read', 'readAllHistory', 'stop', 'manage', 'mount'] as const),
  workflow: Object.freeze(['call', 'start', 'read', 'readAllHistory', 'stop', 'mount'] as const),
  kanban: Object.freeze(['call', 'instances', 'invoke', 'mount'] as const),
} satisfies Record<ProjectKind, readonly string[]>);

export type ProjectCapability<K extends ProjectKind = ProjectKind> = typeof PROJECT_CAPABILITIES[K][number];
export type ProjectEntryAccess = {
  [K in ProjectKind]: { type: K; allow: readonly ProjectCapability<K>[] }
}[ProjectKind];
export interface ProjectCapabilities { entries: Record<string, ProjectEntryAccess> }
export type ProjectImports = Record<string, ProjectCapabilities>;
export interface ProjectDependencies {
  imports?: ProjectImports;
  exports?: ProjectCapabilities;
}

export interface ImportedProject<B, R, K> {
  readonly alias: string;
  /** The caller's requested surface, not a list of installed projects or a grant. */
  list(): ReadonlyArray<ProjectEntryAccess & {entryId:string}>;
  bot(entryId:string): B;
  workflow(entryId:string): R;
  kanban(entryId:string): K;
}

export type DependencyOperation = ProjectEntryAccess & {
  alias: string;
  entryId: string;
  method: 'ask'|'list'|'reconnect'|'open'|'call'|'start'|'operations'|'instances'|'invoke'|'mount';
};

/** Serialized for the Kanban sandbox too. Never resolve a dependency against the local entry registry. */
export function createProjectLookup<B,R,K>(imports: ProjectImports = {}, surface:'executor'|'kanban',
  invoke?: (operation:DependencyOperation, args:unknown[], scope:{bindingId?:string}) => Promise<unknown>,
  registerBoard?: (client:K,alias:string,entryId:string,scope:{bindingId?:string}) => void) {
  const declarations = structuredClone(imports);
  const fail = (code:string, message:string):never => { throw Object.assign(new Error(message),{code}); };
  return (alias:string): ImportedProject<B,R,K> => {
    if (typeof alias !== 'string' || !Object.hasOwn(declarations,alias)) return fail('PROJECT_IMPORT_UNKNOWN','Unknown project import.');
    const {entries} = declarations[alias]!;
    const scope: {bindingId?:string} = {};
    const select = (entryId:string,type:ProjectKind) => {
      if (typeof entryId !== 'string' || !Object.hasOwn(entries,entryId)) return fail('PROJECT_ENTRY_NOT_IMPORTED',`Entry not declared in imports.${alias}.`);
      const entry = entries[entryId]!;
      if (entry.type !== type) return fail('PROJECT_ENTRY_TYPE_MISMATCH',`Expected ${type} at imports.${alias}.entries.${entryId}.`);
      const allow:readonly ProjectCapability[] = entry.allow;
      return (method:DependencyOperation['method'],...required:ProjectCapability[]) => async (...args:unknown[]) => {
        if (!required.some(capability => allow.includes(capability))) {
          return fail('PROJECT_CAPABILITY_DENIED',`imports.${alias}.entries.${entryId} does not allow ${method}.`);
        }
        if (!invoke) return fail('PROJECT_DEPENDENCY_UNBOUND',`Project dependency "${alias}" is not bound.`);
        return invoke({...structuredClone(entry),alias,entryId,method},args,scope);
      };
    };
    return Object.freeze({
      alias,
      list: () => Object.entries(entries).map(([entryId,entry]) => ({entryId,...structuredClone(entry)})),
      bot(entryId:string) {
        const method = select(entryId,'bot');
        const open: ProjectCapability<'bot'>[] = ['read','send','manage','stop'];
        if (surface === 'kanban') open.push('mount');
        return Object.freeze({ask:method('ask','ask'),list:method('list','read'),reconnect:method('reconnect','read'),
          open:method('open',...open)}) as B;
      },
      workflow(entryId:string) {
        const method = select(entryId,'workflow');
        return Object.freeze({call:method('call','call'),start:method('start','start'),list:method('list','read'),open:method('open','read'),
          ...(surface === 'kanban' ? {mount:method('mount','mount')} : {operations:method('operations','read')})}) as R;
      },
      kanban(entryId:string) {
        const method = select(entryId,'kanban');
        const client = Object.freeze({call:method('call','call'),instances:method('instances','instances'),invoke:method('invoke','invoke'),
          ...(surface === 'kanban' && {mount:method('mount','mount')})}) as K;
        registerBoard?.(client,alias,entryId,scope);
        return client;
      },
    });
  };
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) throw new Error(`${field} must be an object.`);
  return value as Record<string, unknown>;
}

function capabilities(value: unknown, field: string): ProjectCapabilities {
  const declaration = object(value, field);
  if (Object.keys(declaration).some(key => key !== 'entries')) throw new Error(`${field} accepts only entries.`);
  const entries = Object.entries(object(declaration.entries, `${field}.entries`));
  if (!entries.length || entries.length > 64) throw new Error(`${field}.entries requires 1–64 entries.`);
  return { entries: Object.fromEntries(entries.map(([id, raw]) => {
    const label = `${field}.entries.${id}`;
    if (!isProjectEntryId(id) || id === 'constructor') throw new Error(`Invalid entry ID in ${field}.entries.`);
    const entry = object(raw, label);
    if (Object.keys(entry).some(key => key !== 'type' && key !== 'allow')) throw new Error(`${label} accepts only type and allow.`);
    const { type, allow } = entry;
    if (!isProjectKind(type)) throw new Error(`${label}.type must be bot, workflow or kanban.`);
    const supported: readonly string[] = PROJECT_CAPABILITIES[type];
    if (!Array.isArray(allow) || !allow.length || allow.length > supported.length || new Set(allow).size !== allow.length
      || Array.from(allow).some(action => !supported.includes(action))) {
      throw new Error(`${label}.allow requires unique ${type} capabilities: ${supported.join(', ')}.`);
    }
    if (allow.includes('readAllHistory') && !allow.includes('read')) throw new Error(`${label}.readAllHistory requires read.`);
    return [id, { type, allow: [...allow] } as ProjectEntryAccess];
  })) };
}

export function parseProjectDependencies(input: {imports?:unknown; exports?:unknown}): ProjectDependencies {
  const result: ProjectDependencies = {};
  if (input.imports !== undefined) {
    const aliases = Object.entries(object(input.imports, 'imports'));
    if (aliases.length > 64) throw new Error('A project may declare at most 64 imports.');
    let count = 0;
    result.imports = Object.fromEntries(aliases.map(([alias, raw]) => {
      if (!PROJECT_ENTRY_ID_PATTERN.test(alias) || alias === 'constructor') throw new Error('Invalid project import alias.');
      const contract = capabilities(raw, `imports.${alias}`);
      count += Object.keys(contract.entries).length;
      if (count > 256) throw new Error('A project may import at most 256 entries.');
      return [alias, contract];
    }));
  }
  if (input.exports !== undefined) result.exports = capabilities(input.exports, 'exports');
  return result;
}

export function validateProjectExports(exports: ProjectCapabilities | undefined, entries: readonly Pick<ProjectEntry,'entryId'|'type'|'businessMethods'|'webApp'>[]): void {
  for (const [id, access] of Object.entries(exports?.entries ?? {})) {
    const target = entries.find(entry => entry.entryId === id);
    if (!target || target.type !== access.type) throw new Error(`exports.entries.${id} requires a registered ${access.type} entry.`);
    if (access.type === 'kanban') {
      if (access.allow.includes('call') && !Object.keys(target.businessMethods ?? {}).length) throw new Error(`exports.entries.${id}.call requires businessMethods.`);
      if (access.allow.includes('mount') && target.webApp) throw new Error(`exports.entries.${id} cannot mount an account Web application.`);
    }
  }
}

export type ProjectCapabilityIssue =
  | { entryId: string; reason: 'not-exported' | 'type-mismatch' }
  | { entryId: string; reason: 'missing-capabilities'; missing: ProjectCapability[] };

/** Binding a copy never consents to reading its other conversations or runs. */
export function scopedProjectGrant(requested: ProjectCapabilities, history: readonly string[] = []): ProjectCapabilities {
  return {entries:Object.fromEntries(Object.entries(requested.entries).map(([id,access])=>[id,{
    type:access.type, allow:access.allow.filter(action=>action !== 'readAllHistory' || history.includes(id)),
  } as ProjectEntryAccess]))};
}

/** A match is necessary for binding, but never constitutes user authorization. */
export function compareProjectCapabilities(required: ProjectCapabilities, offered?: ProjectCapabilities): ProjectCapabilityIssue[] {
  const issues: ProjectCapabilityIssue[] = [];
  for (const [entryId, entry] of Object.entries(required.entries)) {
    const target = offered && Object.hasOwn(offered.entries,entryId) ? offered.entries[entryId] : undefined;
    if (!target) issues.push({entryId,reason:'not-exported'});
    else if (target.type !== entry.type) issues.push({entryId,reason:'type-mismatch'});
    else {
      const allowed = new Set<ProjectCapability>(target.allow);
      const missing = entry.allow.filter(action => !allowed.has(action));
      if (missing.length) issues.push({entryId,reason:'missing-capabilities',missing});
    }
  }
  return issues;
}
