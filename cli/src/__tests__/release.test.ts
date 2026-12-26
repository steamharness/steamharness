import { tarCommand } from "../tar-command";
import { projectDataDirectorySync } from "../web/project-data-directory";
import { main as runWebCommand } from "../web";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile, cp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildProjectRelease, prepareReleaseRun, resolveProjectDistribution } from "../release/build";
import { readProjectReleaseSync, readReleaseStructureSync } from "@steamharness/project-manifest/release-node";
import { createMemoryRuntimePersistence } from "steamharness/runtime-storage";
import { BOT_MEMORY_CONFIGURATION_KEY, createLocalProjectConfigurationStore, inspectLocalProjectStructure, projectUsesConfiguredAgentModels, runLocalProjectWithReport, withUserSettings, readProjectConfigurationDefinition } from "steamharness";
import { startWebServer } from "./web-test-storage";
import { materializeAggregateDownload, packProject } from "../workspace";
import { createProjectUploadPlan } from "@steamharness/project-upload/node";
import { initI18n } from "@steamharness/i18n";
import { BUNDLED_PROJECT_RUNTIME_FILES } from "@steamharness/runtime-compatibility";
import { assertLocalCliCoreCompatible } from "../local";

const folders: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true }); });
const id = "72e34bc3-7bbd-4d45-b38b-f941ff856424";
const source = `const steamharness=globalThis.steamharness;
const main=steamharness.defineProject({name:'answer',async run(){return steamharness.createOutputPayload({items:[{id:'answer',title:'Answer',contentType:'text',content:'release works'}]});}});
export const executor=steamharness.defineExecutor({projectType:'workflow',defaultEntrypoint:'main',entrypoints:[steamharness.defineEntrypoint({id:'main',title:'Main',workflow:main,createInput:()=>({errCode:0,errMessage:''})})]});`;
async function fixture() {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "steamharness-release-test-"))); folders.push(directory);
  const host = await mkdtemp(path.join(os.tmpdir(), "release-test-user-")); folders.push(host); vi.spyOn(os, "homedir").mockReturnValue(host);
  await mkdir(path.join(directory, "node_modules/@steamharness"), { recursive: true });
  await symlink(path.resolve("../core"), path.join(directory, "node_modules/steamharness"), process.platform === "win32" ? "junction" : "dir");
  await symlink(path.resolve("."), path.join(directory, "node_modules/@steamharness/cli"), process.platform === "win32" ? "junction" : "dir");
  const declaration = { id, name: "release-test", version: "1.0.0", defaultEntry: "main", entries: [{ entryId: "main", root: ".", name: "Main", type: "workflow", entry: "index.ts" }], release: {} };
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify(declaration));
  await writeFile(path.join(directory, "package.json"), JSON.stringify({ name: "release-test", type: "module", version: "1.0.0" }));
  await writeFile(path.join(directory, "index.ts"), source);
  return { directory, declaration };
}
async function expectCompactRelease(directory: string) {
  const manifest = readProjectReleaseSync(directory)!;
  for (const file of [...manifest.files.filter(file => file.path.toLowerCase().endsWith(".json")).map(file => file.path), "steamharness.release.json"]) {
    expect(await readFile(path.join(directory, file), "utf8"), file).not.toMatch(/[\r\n]/);
  }
}
it("preserves the archive pair and omits the legacy declaration when compiling a portable release", async () => {
  const { directory } = await fixture();
  const [core, cli] = BUNDLED_PROJECT_RUNTIME_FILES;
  const manifest = { name: "portable", type: "module", steamharnessRuntime: { version: "0.1.0" },
    devDependencies: { steamharness: `file:./${core}`, "@steamharness/cli": `file:./${cli}` } };
  await writeFile(path.join(directory, "package.json"), JSON.stringify(manifest));
  await mkdir(path.join(directory, path.dirname(core)), { recursive: true });
  const staging = await mkdtemp(path.join(os.tmpdir(), "local-runtime-archive-")); folders.push(staging);
  await mkdir(path.join(staging, "package"));
  const version = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")).version;
  const pack = async (file: string, name: string, compatible = false) => {
    await writeFile(path.join(staging, "package/package.json"), JSON.stringify({ name, version, ...(compatible && { steamharnessProjectRuntime: "archive-manifest" }) }));
    await promisify(execFile)(tarCommand, ["-czf", path.join(directory, file), "-C", staging, "package"]);
  };
  await pack(core, "steamharness");
  await pack(cli, "@steamharness/cli");
  expect((await assertLocalCliCoreCompatible(directory, version)).projectRequiredCoreVersion).toBe(version);
  await expect(buildProjectRelease(directory)).rejects.toThrow(/Update the project's bundled CLI and Core/);
  await pack(cli, "@steamharness/cli", true);
  const release = await buildProjectRelease(directory);
  const releasedManifest = JSON.parse(await readFile(path.join(release.directory, "package.json"), "utf8"));
  expect(releasedManifest).toMatchObject({ name: manifest.name, devDependencies: manifest.devDependencies });
  expect(releasedManifest).not.toHaveProperty("steamharnessRuntime");
  expect((await assertLocalCliCoreCompatible(release.directory, version)).projectRequiredCoreVersion).toBe(version);
  expect(await readFile(path.join(release.directory, core))).toEqual(await readFile(path.join(directory, core)));
  expect(await readFile(path.join(release.directory, cli))).toEqual(await readFile(path.join(directory, cli)));
  expect(readProjectReleaseSync(release.directory)?.files.map(entry => entry.path)).toEqual(expect.arrayContaining([core, cli]));
  await rm(path.join(directory, cli));
  await expect(buildProjectRelease(directory)).rejects.toThrow(/steamharness-cli\.tgz/);
});
it("ships project resources for Bots once and seals their original paths", async () => {
  const { directory, declaration } = await fixture();
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify({ ...declaration,
    entries: [{ ...declaration.entries[0], type: "bot" }], release: { files: ["resources"] } }));
  await writeFile(path.join(directory, "index.ts"), 'export const executor = steamharness.defineBot({ engine: "agent" });');
  const files = { "resources/handbook/guide.md": "Guide", "resources/handbook/figure.png": Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    "resources/skills/ideas/SKILL.md": "# Ideas" };
  for (const [relative, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(directory, relative)), { recursive: true });
    await writeFile(path.join(directory, relative), content);
  }
  const release = await buildProjectRelease(directory);
  const packed = (await promisify(execFile)(tarCommand, ["-tzf", release.archive])).stdout.split(/\r?\n/);
  const manifest = readProjectReleaseSync(release.directory)!;
  for (const [relative, content] of Object.entries(files)) {
    expect(manifest.files.filter(file => file.path === relative)).toHaveLength(1);
    expect(packed.filter(file => file.replace(/^\.\//, "") === relative)).toHaveLength(1);
    expect(await readFile(path.join(release.directory, relative))).toEqual(typeof content === "string" ? Buffer.from(content) : content);
  }
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify({ ...declaration,
    entries: [{ ...declaration.entries[0], type: "bot" }] }));
  const automatic = await buildProjectRelease(directory);
  expect(readProjectReleaseSync(automatic.directory)?.files.map(file => file.path)).toEqual(expect.arrayContaining(Object.keys(files)));
});

it("automatically ships only release-compatible resources and still validates explicit file patterns", async () => {
  const { directory, declaration } = await fixture();
  const bot = { ...declaration, entries: [{ ...declaration.entries[0], type: "bot" }] };
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify(bot));
  await writeFile(path.join(directory, "index.ts"), 'export const executor = steamharness.defineBot({ engine: "agent" });');
  await mkdir(path.join(directory, "resources/skills/ideas/tests"), { recursive: true });
  await writeFile(path.join(directory, "resources/skills/ideas/SKILL.md"), "# Ideas");
  await writeFile(path.join(directory, "resources/skills/ideas/tests/fixture.md"), "Fixture");
  await writeFile(path.join(directory, "resources/authoring.ts"), "export const draft = true;");
  await writeFile(path.join(directory, "resources/.envrc"), "fixture");
  const release = await buildProjectRelease(directory);
  expect(readProjectReleaseSync(release.directory)!.files.filter(file => file.path.startsWith("resources/")).map(file => file.path))
    .toEqual(["resources/skills/ideas/SKILL.md"]);
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify({ ...bot, release: { files: ["resources/authoring.ts"] } }));
  await expect(buildProjectRelease(directory)).rejects.toThrow(/Forbidden release asset/);
});

