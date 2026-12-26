import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { projectRuntimeApi } from "steamharness/runtime-api";
import { inspectProjectStructure } from "steamharness/executor/rules";

// 这组断言守住 steamharness 助手生成器 skill 的契约：Core 新增运行时 API 或
// executor/entrypoint 定义字段后，只要依赖版本 bump 到包含该变化的 Core，
// 这里就会失败，直到 skill 文档补齐。文档被审计发现长期漂移过一次
// （入口分区 group、媒体输入输出、OpenAI Responses 网关等都曾长期缺失），
// 所以用测试代替人工记忆。

const root = path.resolve(import.meta.dirname, "..");
const skillRoot = path.join(root, "skills", "steamharness-generator");

// 宿主内部面：由 Core 注入宿主使用，不面向项目源码，因此不要求出现在生成规则里。
const HOST_INTERNAL_RUNTIME_API = new Set<string>([]);

const DOCUMENTED_DEFINITION_TYPES = [
  "EntrypointDefinition",
  "EntrypointGroupDefinition",
  "ExecutorDefinition",
  "ParamDefinition",
  "ConversationDefinition",
  "ConversationUserInputDefinition",
  "ExecutorContext",
] as const;

async function readSkillCorpus(): Promise<string> {
  const referencesDir = path.join(skillRoot, "references");
  const referenceFiles = (await readdir(referencesDir)).filter((name) => name.endsWith(".md"));
  const parts = await Promise.all([
    readFile(path.join(skillRoot, "SKILL.md"), "utf8"),
    ...referenceFiles.map((name) => readFile(path.join(referencesDir, name), "utf8")),
  ]);
  return parts.join("\n");
}

