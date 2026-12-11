import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Type } from "@earendil-works/pi-ai";
import { createBotFileTools } from "../agent/bot-files";
import { createLLMBotToolRunner } from "../agent/llm-bot-tools";
import { createSkillTools, listAgentSkillGuides, readAgentSkillGuide } from "../agent/skills";
import { createBuiltinAgentTools } from "../agent/tools";
import { createBotFileWorkspace } from "../runtime-storage/bot-files";
import type { ProjectRuntimeInfo } from "../runtime-info";
import type { NodeContext } from "../types/context";

async function fixture(t: test.TestContext) {
  const projectDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "bot-project-resources-")));
  t.after(() => rm(projectDir, { recursive: true, force: true }));
  const resources = path.join(projectDir, "resources");
  const workdir = path.join(projectDir, "work");
  const write = async (relative: string, value: string | Buffer) => {
    const file = path.join(projectDir, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, value);
  };
  await mkdir(workdir);
  await write("resources/handbook/chapter.md", "资料😀".repeat(20_000));
  await write("resources/handbook/figure.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]));
  await write("resources/skills/ideas/SKILL.md", "# Shared ideas");
  await write("only-in-project.txt", "private");
  const runtimeInfo: ProjectRuntimeInfo = { project: { name: "Example", directory: projectDir, entry: { entryId: "main", name: "Main", type: "bot" } } };
  return { projectDir, resources, workdir, write, runtimeInfo };
}

test("project resources share discovery and precedence with guides and page only UTF-8 reference files", async t => {
  const { projectDir, resources, write } = await fixture(t);
  await write("guides/ideas/SKILL.md", "# Explicit ideas");
  const directories = [path.join(projectDir, "guides")];
  const guides = await listAgentSkillGuides(directories, resources);
  assert.equal(guides.filter(guide => guide.name === "ideas").length, 1);
  assert.match((await readAgentSkillGuide(directories, "project:project-resources", resources)).content, /Project resources/);
  assert.equal((await readAgentSkillGuide(directories, "project:ideas", resources)).content, "# Explicit ideas");
  const [skill] = await createSkillTools({ directories, resources, Type });
  const call = async (args: unknown) => {
    const result = await skill!.execute("skill", args);
    const content = result.content[0];
    assert.equal(content?.type, "text");
    return JSON.parse(content.text);
  };
  const listing = await call({ action: "list", skill: "project-resources", limit: 1 });
  assert.deepEqual(listing.files, ["handbook/chapter.md"]);
  assert.equal(listing.absoluteRoot, resources);
  assert.deepEqual(listing.absolutePaths, { "handbook/chapter.md": path.join(resources, "handbook", "chapter.md") });
  const next = await call({ action: "list", skill: "project-resources", offset: listing.nextOffset });
  assert.deepEqual(next.absolutePaths, { "handbook/figure.png": path.join(resources, "handbook", "figure.png") });
  const catalog = await call({ action: "list" });
  const catalogResources = catalog.skills.find((entry: {name: string}) => entry.name === "project-resources");
  assert.equal(catalogResources.absoluteRoot, resources);
  assert.equal(catalogResources.absolutePaths, undefined);
  assert.equal((await call({ action: "read", skill: "project-resources" })).absolutePath, undefined);
  assert.equal((await call({ action: "read", skill: "ideas" })).content, "# Explicit ideas");
  const read = { action: "read", skill: "project-resources", path: "handbook/chapter.md" };
  const first = await call(read);
  const second = await call({ ...read, offset: first.nextOffset });
  assert.equal(first.truncated, true);
  assert.equal(first.path, "handbook/chapter.md");
  assert.equal(first.absolutePath, listing.absolutePaths[first.path]);
  assert.equal(second.absolutePath, first.absolutePath);
  assert.equal(second.offset, first.content.length);
  assert.equal((first.content + second.content).length, second.nextOffset);
  for (const rel of ["../only-in-project.txt", path.join(resources, "handbook/chapter.md"), "skills/ideas/SKILL.md"]) {
    await assert.rejects(call({ ...read, path: rel }), /relative file path/);
  }
  await assert.rejects(call({ ...read, path: "handbook/figure.png" }), /UTF-8/);
  if (process.platform !== "win32") {
    await symlink(path.join(projectDir, "only-in-project.txt"), path.join(resources, "link.md"));
    await assert.rejects(call({ ...read, path: "link.md" }), /symbolic links/);
  }
  const [selected] = await createSkillTools({ directories, resources, Type, selected: ["ideas"] });
  await assert.rejects(selected!.execute("skills", { action: "read", skill: "project-resources" }), /Unknown skill/);
});

