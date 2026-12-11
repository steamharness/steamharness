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
  assert.deepEqual((await call({ action: "list", skill: "project-resources" })).files, ["handbook/chapter.md", "handbook/figure.png"]);
  assert.equal((await call({ action: "read", skill: "ideas" })).content, "# Explicit ideas");
  const read = { action: "read", skill: "project-resources", path: "handbook/chapter.md" };
  const first = await call(read);
  const second = await call({ ...read, offset: first.nextOffset });
  assert.equal(first.truncated, true);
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