it.each([false, true])("prepares an LLM Bot release without Bot memory (has configuration: %s)", async hasConfiguration => {
  const { directory, declaration } = await fixture();
  const configuration = { version: 1, fields: [{ name: "greeting", type: "string", defaultValue: "Hello" }] };
  const entry = { ...declaration.entries[0], type: "bot", ...(hasConfiguration ? { configuration: "configuration.json" } : {}) };
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify({ ...declaration, entries: [entry] }));
  await writeFile(path.join(directory, "index.ts"), 'export const executor = steamharness.defineBot({ engine: "llm", llm: { systemPrompt: "Be concise." } }); export default executor;');
  if (hasConfiguration) await writeFile(path.join(directory, "configuration.json"), JSON.stringify(configuration));

  const snapshot = await prepareReleaseRun(directory, { entryId: "main" });
  const report = inspectLocalProjectStructure({ projectDir: snapshot.directory });
  expect(report).toMatchObject({ entryId: "main", projectType: "bot", distribution: "release", conversation: { engine: "llm" } });
  expect(report.configuration?.fields.find(field => field.name === BOT_MEMORY_CONFIGURATION_KEY)).toBeUndefined();
  expect(readProjectReleaseSync(snapshot.directory)?.entries[0].configuration).toBe(entry.configuration);
  if (hasConfiguration) expect(JSON.parse(await readFile(path.join(snapshot.directory, "entries/main/configuration.json"), "utf8"))).toEqual(configuration);
});
it.each([true, false])("preserves the Bot memory default (%s) in compiled releases and accepts saved overrides", async enabled => {
  const { directory, declaration } = await fixture();
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify({ ...declaration, entries: [{ ...declaration.entries[0], type: "bot" }] }));
  await writeFile(path.join(directory, "index.ts"), `const steamharness=globalThis.steamharness; export default steamharness.defineBot({ engine: "agent", memory: { enabled: ${enabled} } });`);
  const release = await buildProjectRelease(directory);
  const definition = readProjectConfigurationDefinition(release.directory);
  expect(definition.fields.find(field => field.name === BOT_MEMORY_CONFIGURATION_KEY)?.defaultValue).toBe(enabled);
  const configuration = JSON.parse(await readFile(path.join(release.directory, "entries/main/configuration.json"), "utf8"));
  expect(configuration.fields.find((field: { name: string }) => field.name === BOT_MEMORY_CONFIGURATION_KEY).defaultValue).toBe(enabled);
  const store = await createLocalProjectConfigurationStore(release.directory, { rootDir: path.join(os.homedir(), "configurations") });
  expect((await store.snapshot()).values[BOT_MEMORY_CONFIGURATION_KEY]).toBe(enabled);
  const state = await store.read();
  await store.dispatch({ action: "save", revision: state.revision, id: state.activeConfigurationId, values: { [BOT_MEMORY_CONFIGURATION_KEY]: !enabled } });
  expect((await store.snapshot()).values[BOT_MEMORY_CONFIGURATION_KEY]).toBe(!enabled);
});
it.each([true, false])("uses the release override's Bot memory default (%s)", async enabled => {
  const { directory, declaration } = await fixture();
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify({ ...declaration,
    entries: [{ ...declaration.entries[0], type: "bot", configuration: "configuration.json" }],
    release: { entryOverrides: { main: { entry: "release.ts", configuration: "release-configuration.json" } } } }));
  await writeFile(path.join(directory, "index.ts"), `export default steamharness.defineBot({ engine: "agent", memory: { enabled: ${!enabled} } });`);
  await writeFile(path.join(directory, "release.ts"), `export default steamharness.defineBot({ engine: "agent", memory: { enabled: ${enabled} } });`);
  await writeFile(path.join(directory, "configuration.json"), JSON.stringify({ version: 1, fields: [{ name: BOT_MEMORY_CONFIGURATION_KEY, type: "boolean", defaultValue: !enabled }] }));
  await writeFile(path.join(directory, "release-configuration.json"), JSON.stringify({ version: 1, fields: [{ name: BOT_MEMORY_CONFIGURATION_KEY, type: "boolean" }] }));
  const release = await buildProjectRelease(directory);
  const store = await createLocalProjectConfigurationStore(release.directory, { rootDir: path.join(os.homedir(), "configurations") });
  expect((await store.snapshot()).values[BOT_MEMORY_CONFIGURATION_KEY]).toBe(enabled);
  const configuration = JSON.parse(await readFile(path.join(release.directory, "entries/main/configuration.json"), "utf8"));
  expect(configuration.fields.find((field: { name: string }) => field.name === BOT_MEMORY_CONFIGURATION_KEY).defaultValue).toBe(enabled);
});