test("long resource names remain complete while absolute link targets are paged", async t => {
  const { resources, write } = await fixture(t);
  const names = Array.from({ length: 58 }, (_, index) => `目录/${index} ${"资料".repeat(29)} (参考).md`);
  await Promise.all(names.map(name => write(`resources/${name}`, "reference")));
  const [skill] = await createSkillTools({ directories: [], resources, Type });
  const files: string[] = [];
  let offset = 0;
  for (;;) {
    const result = await skill!.execute("skill", { action: "list", skill: "project-resources", offset });
    const content = result.content[0];
    assert.equal(content?.type, "text");
    assert.ok(Buffer.byteLength(content.text) <= 40_000);
    const page = JSON.parse(content.text);
    assert.ok(page.files.length > 0);
    assert.equal(page.offset, offset);
    for (const name of page.files) {
      assert.equal(page.absolutePaths[name], path.resolve(resources, name));
      files.push(name);
    }
    if (!page.truncated) break;
    assert.equal(page.nextOffset, offset + page.files.length);
    offset = page.nextOffset;
  }
  assert.ok(offset > 0);
  assert.deepEqual(new Set(files), new Set([...names, "handbook/chapter.md", "handbook/figure.png"]));
  assert.equal(files.length, names.length + 2);
});

test("built-in file tools enforce read-only resources even with unrestricted paths and overlapping Bot files", async t => {
  const { projectDir, resources, workdir, runtimeInfo } = await fixture(t);
  const tools = createBuiltinAgentTools({ Type, scope: { workdir, allowedDirectories: [], allowAnyPath: true }, runtimeInfo });
  const write = tools.find(tool => tool.name === "write")!;
  const edit = tools.find(tool => tool.name === "edit")!;
  const chapter = path.join(resources, "handbook/chapter.md");
  await assert.rejects(write.execute("write", { path: chapter, content: "replace" }), /read-only/);
  await assert.rejects(edit.execute("edit", { path: "../resources/handbook/chapter.md", edits: [] }), /read-only/);
  if (process.platform !== "win32") {
    const alias = path.join(workdir, "resource-alias");
    await symlink(path.join(resources, "new.md"), alias);
    await assert.rejects(write.execute("write", { path: alias, content: "new file" }), /read-only/);
    await assert.rejects(readFile(path.join(resources, "new.md")), { code: "ENOENT" });
  }
  const hardlink = path.join(workdir, "resource-hardlink.md");
  await link(chapter, hardlink);
  await assert.rejects(write.execute("write", { path: hardlink, content: "replace" }), /read-only/);
  await write.execute("write", { path: "draft.md", content: "draft" });
  assert.equal(await readFile(path.join(workdir, "draft.md"), "utf8"), "draft");

  const files = createBotFileWorkspace(path.join(projectDir, "resources"), "test");
  const ref = "temp/2026-01-01/draft.md";
  await files.write(ref, "existing", false);
  const botTools = createBotFileTools(files, false, resources);
  for (const [name, args] of [["bot_files_write", { path: ref, text: "change", overwrite: true }], ["bot_files_move", { path: ref, destination: "artifacts/2026-01-01/draft.md" }], ["bot_files_delete", { path: ref }]] as const) {
    const result = await botTools.find(tool => tool.name === name)!.execute(name, args);
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /read-only/);
  }
  assert.equal((await files.read(ref, 0)).text, "existing");
});

