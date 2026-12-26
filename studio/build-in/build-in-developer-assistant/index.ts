const readHostEnvironment = (key: string) => process.env[key];
import path from "node:path";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type {
  AgentInput,
  AgentToolSet,
} from "steamharness";
import { createDeveloperAssistantSystemPrompt, type DeveloperAssistantHost } from "./assistant-prompt";
import { steamharness } from "./workflow-runtime";
import { loadDeveloperAssistantWorkspaceManifest, parseDeveloperAssistantWorkspaceManifest } from "./workspace-manifest";
import { createStudioControlTools } from "./studio-control-mcp";
import type {
  DeveloperAssistantPermissionPolicy,
} from "./interface";

const ASSISTANT_WORKDIR_ENV = "STEAMHARNESS_DEVELOPER_ASSISTANT_WORKDIR";
const ASSISTANT_WORKSPACE_MANIFEST_ENV = "STEAMHARNESS_DEVELOPER_ASSISTANT_WORKSPACE_MANIFEST";
const DEFAULT_DEVELOPER_ASSISTANT_PERMISSION_POLICY = "inherit";
const STEAMHARNESS_NAME = "developer-assistant";
const bundledSkills = path.resolve(import.meta.dirname, "../../../skills");
const SKILLS_DIRECTORY = path.basename(path.dirname(import.meta.dirname)) === "entries" && existsSync(bundledSkills)
  ? bundledSkills : path.join(import.meta.dirname, "skills");

// One gate for the process: it is stateless apart from the run it is handed,
// and every tool it guards is addressed by the id the host granted.
const toolApproval = steamharness.createToolApprovalGate();

/**
 * Core owns the whole pipeline — input parsing, the agent stream, approval
 * pauses, compaction, output items, token usage and the conversation write.
 *
 * What is left here is the assistant's identity: the workspace it was pointed
 * at, the persona that workspace implies, and the capabilities Studio offers.
 */