it("inspects the memory default of an alternate Bot source entry", async () => {
  const { directory, declaration } = await fixture();
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify({ ...declaration, entries: [{ ...declaration.entries[0], type: "bot" }] }));
  await writeFile(path.join(directory, "index.ts"), 'export default steamharness.defineBot({ engine: "agent" });');
  await writeFile(path.join(directory, "release.ts"), 'export default steamharness.defineBot({ engine: "agent", memory: { enabled: false } });');
  const report = inspectLocalProjectStructure({ projectDir: directory, sourceEntry: "release.ts" });
  expect(report.configuration?.fields.find(field => field.name === BOT_MEMORY_CONFIGURATION_KEY)?.defaultValue).toBe(false);
  const release = await buildProjectRelease(directory);
  expect(readProjectConfigurationDefinition(release.directory).fields.find(field => field.name === BOT_MEMORY_CONFIGURATION_KEY)?.defaultValue).toBe(true);
});

it("preserves versioned configuration profiles when adding the Bot memory switch to a release", async () => {
  const { directory, declaration } = await fixture();
  const profilePolicy = { version: 1, manageMinimumRole: "guest", defaultProfileKey: "ask", profiles: [{ key: "ask", name: "Ask", minimumRole: "guest", fixedValues: {} }] };
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify({ ...declaration, entries: [{ ...declaration.entries[0], type: "bot", configuration: "configuration.json" }] }));
  await writeFile(path.join(directory, "index.ts"), 'export default steamharness.defineBot({ engine: "agent", memory: { enabled: false } });');
  await writeFile(path.join(directory, "configuration.json"), JSON.stringify({ version: 2, fields: [], profilePolicy }));
  const release = await buildProjectRelease(directory);
  const definition = readProjectConfigurationDefinition(release.directory);
  expect(definition.version).toBe(2);
  expect(definition.profilePolicy).toEqual(profilePolicy);
  const store = await createLocalProjectConfigurationStore(release.directory, { rootDir: path.join(os.homedir(), "configurations") });
  expect((await store.snapshot()).values[BOT_MEMORY_CONFIGURATION_KEY]).toBe(false);
  expect((await store.snapshot()).profileKey).toBe("ask");
});
it('retains dependency contracts on the root through release, download and execution without binding to a local namesake',async()=>{
  const {directory,declaration} = await fixture();
  const contract = {entries:{main:{type:'workflow',allow:['call']}}};
  const metadata = {imports:{tools:contract},exports:contract};
  await writeFile(path.join(directory,'steamharness.json'),JSON.stringify({...declaration,...metadata}));
  await writeFile(path.join(directory,'index.ts'),source.replace('async run(){',`async run(input,context){
    const tools=context.entries.project('tools');
    if (tools.list()[0].entryId !== 'main') throw new Error('Missing dependency');
    try { await tools.workflow('main').call('main');throw new Error('Local fallback'); }
    catch(error){if(error.code!=='PROJECT_DEPENDENCY_UNBOUND')throw error;}
  `));
  const build = await buildProjectRelease(directory);
  const root = JSON.parse(await readFile(path.join(build.directory,'steamharness.json'),'utf8'));
  expect(root).toMatchObject(metadata);
  expect(readReleaseStructureSync(build.directory,'main')!.report).not.toHaveProperty('imports');
  const plan = await createProjectUploadPlan(build.directory);
  const download = path.join(directory,'download');
  await materializeAggregateDownload({projectId:id,files:await Promise.all(plan.files.map(async file=>({
    path:file.path,content:(await readFile(file.absolutePath)).toString('base64'),encoding:'base64' as const,
  })))},download);
  for (const projectDir of [directory,build.directory,download]) {
    expect(inspectLocalProjectStructure({projectDir})).toMatchObject(metadata);
    const result = await runLocalProjectWithReport({projectDir,storage:{host:'local',local:{runtimePersistence:createMemoryRuntimePersistence()}}});
    expect(result.status,JSON.stringify(result.error)).toBe('success');
  }
});

