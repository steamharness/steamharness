import { isProjectKind, type ProjectKind } from "@steamharness/project-types";
import { PROJECT_UUID_PATTERN, isProjectEntryId } from "./identity";
import { projectEntryBuildDirectory, projectEntryFilePath } from "./artifacts";
import { normalizeEntryPath } from "./entry-path";
export { normalizeEntryPath } from "./entry-path";
export * from "./identity";
export * from "./artifacts";
import { normalizeProjectCardMetadata, validateProjectCardMetadata, type ProjectCardMetadata } from "../project-card-metadata/index";
import { normalizeProjectInfo, type ProjectInfoContract } from "../project-info/index";
import { parseProjectReleaseConfiguration, type ProjectReleaseConfiguration } from "./release";
import { parseProjectDependencies, validateProjectExports, type ProjectDependencies } from './dependencies';
export * from './dependencies';
export * from './project-channel';
export * from "./release";
export const PROJECT_MANIFEST_FILE = "steamharness.json";

export interface ProjectWebApp {
  /** Trusted host provider ID; never a project-supplied service URL. */
  service: string;
  permissions?: ("microphone")[];
}

/** A Kanban may expose named operations without loading its page. */
export type KanbanBusinessMethods = Record<string, { entryId: string; entrypointId: string }>;

export interface ProjectEntry {
  entryId: string;
  type: ProjectKind;
  name: string;
  /** Entry identity only; version and distribution identity belong to the aggregate. */
  projectCard?: ProjectCardMetadata;
  projectInfo?: ProjectInfoContract;
  /** Directory relative to the aggregate root. */
  root: string;
  /** Source module relative to root; Kanban HTML relative to the aggregate root. */
  entry: string;
  /** Configuration definition JSON, relative to root. */
  configuration?: string;
  /** Opt in to a directory supplied by a local host independently of the source directory. */
  folderContext?: boolean;
  schedulePresets?: unknown[];
  webApp?: ProjectWebApp;
  businessMethods?: KanbanBusinessMethods;
}
export interface ProjectManifest extends ProjectDependencies {
  projectId: string;
  name: string;
  version?: string;
  description?: string;
  projectCard?: ProjectCardMetadata;
  projectInfo?: ProjectInfoContract;
  entries: ProjectEntry[];
  defaultEntry: string;
}
export interface ProjectEntryDeclaration extends ProjectEntry {}
export interface ProjectDeclaration extends Omit<ProjectManifest, "entries"> {
  version: string;
  entries: ProjectEntryDeclaration[];
  release?: ProjectReleaseConfiguration;
}

/** Validate a host's resolved registration, distinct from an authored package declaration. */
export function normalizeProjectManifest(value: unknown): ProjectManifest {
  const input = record(value, "project registration");
  if (typeof input.projectId !== "string" || !PROJECT_UUID_PATTERN.test(input.projectId)) throw new Error("Project registration requires a UUID.");
  if (typeof input.name !== "string" || !input.name.trim()) throw new Error("Project registration name is required.");
  if (!Array.isArray(input.entries) || !input.entries.length || input.entries.length > 64) throw new Error("Project registration requires 1–64 entries.");
  const entries = input.entries.map((entry, index) => normalizeProjectEntry(entry, `entries[${index}]`));
  validateBusinessTargets(entries);
  const dependencies = parseProjectDependencies(input);
  validateProjectExports(dependencies.exports,entries);
  if (new Set(entries.map(entry => entry.entryId)).size !== entries.length) throw new Error("Project registration contains duplicate entryId values.");
  if (typeof input.defaultEntry !== "string" || !entries.some(entry => entry.entryId === input.defaultEntry)) throw new Error("Project registration defaultEntry must identify a registered entry.");
  return { projectId: input.projectId.toLowerCase(), name: input.name, entries, defaultEntry: input.defaultEntry, ...dependencies,
    ...(typeof input.version === "string" ? {version:input.version} : {}),
    ...(typeof input.description === "string" ? {description:input.description} : {}),
    ...(input.projectCard === undefined ? {} : {projectCard: validateProjectCardMetadata(input.projectCard)}),
    ...(input.projectInfo === undefined ? {} : {projectInfo: normalizeProjectInfo(input.projectInfo)}) };
}

