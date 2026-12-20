import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkRuntimeApiIndex,
  readResourceContextMembers,
  readRuntimeApiIndex,
  readRuntimeNamespaceMembers,
  renderRuntimeApiIndex,
  writeRuntimeApiIndex,
} from "../runtime-api-index.mjs";

/** A Core source tree holding just the files the readers look at. */
async function createCoreSource(files) {
  const dir = path.join(await mkdtemp(path.join(os.tmpdir(), "runtime-api-index-")), 'src');
  await mkdir(path.join(dir, "entries"), { recursive: true });
  await mkdir(path.join(dir,'../vendor/shared/kanban-project'),{recursive:true});
  await mkdir(path.join(dir,'../vendor/shared/project-manifest'),{recursive:true});
  await writeFile(path.join(dir,'../vendor/shared/project-manifest/dependencies.ts'),'export interface ImportedProject { list():void }');
  await writeFile(path.join(dir,'../vendor/shared/kanban-project/boards.ts'),'export interface KanbanOperations { call():void }');
  await writeFile(path.join(dir,'../vendor/shared/kanban-project/bots.ts'),'export interface KanbanBotEntry { ask():void }');
  await writeFile(path.join(dir,'entries/kanban.ts'),'export interface EntryKanbanClient { tools():void }');
  await writeFile(path.join(dir,'entries/presentation.ts'),'export interface EntryUI { present():void }');
  await writeFile(path.join(dir,'entries/runs.ts'),'export interface EntryRunClient { tools():void }');
  await writeFile(path.join(dir,'entries/bots.ts'),'export interface EntryBotClient { ask():void }; export interface EntryChat { send():void }; export interface BotReceipt { wait():void }');
  await writeFile(path.join(dir,'../vendor/shared/kanban-project/workflow.ts'),'export interface RunOperations { start():void }; export interface WorkflowRunHandle { wait():void }');
  for (const [relative, contents] of Object.entries(files)) {
    await writeFile(path.join(dir, relative), contents, "utf8");
  }
  return dir;
}

/**
 * The assistant answers "does the runtime support X?" by reading this, so it
 * has to be true. Everything in it comes from Core's source rather than from
 * anyone's memory of it, and these tests are what keeps the two together.
 */
describe("the runtime API index", () => {
  it("matches Core's runtime", async () => {
    const { differences } = await checkRuntimeApiIndex();

    expect(differences).toEqual([]);
  });

  it("lists entry capabilities", async () => {
    const { resourceContexts } = await readRuntimeApiIndex();
    expect(resourceContexts.find(context=>context.name==='EntriesContext').members.map(member=>member.signature)).not.toContain('conversations');
    expect(resourceContexts.find(context => context.name === "EntryRunClient").members.map(member => member.signature)).toContain("operations()");
    expect(resourceContexts.map(context => context.name)).toEqual(["EntriesContext", "ImportedProject", "KanbanOperations", "EntryKanbanClient", "RunOperations", "WorkflowRunHandle", "EntryRunClient", "EntryBotClient", "KanbanBotEntry", "EntryChat", "BotReceipt", "EntryUI"]);
    expect(resourceContexts[0].members.map(member=>member.signature)).toContain('project(alias)');
    expect(resourceContexts.flatMap(context => context.members.map(member => member.signature))).toEqual(expect.arrayContaining([
      'kanban(entryId)', 'call(method, params, options)', 'instances()', 'invoke(target, method, args)', 'tools(bindings)', 'present(resource, options)',
      'workflow(entryId)', 'start(operation, params, options)', 'open(runId)', 'snapshot()', 'wait(options)', 'stop()',
      'bot(entryId)', 'ask(text, options)', 'send(text, options)', 'reconnect(receipt)',
    ]));
  });

  it("carries the boundary in words, next to the list", async () => {
    const index = await renderRuntimeApiIndex();

    expect(index).toContain("这里没有列出的能力就是没有");
    expect(index).toContain("会话运行存储");
  });

  // A member the reader cannot name would vanish from both artifacts while the
  // drift check still passed — it compares this script's output with itself —
  // so the assistant would be told a capability does not exist. Loud is the
  // only safe answer, and these are the shapes that would do it.
  it("refuses a runtime member it cannot name", async () => {
    const coreSource = await createCoreSource({
      "runtime-api.ts": "const outer = {};\nconst projectRuntimeApi = { ...outer, defineProject };\n",
    });

    await expect(readRuntimeNamespaceMembers(coreSource)).rejects.toThrow(/cannot read/);
  });

  it("refuses a context member it cannot name", async () => {
    const coreSource = await createCoreSource({
      "entries/index.ts": "export interface EntriesContext { [key: string]: unknown }",
    });

    await expect(readResourceContextMembers(coreSource)).rejects.toThrow(/cannot read/);
  });

  it("refuses a context that publishes no members", async () => {
    const coreSource = await createCoreSource({
      "entries/index.ts": "export interface EntriesContext {}",
    });

    await expect(readResourceContextMembers(coreSource)).rejects.toThrow(/no members to publish/);
  });

  it("refuses to overwrite a reference page it cannot find the generated block in", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "runtime-api-index-page-"));
    const indexFile = path.join(dir, "runtime-api-index.md");
    await writeFile(indexFile, "# 手写的参考页\n\n没有生成标记。\n", "utf8");

    await expect(writeRuntimeApiIndex({
      indexFile,
      capabilitiesFile: path.join(dir, "capabilities.ts"),
    })).rejects.toThrow(/has no <!-- runtime-api-index:begin -->/);
  });

  it("leaves what is written around the generated block alone", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "runtime-api-index-page-"));
    const indexFile = path.join(dir, "runtime-api-index.md");
    await writeFile(
      indexFile,
      "## 前言\n\n<!-- runtime-api-index:begin -->\n\nout of date\n\n<!-- runtime-api-index:end -->\n\n## 后记\n",
      "utf8",
    );

    const { written } = await writeRuntimeApiIndex({
      indexFile,
      capabilitiesFile: path.join(dir, "capabilities.ts"),
    });

    expect(written).toBe(true);
    const next = await checkRuntimeApiIndex({
      indexFile,
      capabilitiesFile: path.join(dir, "capabilities.ts"),
    });
    expect(next.differences).toEqual([]);
  });
});