it('refuses a release which filters out an exported entry',async()=>{
  const {directory,declaration} = await fixture();
  await writeFile(path.join(directory,'steamharness.json'),JSON.stringify({...declaration,
    entries:[...declaration.entries,{...declaration.entries[0],entryId:'other'}],release:{entries:['main']},
    exports:{entries:{other:{type:'workflow',allow:['read']}}},
  }));
  await expect(buildProjectRelease(directory)).rejects.toThrow('exports.entries.other');
});

it("builds a portable compiled project with readable metadata and checks inventory on roundtrip", async () => {
  initI18n({ preference: "en" });
  const { directory } = await fixture();
  const result = await buildProjectRelease(directory);
  expect(result.directory).toBe(path.join(directory, 'dist/steamharness/release/project'));
  expect(result.archive.startsWith(path.join(directory, 'dist/steamharness/release') + path.sep)).toBe(true);
  expect(await readdir(path.join(directory, 'dist'))).toEqual(['steamharness']);
  const manifest = readProjectReleaseSync(result.directory)!;
  const structure = JSON.parse(await readFile(path.join(result.directory, "entries/main/structure.json"), "utf8"));
  expect(structure).toMatchObject({ version: 2, encoding: "brotli-base64", projectId: id, entryId: "main", entryName: "Main", projectType: "workflow" });
  expect(structure.report).toBeUndefined();
  expect(structure.scripts).toBeUndefined();
  expect(manifest.entries.map(entry => entry.entryId)).toEqual(["main"]);
  expect(manifest.files.some(file => /\.(ts|map)$/.test(file.path))).toBe(false);
  expect(inspectLocalProjectStructure({ projectDir: result.directory }).entrypoints?.[0].title).toBe("Main");
  expect((await buildProjectRelease(directory)).cached).toBe(true);
  const snapshot = await prepareReleaseRun(directory);
  await expectCompactRelease(result.directory);
  await expectCompactRelease(snapshot.directory);
  expect(snapshot.directory).not.toBe(result.directory);
  expect(snapshot.directory.startsWith(path.join(directory, 'dist/steamharness/release/snapshots') + path.sep)).toBe(true);
  const plan = await createProjectUploadPlan(result.directory);
  const download = path.join(directory, "download");
  await materializeAggregateDownload({ projectId: id, files: await Promise.all(plan.files.map(async file => ({ path: file.path, content: (await readFile(file.absolutePath)).toString("base64"), encoding: "base64" as const }))) }, download);
  expect(readProjectReleaseSync(download)?.buildId).toBe(result.buildId);
  await expectCompactRelease(download);
  expect(await packProject("release-test", undefined, directory)).toMatch(/\.tgz$/);
  const run = await runLocalProjectWithReport({ projectDir: download, storage: { host: "local", local: { runtimePersistence: createMemoryRuntimePersistence() } } });
  expect(run.status, JSON.stringify(run)).toBe("success");
  await writeFile(path.join(result.directory, "entries/main/index.mjs"), "tampered");
  expect(() => readProjectReleaseSync(result.directory)).toThrow(/integrity/);
  expect(readProjectReleaseSync(snapshot.directory)?.buildId).toBe(result.buildId);
});