/** Parse the authored root document. Child configurations are loaded only for explicit registrations. */
function rootDocument(value: unknown): Record<string, unknown> {
  const input = record(value, PROJECT_MANIFEST_FILE);
  if (Object.keys(input).some(key => !["id", "name", "version", "description", "defaultEntry", "entries", "imports", "exports", "projectCard", "projectInfo", "builtinRelease", "release", "distribution", "store", "storeInstall"].includes(key))) throw new Error(`${PROJECT_MANIFEST_FILE} contains unsupported fields.`);
  // Studio persists distribution metadata at the aggregate root. Runtime identity still comes from id.
  for (const key of ["store", "storeInstall"] as const) {
    if (input[key] === undefined) continue;
    const binding = record(input[key], key);
    const fields = key === "store" ? ["origin", "entryId"] : ["origin", "entryId", "releaseId"];
    if (Object.keys(binding).some(field => !fields.includes(field)) || typeof binding.origin !== "string" || !binding.origin
      || typeof binding.entryId !== "string" || !PROJECT_UUID_PATTERN.test(binding.entryId)
      || key === "storeInstall" && (typeof binding.releaseId !== "string" || !PROJECT_UUID_PATTERN.test(binding.releaseId))) {
      throw new Error(`${PROJECT_MANIFEST_FILE}.${key} contains invalid Store metadata.`);
    }
  }
  if (input.distribution !== undefined) {
    const distribution = record(input.distribution, "distribution");
    if (distribution.kind !== "release" || distribution.version !== 1 || Object.keys(distribution).some(key => !["kind", "version"].includes(key))) throw new Error("Unsupported project distribution format. Upgrade the host.");
  }
  if (typeof input.name !== "string" || !input.name.trim()) throw new Error(`${PROJECT_MANIFEST_FILE}.name is required.`);
  if (typeof input.version !== "string" || !/^\d+\.\d+\.\d+$/.test(input.version)) throw new Error(`${PROJECT_MANIFEST_FILE}.version must use x.y.z format.`);
  if (input.description !== undefined && typeof input.description !== "string") throw new Error(`${PROJECT_MANIFEST_FILE}.description must be a string.`);
  if (!Array.isArray(input.entries) || !input.entries.length || input.entries.length > 64) throw new Error(`${PROJECT_MANIFEST_FILE}.entries must contain 1–64 registered entries.`);
  const ids = new Set<string>();
  for (const raw of input.entries) {
    const entry = record(raw, "entries");
    if (!isProjectEntryId(entry.entryId)) throw new Error("entries.entryId must be an identifier and cannot use a reserved artifact or filesystem name.");
    if (ids.has(entry.entryId)) throw new Error("entries contains duplicate entryId values.");
    ids.add(entry.entryId);
    const root = normalizeEntryPath(entry.root, "entries.root", true);
    if (root !== "." && Object.keys(entry).some(key => !["entryId", "root"].includes(key))) throw new Error("Child entry registrations contain only entryId and root; declare entry settings in the child's steamharness.json.");
    if (root === "." && entry.entry === undefined && entry.type !== "kanban") throw new Error("Root entries must declare their executable entry inline.");
  }
  if (typeof input.defaultEntry !== "string" || !ids.has(input.defaultEntry)) throw new Error(`${PROJECT_MANIFEST_FILE}.defaultEntry must identify a registered entry.`);
  parseProjectReleaseConfiguration(input.release, [...ids]);
  const dependencies = parseProjectDependencies(input);
  for (const [id, access] of Object.entries(dependencies.exports?.entries ?? {})) {
    const entry = (input.entries as ProjectEntry[]).find(item => item.entryId === id);
    // Child settings are only available once readProjectDeclaration loads their documents.
    if (entry && entry.root !== '.') continue;
    validateProjectExports({ entries: { [id]: access } }, entry ? [normalizeProjectEntry(entry)] : []);
  }
  return { ...input, ...dependencies };
}
export function projectEntryConfigRoots(value: unknown): string[] {
  const input = rootDocument(value);
  return [...new Set((input.entries as Array<{root:string}>).filter(entry => entry.root !== ".").map(entry => entry.root))];
}
/** The declaration path is also the write destination for entry-specific settings. */
export function projectEntryDeclarationPath(value: unknown, entryId: string): string {
  const input = rootDocument(value);
  const entry = selectProjectEntry(input as unknown as {entries:Array<{entryId:string;root:string}>;defaultEntry:string}, entryId);
  return entry.root === "." ? PROJECT_MANIFEST_FILE : `${entry.root}/${PROJECT_MANIFEST_FILE}`;
}
export async function readProjectDeclarationWithReader(value: unknown, load: (root: string) => Promise<unknown>): Promise<ProjectDeclaration> {
  const roots = projectEntryConfigRoots(value);
  const children = Object.fromEntries(await Promise.all(roots.map(async root => [root, await load(root)])));
  return readProjectDeclaration(value, children);
}
export function readProjectDeclaration(value: unknown, children: Record<string, unknown> = {}): ProjectDeclaration {
  const input = rootDocument(value);
  const entries = (input.entries as unknown[]).map((raw, index) => {
    const registration = record(raw, `entries[${index}]`);
    let entry = registration;
    if (registration.root !== ".") {
      const child = record(children[registration.root as string], `${registration.root}/${PROJECT_MANIFEST_FILE}`);
      if (Object.keys(child).some(key => !["type", "name", "entry", "configuration", "projectCard", "projectInfo", "folderContext", "schedulePresets", "webApp", "businessMethods"].includes(key))) throw new Error(`${registration.root}/${PROJECT_MANIFEST_FILE} contains unsupported fields; child entries cannot declare project identity or more entries.`);
      entry = { ...child, entryId: registration.entryId, root: registration.root };
    }
    return normalizeProjectEntry(entry, `entries[${index}]`);
  });
  validateBusinessTargets(entries);
  validateProjectExports(input.exports as ProjectDependencies['exports'],entries);
  const defaultType = selectProjectEntry({entries, defaultEntry: input.defaultEntry as string}).type;
  return { projectId: typeof input.id === "string" ? input.id.toLowerCase() : "", name: input.name as string, version: input.version as string, entries, defaultEntry: input.defaultEntry as string,
    ...(input.imports !== undefined && {imports:input.imports as ProjectDependencies['imports']}),
    ...(input.exports !== undefined && {exports:input.exports as ProjectDependencies['exports']}),
    ...(input.release === undefined ? {} : { release: parseProjectReleaseConfiguration(input.release, entries.map(entry => entry.entryId)) }),
    ...(input.description === undefined ? {} : {description: input.description as string}),
    ...(input.projectCard === undefined ? {} : {projectCard: validateProjectCardMetadata({...normalizeProjectCardMetadata(undefined, defaultType), ...record(input.projectCard, "projectCard")})}),
    ...(input.projectInfo === undefined ? {} : {projectInfo: normalizeProjectInfo(input.projectInfo)}) };
}