// 用标识符边界而不是裸子串：`createOutputItem` 是 `createOutputItemChunk` 的前缀，
// 子串匹配会把未文档化的 API 误判成已覆盖。
function mentionsIdentifier(corpus: string, identifier: string): boolean {
  return new RegExp(`(?<![\\w.$-])${identifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(corpus);
}

function resolveSteamHarnessTypeDefinitionFile(): string {
  // steamharness 的 exports 只声明了 types/import 条件，没有 require 条件，
  // 也没暴露 ./package.json；因此直接按 Node 解析规则从仓库根查找包目录。
  const manifestPath = [process.cwd(), root]
    .map((base) => path.join(base, "node_modules", "steamharness", "package.json"))
    .find((candidate) => existsSync(candidate));
  if (manifestPath === undefined) throw new Error("steamharness is not installed.");
  const packageRoot = path.dirname(manifestPath);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { types?: string };
  if (typeof manifest.types !== "string") throw new Error("steamharness does not declare a types entry.");
  return path.join(packageRoot, manifest.types);
}

/**
 * Builds the type checker over the installed Core once.
 *
 * A program per question — the loop below asks one per definition type — parses
 * and binds the same declarations six times over, which put the test past
 * vitest's default timeout once Core's definitions grew: it failed on coverage
 * builds (instrumented, and slower) and passed on plain ones. Built once, the
 * cost is paid where it belongs.
 */
type DefinitionChecker = { check(typeName: string): string[]; hasExport(typeName: string): boolean };
let cachedDefinitionChecker: DefinitionChecker | undefined;

function createDefinitionChecker(): DefinitionChecker {
  if (cachedDefinitionChecker !== undefined) return cachedDefinitionChecker;
  const definitionFile = resolveSteamHarnessTypeDefinitionFile();
  const program = ts.createProgram([definitionFile], {});
  const sourceFile = program.getSourceFile(definitionFile);
  if (sourceFile === undefined) throw new Error("steamharness type definitions are unavailable.");
  const checker = program.getTypeChecker();
  const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
  if (moduleSymbol === undefined) throw new Error("steamharness type definitions export nothing.");

  cachedDefinitionChecker = {
    hasExport(typeName: string): boolean {
      return checker.getExportsOfModule(moduleSymbol).some((symbol) => symbol.getName() === typeName);
    },
    check(typeName: string): string[] {
      const exported = checker.getExportsOfModule(moduleSymbol).find((symbol) => symbol.getName() === typeName);
      if (exported === undefined) throw new Error(`${typeName} is not exported by steamharness.`);
      const type = checker.getDeclaredTypeOfSymbol(exported);
      return checker.getPropertiesOfType(type).map((property) => property.getName()).sort();
    },
  };
  return cachedDefinitionChecker;
}

describe("steamharness-generator contract", () => {
  it('distinguishes declared board operations from methods on an explicit page', async () => {
    for (const file of [path.join(root,'assistant-prompt.ts'),path.join(skillRoot,'SKILL.md'),path.join(skillRoot,'references','steamharness-api.md')]) {
      const text = await readFile(file,'utf8');
      for (const api of ['entries.kanban(', 'businessMethods', 'instances()', 'invoke(selected,', 'view.invoke(']) expect(text).toContain(api);
      for (const api of ['context.entries.kanban(', 'context.ui.present(board', 'board.tools(']) expect(text).toContain(api);
      expect(text).toMatch(/Workflow[^\n]*context\.entries\.kanban\(/);
      expect(text).toContain('KANBAN_METHOD_INSTANCE_UNAVAILABLE');
      for (const api of ['context.entries.workflow(', 'operations()', 'context.ui.present(run)', 'waiting_for_input']) expect(text).toContain(api);
      expect(text).not.toContain('context.entries.get(');
      for (const api of ['context.entries.bot(', 'bot.ask(', 'chat.send(', 'bot.reconnect(receipt)', 'context.ui.present(receipt)']) expect(text).toContain(api);
      expect(text).not.toContain('entries.conversations');
      expect(text).toContain('window.steamHarnessKanban.entries.bot(');
      expect(text).not.toContain('steamHarnessKanban.bots');
      for (const value of ['entries.project(alias)','imports','exports','PROJECT_DEPENDENCY_UNBOUND','readAllHistory']) expect(text).toContain(value);
      expect(text).not.toContain('resolveInput(');
    }
  });
  it("distinguishes binary file migration from project publication and global runtime discovery", async () => {
    const rules = await readFile(path.join(skillRoot, "SKILL.md"), "utf8");
    const prompt = await readFile(path.join(root, "assistant-prompt.ts"), "utf8");
    expect(rules).toContain("context.files");
    expect(rules).toContain("不属于全局成员清单");
    expect(rules).toContain("file-upload");
    expect(prompt).toContain("Binary uploads are distinct from project source publication");
    expect(prompt).toContain("verify the downloaded bytes");
  });
  it("routes API tasks to real references and exported Core types", { timeout: 15_000 }, async () => {
    const taskMap = await readFile(path.join(skillRoot, "references", "task-map.md"), "utf8");
    const prompt = await readFile(path.join(root, "assistant-prompt.ts"), "utf8");
    expect(prompt).toContain("references/task-map.md");

    for (const relative of [
      "references/runtime-api-index.md",
      "references/param-panels.md",
      "references/steamharness-api.md",
      "assets/examples/bot/index.ts",
    ]) {
      expect(taskMap).toContain(relative.split("/").at(-1));
      expect(existsSync(path.join(skillRoot, relative)), `${relative} must exist`).toBe(true);
    }

    const { hasExport } = createDefinitionChecker();
    for (const name of [
      "EntrypointDefinition", "ExecutorDefinition", "BotExecutorDefinition",
      "ExecutorContext", "ParamDeclaration", "ParamResolverContext",
      "ParamResolveResult", "RunOutputPayload", "OutputItem",
      "RunContext", "AgentInput",
      "AgentOutputPayload", "AgentNodeOptions", "AgentProjectOptions", "RuntimeApi",
    ]) {
      expect(taskMap).toContain(name);
      expect(hasExport(name), `${name} must be exported by steamharness`).toBe(true);
    }
  });

  it("uses the Studio starter and a public project directory before customization", async () => {
    const files = await Promise.all(["SKILL.md", "references/task-map.md", "references/steamharness-api.md"].map(file => readFile(path.join(skillRoot, file), "utf8")));
    for (const text of files) {
      expect(text).toContain("workflow-studio_create_local_project");
      expect(text).toContain("~/Documents/steamharness-projects");
      expect(text).not.toContain("如果用户没有指定目录，使用当前工作目录");
    }
    for (const id of ["bot-starter", "bot-llm", "workflow-starter", "kanban-starter"]) expect(files[0]).toContain(id);
  });

  it("routes Open with Bot setup to the entry manifest and the bundled contract", async () => {
    const [taskMap, api] = await Promise.all([
      readFile(path.join(skillRoot, "references", "task-map.md"), "utf8"),
      readFile(path.join(skillRoot, "references", "steamharness-api.md"), "utf8"),
    ]);
    const row = taskMap.split("\n").find(line => line.includes("「用 Bot 打开」"));
    expect(row).toContain('"folderContext": true');
    expect(row).toContain("`steamharness-api.md`「本地 Bot 入口控制」");
    expect(row).toContain("`get_entries`");
    expect(api).toMatch(/^## 本地 Bot 入口控制$/m);
  });

  it("keeps the Agent project example statically discoverable", () => {
    const exampleDir = path.join(skillRoot, "assets", "examples", "bot");
    const structure = inspectProjectStructure({
      cwd: exampleDir,
      projectDir: exampleDir,
      projectName: "assistant",
    });

    expect(structure.diagnostics.violations).toEqual([]);
    expect(structure.projectType).toBe("bot");
    expect(structure.params?.map((param) => param.name)).toEqual(["provider", "model", "effort", "plan", "permissionPolicy"]);
    expect(structure.paramLayout?.actions.map((action) => action.kind)).toEqual(["quick", "quick", "slash", "quick"]);
    expect(structure.params?.find(param => param.name === "plan")).toMatchObject({ panel: "slash", type: "boolean", defaultValue: "false" });
    expect(structure.conversation?.footer).toEqual([{ text: "Plan 模式",
      when: { param: "plan", value: "true" } }]);
    expect(structure.conversation?.commands?.map(command => command.command)).toEqual(["export", "compact"]);
    expect(structure.conversation?.userInput).toEqual({ effects: [{ when: { type: "agent-plan-approval", values: { decision: "approve" } }, params: { plan: "false" } }] });
    expect(structure.tools?.map((tool) => tool.name)).toEqual([
      "read", "write", "edit", "bash", "grep", "find", "ls", "sleep", "runtime_info",
      "memory_save", "memory_get", "memory_update", "memory_delete", "memory_search", "memory_link", "memory_unlink",
      "bot_vars", "bot_bindings",
      "bot_files_list", "bot_files_read", "bot_files_write", "bot_files_move", "bot_files_delete", "bot_files_publish",
      "bot_json_summary", "bot_credentials_request", "bot_credentials_use", "update_plan",
    ]);
    expect(structure.conversation?.openai?.outputItemId).toBe("agent-answer");
    expect(structure.conversation?.recovery).toEqual({ enabled: true, startup: "automatic" });
    expect(structure.tokenUsage).toEqual({ enabled: true, display: true });
  });

  it("documents every runtime API member of the pinned Core version", async () => {
    const corpus = await readSkillCorpus();
    const missing = Object.keys(projectRuntimeApi)
      .filter((name) => !HOST_INTERNAL_RUNTIME_API.has(name))
      .filter((name) => !mentionsIdentifier(corpus, `steamharness.${name}`));

    expect(missing, `skills/steamharness-generator 未覆盖这些 steamharness.* 成员：${missing.join(", ")}`).toEqual([]);
  });

  it("documents every executor, entrypoint and param definition field", async () => {
    const corpus = await readSkillCorpus();
    const { check } = createDefinitionChecker();
    const missing: string[] = [];
    for (const typeName of DOCUMENTED_DEFINITION_TYPES) {
      for (const field of check(typeName)) {
        if (!mentionsIdentifier(corpus, field)) missing.push(`${typeName}.${field}`);
      }
    }

    expect(missing, `skills/steamharness-generator 未覆盖这些定义字段：${missing.join(", ")}`).toEqual([]);
  });

  // 这组断言来自一次真实排查：宿主（Desktop）把自己的 STEAMHARNESS_*_STORE_DIR 注入到
  // steamharness 助手的 shell，项目里的 CLI 因此读写宿主自己的本地存储；把项目钉到旧版本后，
  // 旧 CLI 在共享根目录里读到当前版本写下的条目，直接以存储格式错误失败，而文档
  // 既没说清本地检查要隔离存储，也没说清精确版本要从哪条通道取，排查被带偏了很久。
  it("documents local-run storage isolation and exact-version resolution", async () => {
    const corpus = await readSkillCorpus();
    for (const token of [
      "dist-tags", "--entry",
    ]) {
      expect(corpus, `skills/steamharness-generator 未覆盖本地运行必需的事实：${token}`).toContain(token);
    }
    expect(corpus, "解析精确版本时不得把 registry 的 latest 标签当作版本来源").toContain("不要用 `latest`");
  });

  it("requires purpose-specific avatars after scaffolding and shows a legible example", async () => {
    const skill = await readFile(path.join(skillRoot, "SKILL.md"), "utf8");
    const api = await readFile(path.join(skillRoot, "references/steamharness-api.md"), "utf8");
    expect(skill).toContain("默认设置项目和入口头像");
    expect(skill).toContain("脚手架生成的头像只是占位");
    expect(skill).toContain("尽量为项目和各入口选用不同的图标");
    expect(api).toContain("不要只换底色");
    expect(skill).not.toContain("项目卡片只在用户明确要求时写入");
    expect(api).not.toContain("只有用户明确要求品牌化展示信息时才写入");
    const example = api.match(/## 项目卡片[^]*?```json\s*([^]*?)```/u);
    expect(example).not.toBeNull();
    const { projectCard } = JSON.parse(example![1]);
    expect(projectCard.iconColor).toMatch(/^#[0-9a-f]{6}$/i);
    expect(projectCard.iconBackgroundColor).toMatch(/^#[0-9a-f]{6}$/i);
    expect(projectCard.iconColor.toLowerCase()).not.toBe(projectCard.iconBackgroundColor.toLowerCase());
  });

  it("keeps the generator scaffold able to produce publishable package metadata", async () => {
    const script = await readFile(path.join(skillRoot, "scripts", "create_workflow.py"), "utf8");
    for (const required of ["projectCard", "entries", "defaultEntry"]) {
      expect(script, `create_workflow.py 未生成 steamHarness.${required}`).toContain(required);
    }
  });

  it("generates Conversations with only the standard message input", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "workflow-standard-input-"));
    try {
      execFileSync("python3", [path.join(skillRoot, "scripts/create_workflow.py"), "standard-input", "--project-type", "bot", "--dir", directory], { encoding: "utf8" });
      const structure = inspectProjectStructure({ cwd: directory, projectName: "standard-input", projectDir: directory });
      expect(structure.diagnostics.violations).toEqual([]);
      expect(structure.params?.map(param => param.name)).toEqual(["provider", "model", "effort", "plan", "permissionPolicy"]);
      expect(structure.conversation?.durable?.enabled).toBe(true);
      const source = await readFile(path.join(directory, "index.ts"), "utf8");
      expect(source).toMatch(/steamharness\.defineBot\(\{\s*engine: "agent",/u);
      expect(await readFile(path.join(directory, "README.md"), "utf8")).toContain('steamharness run . -- --message "input text"');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  // Desktop 的 check-desktop-identity 会扫描它自己的 skill 副本，命中已移除的 App
  // 标识就直接失败。skill 内容随制品发布并被同步进 desktop，所以必须在发布前拦住，
  // 否则会在发布之后才由 desktop CI 报错。
  it("does not reintroduce removed App identity markers", async () => {
    const referencesDir = path.join(skillRoot, "references");
    const files = [
      path.join(skillRoot, "SKILL.md"),
      ...(await readdir(referencesDir)).filter((name) => name.endsWith(".md")).map((name) => path.join(referencesDir, name)),
      path.join(skillRoot, "scripts", "create_workflow.py"),
    ];
    const forbidden: Array<[string, RegExp]> = [
      ["package", /@steamharness\/app\b/u],
      ["environment", /\b(?:STEAMHARNESS_APP_[A-Z0-9_]*|APP_LOCAL_[A-Z0-9_]*)\b/u],
      ["config-file", /\bproject-app\.json\b/u],
      ["runtime-helper", /\b(?:workflow\.)?isApp\s*(?:\(|:)/u],
      ["runtime-marker", /STEAMHARNESS_RUNTIME_PLATFORM\s*=\s*["'`]?app\b/u],
      ["runtime-value", /\b(?:runtime|platform)\s*[:=]\s*["'`]app["'`]/u],
      ["compatibility", /\b(?:minAppVersion|appVersion)\b/u],
    ];

    const violations: string[] = [];
    for (const file of files) {
      const content = await readFile(file, "utf8");
      for (const [kind, pattern] of forbidden) {
        if (pattern.test(content)) violations.push(`${kind}: ${path.relative(root, file)}`);
      }
    }

    expect(violations, `skill 内容重新引入了已移除的 App 标识：${violations.join(", ")}`).toEqual([]);
  });
});