it("compacts copied root and entry JSON assets without modifying source or rounding their numbers", async () => {
  const { directory, declaration } = await fixture();
  const asset = '{\n  "large": 9007199254740993,\n  "text": " keep  spaces\\ninside the value "\n}\n';
  const configuration = { version: 1, fields: [{ name: "label", type: "string", defaultValue: " keep  spaces\ninside the value " }] };
  await writeFile(path.join(directory, "asset.json"), asset);
  await writeFile(path.join(directory, "configuration.json"), JSON.stringify(configuration, null, 2));
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify({ ...declaration,
    entries: [{ ...declaration.entries[0], configuration: "configuration.json" }],
    release: { files: ["asset.json"], entryOverrides: { main: { assets: ["asset.json"] } } } }));
  const release = await buildProjectRelease(directory);
  await expectCompactRelease(release.directory);
  for (const relative of ["asset.json", "entries/main/asset.json"]) {
    const compact = await readFile(path.join(release.directory, relative), "utf8");
    expect(compact).toContain('"large":9007199254740993');
    expect(JSON.parse(compact)).toEqual(JSON.parse(asset));
  }
  expect(await readFile(path.join(directory, "asset.json"), "utf8")).toBe(asset);
  expect(await readFile(path.join(directory, "configuration.json"), "utf8")).toBe(JSON.stringify(configuration, null, 2));
  const inventory = await readFile(path.join(release.directory, "steamharness.release.json"), "utf8");
  await writeFile(path.join(directory, "asset.json"), "{broken}");
  await expect(buildProjectRelease(directory)).rejects.toThrow(/Invalid release JSON: .*asset.json/);
  expect(await readFile(path.join(release.directory, "steamharness.release.json"), "utf8")).toBe(inventory);
  expect(readProjectReleaseSync(release.directory)?.buildId).toBe(release.buildId);
});
it("serializes concurrent builds and preserves the previous release after build failure", async () => {
  const { directory } = await fixture();
  const [first, second] = await Promise.all([buildProjectRelease(directory), buildProjectRelease(directory)]);
  expect(first.buildId).toBe(second.buildId);
  expect([first.cached, second.cached].sort()).toEqual([false, true]);
  await writeFile(path.join(directory, "index.ts"), "this is invalid source");
  await expect(buildProjectRelease(directory)).rejects.toThrow();
  expect(readProjectReleaseSync(first.directory)?.buildId).toBe(first.buildId);
  await expect(resolveProjectDistribution(directory)).rejects.toThrow();
});

