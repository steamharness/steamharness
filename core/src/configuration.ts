import { readProjectReleaseSync, readReleaseStructureSync } from "@steamharness/project-manifest/release-node";
import { projectEntrySources } from "./project-sources";
import { localEntryDirectory, prepareLocalDirectory, resolveProjectDeclarationEntrySync } from "@steamharness/project-manifest/node";
import { executionAccountDirectory } from './local-storage-account';
import { projectEntryKey } from "@steamharness/project-manifest";
import {isDeepStrictEqual} from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { sqliteFilename } from '@steamharness/project-manifest/filesystem';
import path from "node:path";
import { existsSync, readFileSync, readdirSync, realpathSync, renameSync, statSync } from "node:fs";
import ts from "typescript";
import { getUserSettings, type UserSettings } from "./user-settings";
import { setTimeout as delay } from "node:timers/promises";
import {resolveProjectConfigurationAccess,type ConfigurationConnection} from './configuration-access';
import { BOT_MEMORY_CONFIGURATION_KEY, botMemoryConfigurationField } from "./agent/memory-configuration";
import { findBotMemoryDefinition } from "./agent/memory-source";
export {resolveProjectConfigurationAccess} from './configuration-access';
import {
  applyConfigurationAction, configurationSnapshot, configurationAgentModelPolicy, exportConfigurations, parseAgentModelPolicy, parseConfigurationDefinition, readConfigurationState,
  bindConfigurationTemplate, configurationCapability, parseConfigurationTemplate, configurationTemplatePath, CONFIGURATION_TEMPLATE_FILE, type ProjectConfigurationTemplate,
  PROJECT_CONFIGURATION_FILE, ProjectConfigurationError, validateConfigurationAction, isConfigurationValue, AGENT_MODELS_CONFIGURATION_FIELD, AGENT_MODELS_CONFIGURATION_KEY,
  bindConfigurationProfiles,configurationAccessView,validateConfigurationSnapshotAccess,type ConfigurationAccess,type ConfigurationProfilePolicy,
  type AgentModelPolicy, type ProjectConfigurationDefinition, type ProjectConfigurationField, type ConfigurationValue, type ConfigurationValues, type ProjectConfigurationAction, type ProjectConfigurationSnapshot, type ProjectConfigurationState,
} from "@steamharness/project-configuration";
export * from "@steamharness/project-configuration";

const scope = new AsyncLocalStorage<ProjectConfigurationSnapshot>();
const directoryScope = new AsyncLocalStorage<{ directory: string; entryId?: string }>();
export function getConfig<T extends ConfigurationValue = ConfigurationValue>(key: string): T | undefined {
  const values = scope.getStore()?.values;
  return values && Object.hasOwn(values, key) ? values[key] as T : undefined;
}
export function getProjectConfiguration(): ProjectConfigurationSnapshot | undefined { return scope.getStore(); }
export function withProjectConfiguration<T>(snapshot: ProjectConfigurationSnapshot, run: () => T, projectDir?:string, entryId?:string): T {
  const value = structuredClone(snapshot);
  const freeze = (item: unknown): void => { if (item && typeof item === "object") { Object.values(item).forEach(freeze); Object.freeze(item); } };
  freeze(value); return scope.run(value,()=>projectDir?directoryScope.run({ directory: projectDir, entryId },run):run());
}
export function currentConfigurationValues(): ConfigurationValues { return scope.getStore()?.values ?? {}; }

/** Static discovery only: opening configuration never imports or executes project code. */
export function projectUsesConfiguredAgentModels(projectDir: string, entryFile?: string, aggregateDir = projectDir): boolean {
  return discoverProjectAgentModels(projectDir, undefined, entryFile, "found", aggregateDir);
}

/** Compiler metadata preserves model ownership when local identifiers are minified. */
export function inspectProjectAgentModelUsage(projectDir: string, entryFile: string, aggregateDir = projectDir): { found: boolean; projectModels: boolean } {
  return { found: discoverProjectAgentModels(projectDir, undefined, entryFile, "found", aggregateDir), projectModels: discoverProjectAgentModels(projectDir, undefined, entryFile, "projectModels", aggregateDir) };
}