test("read-only paths are enforced when resources are added after tool creation", async t => {
  const { resources, workdir, write, runtimeInfo } = await fixture(t);
  await rm(resources, { recursive: true });
  const tools = createBuiltinAgentTools({ Type, scope: { workdir, allowedDirectories: [], allowAnyPath: true }, runtimeInfo });
  const writeTool = tools.find(tool => tool.name === "write")!;
  await write("resources/handbook/late.md", "author's notes");
  await assert.rejects(writeTool.execute("write", { path: "../resources/handbook/late.md", content: "replace" }), /read-only/);
  await writeTool.execute("write", { path: "resources/generated.md", content: "working directory output" });
  assert.equal(await readFile(path.join(workdir, "resources/generated.md"), "utf8"), "working directory output");
});

test("relative dangling links are checked from their actual parent directory", { skip: process.platform === "win32" }, async t => {
  const { projectDir, resources, workdir, runtimeInfo } = await fixture(t);
  const physical = path.join(projectDir, "links/deep/parent");
  await mkdir(physical, { recursive: true });
  await symlink(path.relative(physical, path.join(resources, "unwritten.md")), path.join(physical, "late.md"));
  await symlink(physical, path.join(workdir, "alias"));
  const tools = createBuiltinAgentTools({ Type, scope: { workdir, allowedDirectories: [], allowAnyPath: true }, runtimeInfo });
  await assert.rejects(tools.find(tool => tool.name === "write")!.execute("write", { path: "alias/late.md", content: "replace" }), /read-only/);
  await assert.rejects(readFile(path.join(resources, "unwritten.md")), { code: "ENOENT" });
});

test("resource references and shared guides expose portable paths and keep guide pagination separate", async t => {
  const { resources, write } = await fixture(t);
  await write("resources/SKILL.md", "Reference named SKILL.md");
  await write("resources/ chapter.md", "A leading space is part of the path.");
  await write("resources/handbook/dist/generated.md", "Generated file");
  await write("resources/skills/ideas/tests/setup.md", "Test fixture");
  await write("resources/skills/tests/SKILL.md", "# Test only");
  const [tool] = await createSkillTools({ directories: [], resources, Type });
  async function call(args: unknown) {
    const result = await tool!.execute("skill", args);
    const content = result.content[0];
    assert.equal(content?.type, "text");
    return JSON.parse(content.text);
  }
  const catalog = await call({ action: "list" });
  assert.deepEqual(catalog.skills.map((guide: { name: string }) => guide.name), ["ideas", "project-resources"]);
  const references = await call({ action: "list", skill: "project-resources" });
  assert.deepEqual(references.files, [" chapter.md", "SKILL.md", "handbook/chapter.md", "handbook/figure.png"]);
  const guides = await call({ action: "list", skill: "ideas" });
  assert.deepEqual(guides.files, ["SKILL.md"]);
  await assert.rejects(call({ action: "read", skill: "ideas", path: "tests/setup.md" }), /relative file path/);
  assert.equal((await call({ action: "read", skill: "project-resources", path: " chapter.md" })).content, "A leading space is part of the path.");
  const first = await call({ action: "read", skill: "project-resources", limit: 10 });
  const second = await call({ action: "read", skill: "project-resources", path: first.path, offset: first.nextOffset, limit: 12 });
  assert.match(first.content + second.content, /^# Project resources/);
  assert.equal((await call({ action: "read", skill: "project-resources", path: "SKILL.md" })).content, "Reference named SKILL.md");
});

test("LLM Bots expose project skills and respect an explicit tool denial", async t => {
  const { projectDir, workdir, runtimeInfo } = await fixture(t);
  const context = { runtimeInfo, projectId: projectDir, entryId: "main", metadata: { executionWorkdir: workdir } } as unknown as NodeContext;
  const runner = await createLLMBotToolRunner([], context, undefined, "read-only");
  assert.deepEqual(runner.tools.map(tool => tool.name), ["skill"]);
  const result = await runner.execute({ type: "toolCall", id: "skill", name: "skill", arguments: { action: "read", skill: "ideas" } });
  assert.equal(result.result.isError, false);
  assert.match(JSON.stringify(result.result.content), /Shared ideas/);
  const denied = await createLLMBotToolRunner([{ name: "skill", enabled: false }], context);
  assert.deepEqual(denied.tools, []);
});