/** Parse and validate the authored project declaration. */
export function readProjectManifest(value: unknown, children: Record<string, unknown> = {}): ProjectManifest {
  return readProjectDeclaration(value, children);
}

export function normalizeProjectEntry(value: unknown, field = "entry"): ProjectEntry {
  const item = record(value, field);
  if (Object.keys(item).some((key) => !["entryId", "type", "name", "projectCard", "projectInfo", "root", "entry", "configuration", "folderContext", "schedulePresets", "webApp", "businessMethods"].includes(key))) throw new Error(`${field} contains unsupported fields.`);
  if (!isProjectEntryId(item.entryId)) throw new Error(`${field}.entryId must be an identifier and cannot use a reserved artifact or filesystem name.`);
  if (!isProjectKind(item.type)) throw new Error(`${field}.type must be workflow, bot, or kanban.`);
  if (typeof item.name !== "string" || !item.name.trim() || item.name.length > 256) throw new Error(`${field}.name is required.`);
  const projectCard = item.projectCard === undefined ? undefined : validateProjectCardMetadata({
    ...normalizeProjectCardMetadata(undefined, item.type),
    ...record(item.projectCard, `${field}.projectCard`),
  });
  const root = normalizeEntryPath(item.root, `${field}.root`, true);
  const buildDirectory = projectEntryBuildDirectory({ root, entryId: item.entryId });
  const entry = normalizeEntryPath(item.entry ?? (item.type === "kanban" ? `${buildDirectory}/index.html` : undefined), `${field}.entry`);
  const filename = projectEntryFilePath({ root, entry, type: item.type });
  if (filename.split("/")[0]?.toLowerCase() === "dist" && !filename.startsWith(buildDirectory + "/")) throw new Error(`${field}.entry must use ${buildDirectory}/ within the reserved artifact directory.`);
  if (item.type === "kanban" ? !/\.html$/i.test(entry) : !/\.[cm]?[jt]sx?$/i.test(entry)) throw new Error(`${field}.entry must be ${item.type === "kanban" ? "an HTML artifact" : "an executable module"}.`);
  const configuration = item.configuration === undefined ? undefined : normalizeEntryPath(item.configuration, `${field}.configuration`);
  if (item.folderContext !== undefined && (item.type !== "bot" || typeof item.folderContext !== "boolean")) throw new Error(`${field}.folderContext must be a boolean on a Bot entry.`);
  if (item.schedulePresets !== undefined && !Array.isArray(item.schedulePresets)) throw new Error(`${field}.schedulePresets must be an array.`);
  const webApp = item.webApp === undefined ? undefined : normalizeProjectWebApp(item.webApp);
  if (webApp && item.type !== "kanban") throw new Error("webApp requires a Kanban entry.");
  const businessMethods = item.businessMethods === undefined ? undefined : parseBusinessMethods(item.businessMethods);
  if (businessMethods && item.type !== 'kanban') throw new Error('businessMethods requires a Kanban entry.');
  return { ...(businessMethods && { businessMethods }), ...(webApp ? { webApp } : {}), entryId: item.entryId, type: item.type, name: item.name.trim(), root, entry, ...(projectCard === undefined ? {} : { projectCard }), ...(item.projectInfo === undefined ? {} : { projectInfo: normalizeProjectInfo(item.projectInfo) }), ...(configuration === undefined ? {} : { configuration }), ...(item.folderContext === undefined ? {} : { folderContext: item.folderContext }), ...(item.schedulePresets === undefined ? {} : { schedulePresets: item.schedulePresets as unknown[] }) };
}