type AgentModelSourceCache = Map<string, { stamp: string; found: boolean; projectModels: boolean; botMemoryDisabled: boolean; llmBot: boolean }>;
function discoverProjectAgentModels(projectDir: string, cache?: AgentModelSourceCache, entryFile?: string, mode: "found" | "projectModels" | "botMemoryDisabled" | "llmBot" = "found", aggregateDir = projectDir): boolean {
  // Kanban HTML is an artifact outside its source root, never executable Agent source.
  if (entryFile && /\.html$/i.test(entryFile)) return false;
  const release = readProjectReleaseSync(aggregateDir);
  if (release) {
    const entry = release.entries.find(item => path.resolve(aggregateDir, item.root, item.entry) === path.resolve(entryFile ?? ""));
    if (!entry) throw new Error("Agent model metadata requires a registered release entry.");
    // New releases carry the memory default in their separate configuration file.
    // Releases predating project memory use the default-on switch.
    if (mode === "botMemoryDisabled") return false;
    const report = readReleaseStructureSync(aggregateDir, entry.entryId);
    if (mode === "llmBot") return report?.report.conversation?.engine === "llm";
    return report?.agentModels?.[mode] === true;
  }
  const entrySources = entryFile ? projectEntrySources(projectDir, entryFile) : undefined;
  const memoryDefinition = entryFile && entrySources ? findBotMemoryDefinition(entryFile, entrySources) : undefined;
  const skipped = new Set(["node_modules", "vendor", "dist", "out", "build", "test", "tests", "__tests__", "fixtures"]);
  const scan = (directory: string): boolean => {
    if (!existsSync(directory)) return false;
    for (const entry of entrySources ? entrySources.map(file => ({ name: path.relative(directory, file), isDirectory: () => false, isFile: () => true })) : readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || skipped.has(entry.name.toLowerCase())) continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) { if (scan(file)) return true; continue; }
      if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name) || /(?:\.d|\.test|\.spec)\.[cm]?[jt]sx?$/.test(entry.name)) continue;
      const info = statSync(file);
      if (info.size > 1024 * 1024) continue;
      const stamp = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}:${memoryDefinition?.file ?? ""}:${memoryDefinition?.start ?? ""}`;
      const previous = cache?.get(file);
      if (previous?.stamp === stamp) { if (previous[mode]) return true; continue; }
      const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
      const factories = new Set(["createAgentNode", "defineBot", "createAgentProjectParamResolver"]);
      const imports = new Map<string, string>(), namespaces = new Set(["steamharness"]);
      for (const statement of source.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !["steamharness", "steamharness/agent"].includes(statement.moduleSpecifier.text) || statement.importClause?.isTypeOnly) continue;
        const clause = statement.importClause;
        if (clause?.name) namespaces.add(clause.name.text);
        if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) namespaces.add(clause.namedBindings.name.text);
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const binding of clause.namedBindings.elements) {
          if (!binding.isTypeOnly && factories.has(binding.propertyName?.text ?? binding.name.text)) imports.set(binding.name.text, binding.propertyName?.text ?? binding.name.text);
        }
      }
      // Resolve local constants without evaluating project code. Unknown options
      // may select project models, so keep that configuration available.
      const constants = new Map<ts.Node, Map<string, ts.Expression | undefined>>();
      const lexicalScope = (node: ts.Node, functionScoped = false): ts.Node => {
        while (!ts.isSourceFile(node) && !ts.isFunctionLike(node) && !ts.isClassLike(node) && !ts.isClassStaticBlockDeclaration(node) && (functionScoped ||
          !ts.isBlock(node) && !ts.isCaseBlock(node) && !ts.isCatchClause(node) &&
          !ts.isForStatement(node) && !ts.isForInStatement(node) && !ts.isForOfStatement(node))) node = node.parent;
        return node;
      };
      const bind = (scope: ts.Node, name: ts.BindingName, value?: ts.Expression): void => {
        let declarations = constants.get(scope);
        if (!declarations) constants.set(scope, declarations = new Map());
        if (ts.isIdentifier(name)) declarations.set(name.text, value);
        else for (const element of name.elements) if (ts.isBindingElement(element)) bind(scope, element.name);
      };
      const collect = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node)) {
          const list = ts.isVariableDeclarationList(node.parent) ? node.parent : undefined;
          bind(lexicalScope(node.parent, !!list && !(list.flags & ts.NodeFlags.BlockScoped)), node.name,
            list && (list.flags & ts.NodeFlags.Const) ? node.initializer : undefined);
        }
        if (ts.isParameter(node)) bind(lexicalScope(node.parent), node.name);
        if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) bind(lexicalScope(node.parent), node.name);
        if ((ts.isFunctionExpression(node) || ts.isClassExpression(node)) && node.name) bind(node, node.name);
        ts.forEachChild(node, collect);
      };
      collect(source);
      const unwrap = (value: ts.Expression, seen = new Set<ts.Node>()): ts.Expression => {
        if (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isTypeAssertionExpression(value) || ts.isNonNullExpression(value)) return unwrap(value.expression, seen);
        if (ts.isIdentifier(value)) for (let owner: ts.Node | undefined = value.parent; owner; owner = owner.parent) {
          const declarations = constants.get(owner);
          if (!declarations?.has(value.text)) continue;
          const initializer = declarations.get(value.text);
          return initializer && !seen.has(initializer) ? unwrap(initializer, new Set([...seen, initializer])) : value;
        }
        return value;
      };
      const modelSource = (argument?: ts.Expression, seen = new Set<ts.Node>()): "user-settings" | "project" | "unknown" | undefined => {
        if (!argument) return undefined;
        const value = unwrap(argument);
        if (ts.isIdentifier(value) && value.text === "undefined") return undefined;
        if (!ts.isObjectLiteralExpression(value) || seen.has(value)) return "unknown";
        const visited = new Set([...seen, value]);
        let selected: ReturnType<typeof modelSource>;
        for (const property of value.properties) {
          if (ts.isSpreadAssignment(property)) { selected = modelSource(property.expression, visited) ?? selected; continue; }
          const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : undefined;
          if (name !== "modelSource") continue;
          const expression = ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
          const mode = expression && unwrap(expression);
          selected = mode && ts.isStringLiteral(mode) && (mode.text === "user-settings" || mode.text === "project") ? mode.text : "unknown";
        }
        return selected;
      };
      let found = false, projectModels = false, botMemoryDisabled = false, llmBot = false;
      const property = (object: ts.Expression | undefined, name: string): ts.Expression | undefined => {
        if (!object || !ts.isObjectLiteralExpression(object)) return;
        const field = [...object.properties].reverse().find(item => item.name && (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name)) && item.name.text === name);
        return field && ts.isPropertyAssignment(field) ? unwrap(field.initializer) : field && ts.isShorthandPropertyAssignment(field) ? unwrap(field.name) : undefined;
      };
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const expression = node.expression;
          if (ts.isIdentifier(expression) && imports.has(expression.text) ||
            ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression) && namespaces.has(expression.expression.text) && factories.has(expression.name.text)) {
            found = true;
            const isBot = ts.isPropertyAccessExpression(expression) ? expression.name.text === "defineBot" : ts.isIdentifier(expression) && imports.get(expression.text) === "defineBot";
            const argument = node.arguments[0] && unwrap(node.arguments[0]);
            const engine = property(argument, "engine");
            const isLLM = engine && ts.isStringLiteralLike(engine) && engine.text === "llm";
            if (isBot && (!memoryDefinition || memoryDefinition.file === file && memoryDefinition.start === node.getStart(source))) {
              llmBot ||= isLLM === true;
              const memory = property(argument, "memory");
              botMemoryDisabled ||= property(memory, "enabled")?.kind === ts.SyntaxKind.FalseKeyword;
            }
            const mode = modelSource(isBot ? property(argument, isLLM ? "llm" : "agent") : node.arguments[0]);
            projectModels ||= mode === "project" || mode === "unknown";
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source); cache?.set(file, { stamp, found, projectModels, botMemoryDisabled, llmBot }); if ({ found, projectModels, botMemoryDisabled, llmBot }[mode]) return true;
    }
    return false;
  };
  return scan(projectDir);
}

function usesOnlyUserAgentModels(projectDir: string, entryFile?: string, cache?: AgentModelSourceCache, settings = getUserSettings(), aggregateDir = projectDir): boolean {
  return settings.agent.models !== undefined && discoverProjectAgentModels(projectDir, cache, entryFile, "found", aggregateDir)
    && !discoverProjectAgentModels(projectDir, cache, entryFile, "projectModels", aggregateDir);
}

function addAgentConfigurationFields(definition: ProjectConfigurationDefinition, projectDir: string, entryFile?: string, cache?: AgentModelSourceCache, aggregateDir = projectDir, bot = false) {
  if (bot && discoverProjectAgentModels(projectDir, cache, entryFile, "llmBot", aggregateDir)) {
    definition.fields = definition.fields.filter(field => field.name !== BOT_MEMORY_CONFIGURATION_KEY);
  } else if (bot) {
    const field = definition.fields.find(field => field.name === BOT_MEMORY_CONFIGURATION_KEY);
    if (field && field.type !== "boolean") throw new ProjectConfigurationError("Bot memory configuration must be a boolean field.");
    if (!field) definition.fields.push(botMemoryConfigurationField(!discoverProjectAgentModels(projectDir, cache, entryFile, "botMemoryDisabled", aggregateDir)));
    else if (field.defaultValue === undefined) field.defaultValue = !discoverProjectAgentModels(projectDir, cache, entryFile, "botMemoryDisabled", aggregateDir);
  }
  if (!discoverProjectAgentModels(projectDir, cache, entryFile, "found", aggregateDir)) return;
  if (!definition.fields.some(field => field.name === AGENT_MODELS_CONFIGURATION_KEY)) definition.fields.unshift({ ...structuredClone(AGENT_MODELS_CONFIGURATION_FIELD), ...definition.agentModelPolicy });
}

/** Host presentation only: keep saved project models intact for standalone CLI use. */
function withoutProjectAgentModels(state: ProjectConfigurationState): ProjectConfigurationState {
  if (state.fields.some(field => field.control === "agent-model")) return state;
  const fields = (items: ProjectConfigurationField[]) => items.filter(field => field.name !== AGENT_MODELS_CONFIGURATION_KEY);
  const values = (items: ConfigurationValues) => {
    const { [AGENT_MODELS_CONFIGURATION_KEY]: _ignored, ...remaining } = items;
    return remaining;
  };
  const profiles = (policy: ConfigurationProfilePolicy) => ({ ...policy, profiles: policy.profiles.map(profile => ({ ...profile, fixedValues: values(profile.fixedValues) })) });
  return { ...state, fields: fields(state.fields), customFields: fields(state.customFields),
    configurations: state.configurations.map(configuration => ({ ...configuration, values: values(configuration.values) })),
    ...(state.profilePolicy ? { profilePolicy: profiles(state.profilePolicy) } : {}),
    ...(state.conflicts ? { conflicts: state.conflicts.filter(conflict => conflict.key !== AGENT_MODELS_CONFIGURATION_KEY) } : {}),
    ...(state.shadowedCustomFields ? { shadowedCustomFields: fields(state.shadowedCustomFields) } : {}),
    ...(state.template ? { template: { ...state.template, fields: fields(state.template.fields),
      configurations: state.template.configurations.map(configuration => ({ ...configuration, values: values(configuration.values) })),
      ...(state.template.profilePolicy ? { profilePolicy: profiles(state.template.profilePolicy) } : {}) } } : {}) };
}

export function readProjectConfigurationDefinition(projectDir: string, entryId?: string, options: {
  /** Authoring overrides, relative to the registered entry root. Project code is never executed. */
  sourceEntry?: string; configurationFile?: string;
} = {}) {
  const resolved = resolveProjectDeclarationEntrySync(projectDir, entryId);
  projectDir = resolved.rootDir;
  const override = (file: string) => {
    const target = path.resolve(projectDir, file), relative = path.relative(realpathSync(projectDir), existsSync(target) ? realpathSync(target) : target);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Configuration inspection overrides must stay inside their registered root.");
    return target;
  };
  const file = options.configurationFile === undefined ? resolved.configurationPath : override(options.configurationFile);
  const modulePath = options.sourceEntry === undefined ? resolved.modulePath : override(options.sourceEntry);
  const definition: ProjectConfigurationDefinition = file && existsSync(file) ? parseConfigurationDefinition(JSON.parse(readFileSync(file, "utf8"))) : { version: 1, fields: [] };
  addAgentConfigurationFields(definition, projectDir, modulePath, undefined, resolved.projectDir, resolved.registration.type === "bot");
  if (usesOnlyUserAgentModels(projectDir, modulePath, undefined, getUserSettings(), resolved.projectDir) && !definition.fields.some(field => field.control === "agent-model")) {
    definition.agentModelPolicy = configurationAgentModelPolicy(definition);
    definition.fields = definition.fields.filter(field => field.name !== AGENT_MODELS_CONFIGURATION_KEY);
  }
  return definition;
}

/** Shared by application ID across Studio, CLI Web, CLI and local SDK execution. Values never enter project source. */
export interface LocalProjectConfigurationOptions {
  entryId?: string; entryFile?: string; templateFile?: string; identity?: string; configurationFile?: string; accessProjectDir?: string;
  rootDir?: string; storageKey?: string; template?: ProjectConfigurationTemplate | null;
  fields?: ProjectConfigurationField[]; agentModelPolicy?: AgentModelPolicy; templateCacheDir?: string;
  profilePolicy?: ConfigurationProfilePolicy;
  /** Trusted host injection. These options are never taken from RPC action payloads. */
  access?: ConfigurationAccess;
  connection?:()=>ConfigurationConnection|null;
  userSettings?: () => UserSettings | undefined;
}
export async function createLocalProjectConfigurationStore(projectDir: string, options: LocalProjectConfigurationOptions = {}) {
  const resolved = resolveProjectDeclarationEntrySync(projectDir, options.entryId);
  const rootDir = options.rootDir ?? prepareLocalDirectory(path.join(localEntryDirectory(executionAccountDirectory(), resolved.manifest.projectId, resolved.registration.entryId), 'configurations'));
  return createLocalEntryConfigurationStore(resolved.rootDir, { ...options, rootDir, bot: resolved.registration.type === "bot", entryId: resolved.registration.entryId, entryFile: resolved.modulePath, templateFile: path.join(resolved.projectDir, configurationTemplatePath(resolved.registration.entryId)), identity: projectEntryKey(resolved.manifest.projectId, resolved.registration.entryId), configurationFile: resolved.configurationPath, accessProjectDir: resolved.projectDir });
}
async function createLocalEntryConfigurationStore(projectDir: string, options: LocalProjectConfigurationOptions & { bot?: boolean } = {}) {
  const directory=await realpath(projectDir);
  if (!options.identity || !options.entryId) throw new Error("A registered project entry is required.");
  const agentModelSources: AgentModelSourceCache = new Map();
  const target=async(fresh:boolean)=>{
    let definition: Pick<ProjectConfigurationDefinition,'profilePolicy'> = options;
    if(options.fields===undefined){
      try { definition=parseConfigurationDefinition(JSON.parse(await readFile(options.configurationFile ?? path.join(directory,".no-entry-configuration"),'utf8'))); }
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;definition={};}
    }
    let template=options.template;
    if(template===undefined){try{template=parseConfigurationTemplate(JSON.parse(await readFile(options.templateFile ?? path.join(directory, configurationTemplatePath(options.entryId!)),'utf8')));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}}
    const profilePolicy=template?.profilePolicy??definition.profilePolicy;
    const access=profilePolicy?(options.access??await resolveProjectConfigurationAccess(options.accessProjectDir ?? directory,options.connection?.(),fresh)):undefined;
    const storageKey=profilePolicy&&options.storageKey===undefined?JSON.stringify([options.identity!,access!.subject]):options.storageKey;
    return createProjectConfigurationStoreForIdentity(directory,{...options,storageKey,profilePolicy,access},agentModelSources,options.storageKey===undefined);
  };
  return {
    read:async(fresh=false)=>(await target(fresh)).read(),
    dispatch:async(call:ProjectConfigurationAction)=>(await target(true)).dispatch(call),
    snapshot:async(input:{id?:string;runId?:string;required?:boolean;configuration?:ProjectConfigurationSnapshot;refreshAccess?:boolean;requireExisting?:boolean}={})=>(await target(input.refreshAccess!==false)).snapshot(input),
  };
}

/** Rechecked before a restricted tool executes; a saved run is not an authorization grant. */
export async function assertProjectConfigurationAccess(projectDir:string,configuration=getProjectConfiguration(),entryId=directoryScope.getStore()?.entryId):Promise<void>{
  if(configuration?.profilePolicyVersion!==undefined) {
    const state=await (await createLocalProjectConfigurationStore(projectDir, { entryId })).read(true);
    const capability=state.capabilities;
    // The run boundary has verified frozen template values. Tool boundaries
    // recheck current authority without replacing those values after an upgrade.
    validateConfigurationSnapshotAccess({...state,template:undefined},configuration,capability?{subject:capability.subject,role:capability.role,online:capability.online}:undefined);
  }
}
export async function assertCurrentProjectConfigurationAccess():Promise<void>{
  const snapshot=getProjectConfiguration();
  if(snapshot?.profilePolicyVersion===undefined)return;
  const directory=directoryScope.getStore();
  if(!directory)throw new ProjectConfigurationError('A restricted run requires a verified project directory.','CONFIGURATION_FORBIDDEN');
  await assertProjectConfigurationAccess(directory.directory,snapshot,directory.entryId);
}

async function createProjectConfigurationStoreForIdentity(projectDir: string, options: LocalProjectConfigurationOptions & { bot?: boolean } = {}, agentModelSources:AgentModelSourceCache=new Map(), local=options.storageKey===undefined) {
  const directory = await realpath(projectDir);
  const root = options.rootDir!;
  const key = createHash("sha256").update(options.storageKey ?? options.identity!).digest("hex");
  const filename = path.join(root, `${key}.json`), lock = `${filename}.lock.sqlite`;

  // Run snapshots use the same project and entry identity as configuration profiles.
  const runKey = key;
  const settingsModelsOnly = () => usesOnlyUserAgentModels(directory, options.entryFile, agentModelSources, options.userSettings?.() ?? getUserSettings(), options.accessProjectDir ?? directory);
  const view = (state: ProjectConfigurationState) => settingsModelsOnly() ? withoutProjectAgentModels(state) : state;
  const snapshotView = (snapshot: ProjectConfigurationSnapshot, state: ProjectConfigurationState): ProjectConfigurationSnapshot => {
    if (!settingsModelsOnly() || state.fields.some(field => field.control === "agent-model")) return snapshot;
    const { [AGENT_MODELS_CONFIGURATION_KEY]: _ignored, ...values } = snapshot.values;
    return { ...snapshot, values };
  };
  const validateSnapshot = (state: ProjectConfigurationState, snapshot: ProjectConfigurationSnapshot) => validateConfigurationSnapshotAccess(view(state), snapshotView(snapshot, state), options.access);
  const declared = async () => {
    let definition: ProjectConfigurationDefinition = {version:1,fields:[]};
    try { definition = parseConfigurationDefinition(JSON.parse(await readFile(options.configurationFile ?? path.join(directory, ".no-entry-configuration"), "utf8"))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    addAgentConfigurationFields(definition, directory, options.entryFile, agentModelSources, options.accessProjectDir ?? directory, options.bot);
    return definition;
  };
  const verifiedTemplate = async (value: ProjectConfigurationTemplate): Promise<boolean> => {
    try { return isDeepStrictEqual(JSON.parse(await readFile(configurationTemplateCachePath(value,options.templateCacheDir), "utf8")),value); }
    catch(error) { if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error; }
  };
  const readState = async (restoring = false) => {
    let stored: unknown;
    try { stored = JSON.parse(await readFile(filename, "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    let template = options.template;
    if (template === undefined && local) {
      let source: string | undefined;
      try { source = await readFile(options.templateFile ?? path.join(directory, configurationTemplatePath(options.entryId!)), "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (source === undefined) {
        // Once bound, removing source metadata cannot turn an installed project into an author.
        template = (stored as ProjectConfigurationState | undefined)?.template;
      } else {
        const candidate = parseConfigurationTemplate(JSON.parse(source));
        if (candidate.entryId !== options.entryId || candidate.projectId !== options.identity?.split(':')[0]) throw new ProjectConfigurationError("Configuration template belongs to another project or entry.");
        if(await verifiedTemplate(candidate))template=candidate;
        else {
          // Waiting runs may keep the last verified version while a new source
          // download is incomplete. New reads and writes still require it.
          const previous=(stored as ProjectConfigurationState|undefined)?.template;
          if(!restoring||!previous||!await verifiedTemplate(previous))throw new ProjectConfigurationError("Download this configuration version online before using it offline.");
          template=parseConfigurationTemplate(previous);
        }
      }
    }
    if(options.template===null && stored) delete (stored as ProjectConfigurationState).template;
    const definition = options.fields === undefined ? await declared() : {fields:options.fields,agentModelPolicy:options.agentModelPolicy};
    const policy = configurationAgentModelPolicy(definition,template??{fields:[]});
    let state = readConfigurationState(stored, template?.fields ?? definition.fields, () => `default-${key.slice(0, 24)}`,policy);
    if (template) {
      // Keep verified template bytes intact when adding a new host-owned field
      // to an older installation. Rebinding must preserve its saved overrides.
      const memory = options.bot && !template.fields.some(field => field.name === BOT_MEMORY_CONFIGURATION_KEY)
        ? definition.fields.find(field => field.name === BOT_MEMORY_CONFIGURATION_KEY) : undefined;
      const memoryValues = new Map(state.configurations.map(profile => [profile.id, profile.values[BOT_MEMORY_CONFIGURATION_KEY]]));
      state = bindConfigurationTemplate(state, template);
      if (memory) {
        state.fields = [...state.fields.filter(field => field.name !== memory.name), memory];
        state.customFields = state.customFields.filter(field => field.name !== memory.name);
        for (const profile of state.configurations) {
          const value = memoryValues.get(profile.id);
          if (value !== undefined && typeof value !== "boolean") throw new ProjectConfigurationError("Bot memory configuration must be a boolean.");
          profile.values[memory.name] = value ?? memory.defaultValue!;
        }
      }
    }
    if(options.profilePolicy)state=bindConfigurationProfiles(state,options.profilePolicy);
    // Views and snapshots enforce the current role while preserving the saved selection.
    const changed = !isDeepStrictEqual(stored, state);
    if (stored && changed && state.revision === (stored as ProjectConfigurationState).revision) state.revision++;
    return { state, changed };
  };
  const loadLocked = async (restoring = false) => {
    const { state, changed } = await readState(restoring);
    if (changed) await atomic(filename, state);
    return state;
  };
  const atomic = async (target: string, value: unknown, creationLock?: string): Promise<boolean> => {
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
      if (creationLock) {
        // Run snapshots are write-once. Only serialize the existence check and
        // rename so a slow checkpoint in another process cannot delay readers.
        return await exclusive(() => {
          if (statSync(target, { throwIfNoEntry: false })) return false;
          renameSync(temporary, target);
          return true;
        }, creationLock);
      }
      await rename(temporary, target);
      return true;
    } finally { await rm(temporary, { force: true }); }
  };
  const exclusive = async <T>(run: () => T | Promise<T>, guardPath = lock): Promise<T> => {
    await mkdir(path.dirname(guardPath), { recursive: true, mode: 0o700 });
    // SQLite releases this cross-process guard on crash; stale PID-file recovery cannot remove a new owner's lock.
    // SQLite opens files outside Node's fs layer, so long Windows paths need an explicit prefix.
    const guard = new DatabaseSync(sqliteFilename(guardPath));
    const started = Date.now();
    try {
      guard.exec("PRAGMA busy_timeout = 0");
      while (true) {
        try { guard.exec("BEGIN IMMEDIATE"); break; }
        catch (error) {
          if (![5, 6].includes((error as { errcode: number }).errcode)) throw error;
          if (Date.now() - started > 10_000) throw new ProjectConfigurationError("Configuration is busy. Try again.", "CONFIGURATION_BUSY");
          await delay(25);
        }
      }
      try { return await run(); } finally { guard.exec("ROLLBACK"); }
    } finally { guard.close(); }
  };
  const capabilities = (state: ProjectConfigurationState): ProjectConfigurationState => ({...configurationAccessView(state,options.access),fieldCapabilities:Object.fromEntries(state.fields.map(field=>[field.name,{...configurationCapability(state,field),paths:Object.fromEntries(Object.keys(field.paths??{}).map(pointer=>[pointer,configurationCapability(state,field,pointer)]))}]))});
  const loadForRead = async (restoring = false) => {
    // Atomic rename gives readers a complete version. Initialization and migrations
    // must re-read under the writer guard in case another process saved first.
    const { state, changed } = await readState(restoring);
    return changed ? exclusive(() => loadLocked(restoring)) : state;
  };
  const readRunSnapshot = async (runFile: string) => {
    let source: string;
    try { source = await readFile(runFile, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const persisted = JSON.parse(source);
    const wrapped = persisted && typeof persisted === "object" && !Array.isArray(persisted) && Object.hasOwn(persisted, "snapshot");
    const saved = parseSnapshot(wrapped ? persisted.snapshot : persisted);
    let state = await loadForRead(true);
    if (wrapped) {
      // Keep the verified template values, but recheck access and model policy.
      const template = parseConfigurationTemplate(persisted.template);
      const trusted = isDeepStrictEqual(template, state.template) || await verifiedTemplate(template);
      if (!trusted || template.projectId !== state.template?.projectId || template.entryId !== options.entryId
        || !template.configurations.some(profile => profile.id === persisted.templateId)) {
        throw new ProjectConfigurationError("Invalid run configuration snapshot.");
      }
      state = { ...state, template, fields: template.fields, configurations: state.configurations.map(profile =>
        profile.id === saved.id ? { ...profile, templateId: persisted.templateId } : profile) };
    }
    return validateSnapshot(state, saved);
  };
  const read = async () => capabilities(view(await loadForRead()));
  return {
    read,
    async dispatch(call: ProjectConfigurationAction) {
      validateConfigurationAction(call);
      if (call.action.startsWith('publication.')) throw new ProjectConfigurationError("Official configuration publication requires an online connection.", "CONFIGURATION_ONLINE_REQUIRED");
      if (call.action === "get") return read();
      if (call.action === "export") return exportConfigurations(await read(), call.id,options.access);
      return exclusive(async () => {
        const next = applyConfigurationAction(await loadLocked(), call, randomUUID,undefined,options.access);
        await atomic(filename, next); return capabilities(view(next));
      });
    },
    async snapshot(snapshotOptions: { id?: string; runId?: string; required?: boolean; configuration?: ProjectConfigurationSnapshot; requireExisting?:boolean } = {}): Promise<ProjectConfigurationSnapshot> {
      const provided = snapshotOptions.configuration === undefined ? undefined : structuredClone(parseSnapshot(snapshotOptions.configuration));
      const runFile = snapshotOptions.runId ? path.join(root, "snapshots", runKey, `${createHash("sha256").update(snapshotOptions.runId).digest("hex")}.json`) : undefined;
      if (runFile) {
        const existing = await readRunSnapshot(runFile);
        if (existing) return existing;
        if (snapshotOptions.requireExisting && options.profilePolicy) throw new ProjectConfigurationError('This restricted run has no verified configuration snapshot. Start a new task.', 'CONFIGURATION_FORBIDDEN');
      }
      const state = await loadForRead();
      const accessible = configurationAccessView(view(state), options.access);
      if (snapshotOptions.id && state.profilePolicy && !accessible.configurations.some(profile => profile.id === snapshotOptions.id)) {
        throw new ProjectConfigurationError("This configuration is not available to this account.", "CONFIGURATION_FORBIDDEN");
      }
      const snapshot = validateSnapshot(state, provided ?? configurationSnapshot(accessible, snapshotOptions.id, snapshotOptions.required !== false));
      if (!runFile) return snapshot;
      const frozen = state.template ? { snapshot, template: state.template,
        templateId: state.configurations.find(profile => profile.id === snapshot.id)?.templateId ?? state.template.defaultConfigurationId } : snapshot;
      if (await atomic(runFile, frozen, path.join(path.dirname(runFile), "publish.lock.sqlite"))) return snapshot;
      const committed = await readRunSnapshot(runFile);
      if (!committed) throw new ProjectConfigurationError("Run configuration snapshot disappeared during creation.");
      return committed;
    },
  };
}

function parseSnapshot(value: unknown): ProjectConfigurationSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ProjectConfigurationError("Invalid run configuration snapshot.");
  const snapshot = value as ProjectConfigurationSnapshot;
  if (typeof snapshot.id !== "string" || typeof snapshot.name !== "string" || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 || !isConfigurationValue(snapshot.values) || !snapshot.values || typeof snapshot.values !== "object" || Array.isArray(snapshot.values)) throw new ProjectConfigurationError("Invalid run configuration snapshot.");
  if (snapshot.agentModelPolicy !== undefined) parseAgentModelPolicy(snapshot.agentModelPolicy);
  return snapshot;
}

function configurationTemplateCachePath(template: ProjectConfigurationTemplate,cacheDir = path.join(executionAccountDirectory(), 'configuration-templates')): string {
  return path.join(cacheDir, `${createHash('sha256').update(JSON.stringify(template)).digest('hex')}.json`);
}
/** Called only after an authenticated source download and its archive hash have been verified. */
export async function cacheVerifiedConfigurationTemplate(input: unknown, attachments: {id:string;bytes:Uint8Array}[] = [], options:{cacheDir?:string} = {}): Promise<void> {
  const template = parseConfigurationTemplate(input), filename = configurationTemplateCachePath(template,options.cacheDir);
  await mkdir(path.dirname(filename), {recursive:true,mode:0o700});
  for(const asset of template.attachments??[]) {
    const data=attachments.find(item=>item.id===asset.id)?.bytes;
    if(!data || createHash('sha256').update(data).digest('hex')!==asset.sha256) throw new ProjectConfigurationError('Downloaded configuration attachment hash mismatch.');
    const assetFile=path.join(path.dirname(filename),asset.sha256);
    await writeFile(assetFile,data,{mode:0o600});
  }
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try { await writeFile(temporary,JSON.stringify(template),{mode:0o600,flag:'wx'}); await rename(temporary,filename); }
  finally {await rm(temporary,{force:true});}
}

/** Offline previews read verified cache bytes, never a path supplied by project code. */
export async function readCachedConfigurationFile(projectDir:string,fileId:string,options:{rootDir?:string;templateCacheDir?:string;entryId?:string}={}):Promise<{file:unknown;base64:string}|undefined> {
  const state=await (await createLocalProjectConfigurationStore(projectDir,options)).read();
  const asset=state.template?.attachments?.find(item=>item.id===fileId);if(!asset)return;
  let reference:ConfigurationValue|undefined;
  for(const configuration of state.template!.configurations) for(const field of state.template!.fields.filter(f=>f.type==='file')) {
    const value=configuration.values[field.name],files=field.multiple&&Array.isArray(value)?value:[value];
    reference ??= files.find(item=>item&&typeof item==='object'&&!Array.isArray(item)&&item.id===fileId);
  }
  const data=await readFile(path.join(path.dirname(configurationTemplateCachePath(state.template!,options.templateCacheDir)),asset.sha256));
  if(createHash('sha256').update(data).digest('hex')!==asset.sha256)throw new ProjectConfigurationError('Cached configuration attachment is invalid. Download this version again.');
  return {file:reference,base64:data.toString('base64')};
}