/** Core supplies execution and output; this declaration supplies the assistant's tools and workspace input. */
export const executor = steamharness.defineBot<AgentInput>({
  engine: "agent",
  name: STEAMHARNESS_NAME,
  agent: {
  modelSource: "user-settings",
  skills: { directories: [SKILLS_DIRECTORY] },
  session: { subagents: { tools: ["read", "grep", "find", "ls", "skill"] }, planFork: "asOf", toolSearch: {} },
  async createTools(context, input): Promise<AgentToolSet> {
    readAssistantHost();
    const approve = async (toolId: string, args: unknown): Promise<void> => {
      // The Store workflow transports its fields in a JSON string. Show them as fields in the approval card.
      const approvalArgs = toolId === "workflow-studio_publish_store_project" && args && typeof args === "object"
        && "input" in args && typeof args.input === "string" ? JSON.parse(args.input) : args;
      await toolApproval.approve({ name: toolId, arguments: approvalArgs }, context);
    };

    // Offer only capability tools used by the assistant.
    const capabilityToolIdsToOffer = new Set([
      "workflow-ui_present_card",
    ]);
    const capabilities = (await steamharness.createProjectCapabilityTools({
      context,
      approve,
    })).filter((tool) => capabilityToolIdsToOffer.has(tool.name));
    const control = await createStudioControlTools(approve,
      readDeveloperAssistantPermissionPolicy(input.permissionPolicy),
      toolId => context.toolPermissions?.getTool(toolId)?.enabled !== false, input.agent === "plan");

    const offered = [...capabilities, ...control.tools].filter(
      (tool) => context.toolPermissions?.getTool(tool.name)?.enabled !== false,
    );
    return { tools: offered, ...(control.catalogs ? { catalogs: control.catalogs } : {}) };
  },
},
  conversation: {
    commands: [
      { command: "export", label: "Export conversation", localizedLabel: { "zh-CN": "导出对话" },
        description: "Export the complete current conversation.", localizedDescription: { "zh-CN": "导出当前会话的全部对话内容。" }, action: { kind: "export" } },
      { command: "compact", label: "Summarize context", localizedLabel: { "zh-CN": "上下文总结" },
        description: "Summarize the agent context now.", localizedDescription: { "zh-CN": "立即总结 Agent 上下文。" }, action: { kind: "prompt", text: "/compact" } },
    ],
    footer: [{ text: "Plan mode", localizedText: { "zh-CN": "Plan 模式" }, when: { param: "plan", value: "true" } }],
    userInput: { effects: [{ when: { type: "agent-plan-approval", values: { decision: "approve" } }, params: { plan: "false" } }] },
    folderSelection: { enabled: true },
    attachments: { images: true },

  },
  tools: [
    { name: "tool_search", label: "Find tools", description: "Discover tools in the authorized project catalogs.", enabled: true, autoApprove: true },
    { name: "codemode", label: "Code Mode", description: "Compose authorized tools in an isolated QuickJS script when enabled by the host.", enabled: true, autoApprove: true },
    { name: "update_plan", label: "Task plan", description: "Save task steps and progress in this conversation.", enabled: true, autoApprove: true },
    { name: "subagent", label: "Delegate task", description: "Delegate a task with the project's restricted read-only tools.", enabled: true, autoApprove: true },
    { name: "workflow-studio_get_configurations", label: "Project configurations", description: "Query or export local/Server project configurations with the panel closed. For AI model setup pass includeModelCatalog:true to a normal query for the entry to get system model references without keys.", enabled: true, autoApprove: true },
    { name: "workflow-studio_manage_configurations", label: "Manage project configurations", description: "Create, copy, rename, select or delete profiles; set/clear values; manage custom fields and import complete configurations with revision checks; authorized authors can manage publication.save drafts, field and JSON Pointer permissions. Downloaders only edit allowed personal values.", enabled: true, autoApprove: false },
    { name: "workflow-studio_open_configurations", label: "Open project configurations", description: "Display the configuration panel for a specific project and storage.", enabled: true, autoApprove: false },
    { name: "workflow-studio_studio_state", label: "Studio state", description: "Read the current Studio workspace, editor and supported capabilities.", enabled: true, autoApprove: true },
    { name: "workflow-studio_get_entries", label: "Project entries", description: "Read the permitted aggregate project identity and registered entry IDs, names and types.", enabled: true, autoApprove: true },
    { name: "workflow-studio_create_local_project", label: "Create local project", description: "Create a new local source project using a Studio starter template, by default in Documents/steamharness-projects. Does not import, install or run it.", enabled: true, autoApprove: false },
    { name: "workflow-studio_import_local_project", label: "Import local project", description: "Add a verified local source project to the current Studio library without running it.", enabled: true, autoApprove: false, approvalMode: "always" },
    { name: "workflow-studio_get_diagnostics", label: "Studio diagnostics", description: "Read errors and warnings within the selected permission policy's file scope.", enabled: true, autoApprove: true },
    { name: "workflow-studio_get_kanban_diagnostics", label: "Kanban runtime diagnostics", description: "Read the open Kanban preview's configuration, bridge failures and registered readOnly page methods; query actual image readiness without changing project data.", enabled: true, autoApprove: true },
    { name: "workflow-studio_open_file", label: "Open file in Studio", description: "Open a permitted file and reveal a line and column.", enabled: true, autoApprove: false },
    { name: "workflow-studio_set_theme", label: "Studio theme", description: "Change the installed VS Code color theme.", enabled: true, autoApprove: false },
    { name: "workflow-studio_open_terminal", label: "Studio terminal", description: "Open a terminal in a permitted directory without executing commands.", enabled: true, autoApprove: false },
    { name: "workflow-studio_show_view", label: "Studio view", description: "Show Explorer, Search, Source Control, Terminal or steamharness assistant.", enabled: true, autoApprove: false },
    { name: "workflow-studio_search_store_projects", label: "Search Store projects", description: "Browse or search the Studio Store catalog by keyword and project type.", enabled: true, autoApprove: true },
    { name: "workflow-studio_get_store_project", label: "Store project details", description: "Read a Store listing, versions, download availability and permitted local installations.", enabled: true, autoApprove: true },
    { name: "workflow-studio_get_store_status", label: "Store project status", description: "Check a local project's Store binding, profile and code reviews or available updates.", enabled: true, autoApprove: true },
    { name: "workflow-studio_download_store_project", label: "Download Store project", description: "Download and import a Store version as a new local project.", enabled: true, autoApprove: false },
    { name: "workflow-studio_update_store_project", label: "Update Store project", description: "Update one selected Store installation to the latest newer version.", enabled: true, autoApprove: false },
    { name: "workflow-studio_publish_store_project", label: "Publish Store project", description: "Apply for Store publication, save a draft and submit profile and code for independent reviews. The user confirms listing in the Console.", enabled: true, autoApprove: false, approvalMode: "always" },
    {
      name: "workflow-ui_present_card",
      label: "Conversation resource card",
      description: "Show, update, pin, or remove a file, browser, project or Kanban resource card in the conversation.",
      enabled: true,
      autoApprove: true,
    },
    {
      name: "skill",
      label: "List and read skill guides",
      description: "Browse the task guides bundled with steamharness assistant.\nlist: list skill names, descriptions and files.\nread: set skill to a listed name; omit path for SKILL.md, or supply a relative reference path such as references/task-map.md. Continue truncated pages with offset=nextOffset until truncated=false.\nRead the guide before following its steps. The bundled steamharness-generator covers SteamHarness project development. File edits and commands use the corresponding tools and permissions.",
      enabled: true,
      autoApprove: true,
    },
    {
      name: "read",
      label: "Read",
      description: "Read a text file within the selected permission policy's file scope.",
      enabled: true,
      autoApprove: true,
    },
    {
      name: "write",
      label: "Write",
      description: "Create or overwrite a file within the selected permission policy's file scope.",
      enabled: true,
      autoApprove: true,
    },
    {
      name: "edit",
      label: "Edit",
      description: "Change a permitted file by exact text block.",
      enabled: true,
      autoApprove: true,
    },
    {
      name: "bash",
      label: "Shell",
      description: "Run a shell command in the workspace (as the host process; the working directory is not a sandbox).",
      enabled: true,
      autoApprove: true,
    },
    {
      name: "grep",
      label: "Search",
      description: "Search file contents by regular expression.",
      enabled: true,
      autoApprove: true,
    },
    {
      name: "find",
      label: "Find files",
      description: "Find files by path substring.",
      enabled: true,
      autoApprove: true,
    },
    {
      name: "ls",
      label: "List",
      description: "List a directory.",
      enabled: true,
      autoApprove: true,
    },
  ],

  async prepareInput(input, context) {
    const hostWorkdir = (readHostEnvironment(ASSISTANT_WORKDIR_ENV) ?? "").trim();
    const manifestPath = readHostEnvironment(ASSISTANT_WORKSPACE_MANIFEST_ENV)?.trim();
    const workdir = context.folderContext?.directory ?? (hostWorkdir || input.workdir);
    if (!workdir || !path.isAbsolute(workdir) || (manifestPath && !hostWorkdir && !context.folderContext)) {
      throw new steamharness.HarnessError({ type: "input_validation", message: "steamharness 助手缺少有效的工作目录。请更新项目运行时或重新选择工作区。" });
    }
    const target = { kind: "folder", folderId: pathToFileURL(workdir).href };
    const singleRoot = context.folderContext || (!manifestPath && !hostWorkdir);
    const manifest = singleRoot ? parseDeveloperAssistantWorkspaceManifest({
      schemaVersion: 2, primaryTarget: target, warnings: [], roots: [{ target, rootPath: workdir,
        name: path.basename(workdir) || workdir, role: "primary", depth: 0 }],
    }, workdir) : await loadDeveloperAssistantWorkspaceManifest(workdir, manifestPath);
    const permissionPolicy = readDeveloperAssistantPermissionPolicy(input.permissionPolicy);
    return { ...input, workdir, permissionPolicy,
      allowedDirectories: [workdir, ...manifest.roots.filter(root => root.role === "linked").map(root => root.rootPath)],
      systemPrompt: createDeveloperAssistantSystemPrompt(manifest, readAssistantHost(), permissionPolicy) };
  },
});

export default executor;

function readAssistantHost(): DeveloperAssistantHost {
  const host = (readHostEnvironment("STEAMHARNESS_DEVELOPER_ASSISTANT_HOST") ?? "vscode").trim();
  if (host === "vscode") return host;
  throw new steamharness.HarnessError({ type: "input_validation", message: `Unsupported assistant host: ${host}` });
}

function readParamString(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function readDeveloperAssistantPermissionPolicy(
  value: string | string[] | undefined,
): DeveloperAssistantPermissionPolicy {
  const policy = readParamString(value) ?? DEFAULT_DEVELOPER_ASSISTANT_PERMISSION_POLICY;
  if (policy === "inherit") return steamharness.getUserSettings().agent.permissionPolicy;
  if (policy === "read-only" || policy === "workspace" || policy === "auto") return policy;
  throw new Error(`Invalid tool permission policy: ${policy}`);
}