it("prepares entry-specific launch folders while retaining the original release identity", async () => {
  const { directory, declaration } = await fixture();
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify({ ...declaration,
    projectCard: { icon: "boxes", iconBackgroundColor: "#123456" }, entries: [...declaration.entries, { ...declaration.entries[0], entryId: "other" }] }));
  const release = await buildProjectRelease(directory);
  const initial = await readFile(path.join(release.directory, "steamharness.json"), "utf8");
  const selected = await prepareReleaseRun(directory, { entryId: "other" });
  const defaultRun = await prepareReleaseRun(directory, { entryId: "main" });
  expect(selected.directory).not.toBe(defaultRun.directory);
  const document = JSON.parse(await readFile(path.join(selected.directory, "steamharness.json"), "utf8"));
  expect(document.defaultEntry).toBe("other"); expect(document.id).toBe(id);
  expect(document.projectCard.icon).toBe("boxes");
  expect(readProjectReleaseSync(selected.directory)?.buildId).toBe(release.buildId);
  expect(await readFile(path.join(release.directory, "steamharness.json"), "utf8")).toBe(initial);
  await expect(prepareReleaseRun(directory, { entryId: "missing" })).rejects.toThrow(/not included/);
});
it("rejects release assets that expose source or escape the project", async () => {
  const { directory, declaration } = await fixture();
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify({ ...declaration, release: { files: ["index.ts"] } }));
  await expect(buildProjectRelease(directory)).rejects.toThrow(/Forbidden release/);
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify({ ...declaration, release: { files: ["../secret"] } }));
  await expect(buildProjectRelease(directory)).rejects.toThrow(/Invalid release path/);
});