function parseBusinessMethods(value: unknown): KanbanBusinessMethods {
  const methods = Object.entries(record(value, 'businessMethods'));
  if (methods.length > 64) throw new Error('A Kanban can declare up to 64 businessMethods.');
  return Object.fromEntries(methods.map(([name, raw]) => {
    const target = record(raw, `businessMethods.${name}`);
    if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(name) || !isProjectEntryId(target.entryId)
      || typeof target.entrypointId !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,99}$/.test(target.entrypointId)
      || Object.keys(target).some(key => !['entryId', 'entrypointId'].includes(key))) throw new Error(`Invalid businessMethods.${name} mapping.`);
    return [name, { entryId: target.entryId, entrypointId: target.entrypointId }];
  }));
}

export function validateBusinessTargets(entries: readonly ProjectEntry[]): void {
  for (const board of entries) for (const [method, target] of Object.entries(board.businessMethods ?? {})) {
    if (!entries.some(entry => entry.entryId === target.entryId && entry.type === 'workflow')) {
      throw new Error(`${board.entryId}.businessMethods.${method} requires a registered Workflow: ${target.entryId}.`);
    }
  }
}

export function selectProjectEntry<T extends { entryId: string }>(manifest: { entries: T[]; defaultEntry: string }, entryId = manifest.defaultEntry): T {
  const entry = manifest.entries.find((item) => item.entryId === entryId);
  if (!entry) throw new Error(`Unknown project entry "${entryId}".`);
  return entry;
}
export function projectEntryKey(projectId: string, entryId: string): string {
  if (!PROJECT_UUID_PATTERN.test(projectId) || !isProjectEntryId(entryId)) throw new Error("Invalid project or entry identity.");
  return `${projectId.toLowerCase()}:${entryId}`;
}
export function projectManifestTypes(manifest: Pick<ProjectManifest, "entries">): ProjectKind[] {
  return [...new Set(manifest.entries.map((entry) => entry.type))];
}
export function projectManifestForDistribution<T extends Record<string, unknown>>(document: T): T {
  if (typeof document.id !== "string" || !PROJECT_UUID_PATTERN.test(document.id)) throw new Error(`${PROJECT_MANIFEST_FILE}.id must be the aggregate project's UUID.`);
  rootDocument(document);
  return structuredClone(document);
}
function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object.`);
  return value as Record<string, unknown>;
}

export function normalizeProjectWebApp(value: unknown): ProjectWebApp {
  const item = record(value, "webApp");
  if (Object.keys(item).some(key => !["service", "permissions"].includes(key)) ||
      typeof item.service !== "string" || !/^[a-z][a-z0-9.-]{0,99}$/.test(item.service)) throw new Error("Invalid Web application service.");
  if (item.permissions !== undefined && (!Array.isArray(item.permissions) || item.permissions.some(value => value !== "microphone") || new Set(item.permissions).size !== item.permissions.length)) throw new Error("Invalid Web application permissions.");
  return { service: item.service, ...(item.permissions === undefined ? {} : { permissions: item.permissions as ("microphone")[] }) };
}