it("shares configuration state between source and release and retains it across rebuilds", async () => {
  const { directory, declaration } = await fixture();
  declaration.entries[0] = { ...declaration.entries[0], configuration: "configuration.json" } as any;
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify(declaration));
  await writeFile(path.join(directory, "configuration.json"), JSON.stringify({ version: 1, fields: [{ name: "label", type: "string" }] }));
  const release = await buildProjectRelease(directory);
  const rootDir = path.join(os.homedir(), "configurations");
  const dataRoot = path.join(os.homedir(), "web");
  expect(projectDataDirectorySync(dataRoot, release.directory, id, "main")).toBe(path.join(dataRoot, "projects", id, "entries/main"));
  expect(projectDataDirectorySync(dataRoot, directory, id, "main")).toBe(path.join(dataRoot, "projects", id, "entries/main"));
  const source = await createLocalProjectConfigurationStore(directory, { rootDir });
  const compiled = await createLocalProjectConfigurationStore(release.directory, { rootDir });
  const state = await source.read();
  await source.dispatch({ action: "save", revision: state.revision, id: state.activeConfigurationId, values: { label: "development" } });
  const released = await compiled.read();
  expect(released.configurations[0].values.label).toBe('development');
  await compiled.dispatch({ action: "save", revision: released.revision, id: released.activeConfigurationId, values: { label: "release" } });
  await writeFile(path.join(directory, "index.ts"), sourceFileWithComment());
  await buildProjectRelease(directory);
  expect((await compiled.snapshot()).values.label).toBe("release");
  expect((await source.snapshot()).values.label).toBe("release");
});
function sourceFileWithComment() { return source + "\n// next build\n"; }

it("keeps configured Agent model ownership after identifier minification", async () => {
  const { directory, declaration } = await fixture();
  declaration.entries[0].type = "bot";
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify(declaration));
  await writeFile(path.join(directory, "index.ts"), `const steamharness=globalThis.steamharness;
export const executor=steamharness.defineBot({ engine: "agent", name:'release-agent',agent:{modelSource:'project'}});`);
  const release = await buildProjectRelease(directory);
  expect(projectUsesConfiguredAgentModels(path.join(release.directory, "entries/main"), path.join(release.directory, "entries/main/index.mjs"), release.directory)).toBe(true);
  await withUserSettings({ agent: { permissionPolicy: "auto", models: [] } }, async () => {
    expect(readProjectConfigurationDefinition(release.directory, "main").fields.some(field => field.control === "ai-models")).toBe(true);
  });
});

it('rejects dangling Kanban business methods before producing an unusable release', async () => {
  const {directory,declaration} = await fixture();
  const board = {entryId:'tasks', root:'.', type:'kanban', name:'Tasks', businessMethods:{read:{entryId:'main',entrypointId:'missing'}}};
  const doc = {...declaration, defaultEntry:'tasks', entries:[...declaration.entries,board]};
  await writeFile(path.join(directory,'steamharness.json'),JSON.stringify({...doc,release:{entries:['tasks']}}));
  await expect(buildProjectRelease(directory)).rejects.toThrow('requires a registered Workflow');
  await writeFile(path.join(directory,'steamharness.json'),JSON.stringify({...doc,release:{build:[process.execPath,'--version']}}));
  await expect(buildProjectRelease(directory)).rejects.toThrow('tasks.businessMethods.read');
});

it("releases multiple roots and shared roots and serves detached Kanban HTML, CSS and dynamic JS", async () => {
  const { directory, declaration } = await fixture();
  await mkdir(path.join(directory, "apps/board"), { recursive: true });
  const businessMethods = { 'answer.read':{entryId:'main',entrypointId:'main'} };
  await writeFile(path.join(directory, "apps/board/steamharness.json"), JSON.stringify({ name: "Board", type: "kanban", businessMethods }));
  const buildScript = `import{mkdir,writeFile}from'node:fs/promises';const root='dist/steamharness/entries/apps%2Fboard/build/board';await mkdir(root,{recursive:true});for(const [name,content]of Object.entries({'index.html':'<html><head><link rel="stylesheet" href="style.css"></head><body><script type="module" src="main.js"></script></body></html>','style.css':'body { color: red; }','main.js':'import("./dynamic.js").then(value=>document.body.textContent=value.answer)','dynamic.js':'export const answer="loaded"'}))await writeFile(root+'/'+name,content);`;
  await writeFile(path.join(directory, "build.mjs"), buildScript);
  const imports = {'remote-tools':{entries:{main:{type:'workflow',allow:['call']}}}};
  await writeFile(path.join(directory, "steamharness.json"), JSON.stringify({ ...declaration, imports, entries: [...declaration.entries, { ...declaration.entries[0], entryId: "alias" }, { entryId: "board", root: "apps/board" }], release: { build: [process.execPath, "build.mjs"] } }));
  const release = await buildProjectRelease(directory);
  expect(release.entries).toEqual(["main", "alias", "board"]);
  expect(JSON.parse(await readFile(path.join(release.directory,'entries/board/steamharness.json'),'utf8')).businessMethods).toEqual(businessMethods);
  const detached = await mkdtemp(path.join(os.tmpdir(), "detached-release-")); folders.push(detached);
  await cp(release.directory, detached, { recursive: true });
  await mkdir(path.join(detached, "node_modules/@steamharness"), { recursive: true });
  await symlink(path.resolve("../core"), path.join(detached, "node_modules/steamharness"), process.platform === "win32" ? "junction" : "dir");
  await symlink(path.resolve("."), path.join(detached, "node_modules/@steamharness/cli"), process.platform === "win32" ? "junction" : "dir");
  const app = await startWebServer({ projectDir: detached, entryId: "board", dataDir: path.join(os.homedir(), "web") });
  try {
    const url = new URL(app.url), token = new URLSearchParams(url.hash.slice(1)).get("session");
    const response = await fetch(`${app.origin}/entries/board/api/message`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ type: "ready" }) });
    const ready = await response.json();
    expect(response.status, JSON.stringify(ready)).toBe(200);
    const preview = ready.messages[0].kanban.preview.url;
    const base = new URL(preview, `${app.origin}/entries/board/`);
    expect(ready.messages[0].project.imports).toEqual(imports);
    const html = await fetch(base); expect(html.status).toBe(200);
    const content = await html.text();
    expect(content).toContain('src="main.js"');
    expect(content).toContain(JSON.stringify(imports));
    for (const [asset, mime] of [["main.js", "javascript"], ["dynamic.js", "javascript"], ["style.css", "css"]]) {
      const result = await fetch(new URL(asset, base)); expect(result.status).toBe(200); expect(result.headers.get("content-type")).toContain(mime);
    }
    expect((await fetch(new URL("structure.json", base))).status).toBe(404);
    expect((await fetch(new URL("steamharness.json", base))).status).toBe(404);
  } finally { await app.close(); }
});


it('cancels a release command, keeps the last complete build and releases its lock', async () => {
  const { directory, declaration } = await fixture();
  const first = await buildProjectRelease(directory);
  await writeFile(path.join(directory, 'wait.mjs'), 'console.log("release-test-started");setInterval(()=>{},1000);');
  await writeFile(path.join(directory, 'steamharness.json'), JSON.stringify({ ...declaration, release: { build: [process.execPath, 'wait.mjs'] } }));
  const controller = new AbortController();
  await expect(buildProjectRelease(directory, { signal: controller.signal, progress: message => { if (message.includes('release-test-started')) controller.abort(); } })).rejects.toThrow();
  expect(readProjectReleaseSync(first.directory)?.buildId).toBe(first.buildId);
  await writeFile(path.join(directory, 'steamharness.json'), JSON.stringify(declaration));
  expect((await buildProjectRelease(directory)).entries).toEqual(['main']);
});

it('refuses a missing release manifest instead of treating the distribution as source', async () => {
  const { directory } = await fixture();
  const result = await buildProjectRelease(directory);
  await rm(path.join(result.directory, 'steamharness.release.json'));
  await expect(createProjectUploadPlan(result.directory)).rejects.toThrow(/manifest is missing/);
});


it('rejects source-local runtime storage before preparing a release run', async () => {
  const { directory } = await fixture();
  await expect(runWebCommand([directory, '--release', '--no-open', '--data-dir', path.join(directory, 'runtime')])).rejects.toThrow(/Unknown web argument: --data-dir/);
});

it.each([undefined, '', 'local-draft'])('runs authored ID %s locally and rejects it only when building a release', async id => {
  const { directory, declaration } = await fixture();
  const source = JSON.stringify({ ...declaration, id });
  await writeFile(path.join(directory, 'steamharness.json'), source);
  expect(inspectLocalProjectStructure({ projectDir: directory }).entryId).toBe('main');
  const report = await runLocalProjectWithReport({ projectDir: directory, storage: { host: 'local', local: { runtimePersistence: createMemoryRuntimePersistence() } } });
  expect(report.status).toBe('success');
  await expect(buildProjectRelease(directory)).rejects.toThrow(/id.*UUID/);
  expect(await readFile(path.join(directory, 'steamharness.json'), 'utf8')).toBe(source);
});
