import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentInput, AgentProjectOptions, AgentToolSet, McpServerConnection, NodeContext, ExecutorContext } from "steamharness";
import { installProjectRuntimeGlobal } from "steamharness/runtime-api";
import { createAgentRuntime, runSkillAction, withUserSettings } from "steamharness";
import { createDeveloperAssistantSystemPrompt } from "../assistant-prompt";

const temporary: string[] = [];
afterEach(async () => {
  installProjectRuntimeGlobal();
  vi.resetModules();
  vi.unstubAllEnvs();
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function loadHost(environment: Record<string, string> = {}, connection?: McpServerConnection) {
  vi.resetModules();
  const runtime = installProjectRuntimeGlobal();
  let options: AgentProjectOptions = {};
  let definition: import("steamharness").BotDefinition<any> | undefined;
  const connect = vi.fn(runtime.connectMcpServer);
  if (connection) connect.mockResolvedValue(connection);
  for(const [key,value] of Object.entries(environment)) vi.stubEnv(key,value);
  const getConfig = vi.fn((name: string) => environment[name]);
  const approve = vi.fn(runtime.createToolApprovalGate().approve).mockResolvedValue({ approved: true });
  globalThis.steamharness = {
    ...runtime,
    getConfig: getConfig as typeof runtime.getConfig,
    connectMcpServer: connect,
    createToolApprovalGate: () => ({ ...runtime.createToolApprovalGate(), approve }),
    defineBot: value => {
      definition = value;
      options = { ...value?.agent,
        createTools: value?.agent?.createTools ? context => value.agent!.createTools!(context, { prompt: "", errCode: 0, errMessage: "",
          agent: context.metadata?.agent,
          permissionPolicy: context.metadata?.studioControlPermissionPolicy as "workspace" | undefined } as never) : undefined,
        createSession: undefined,
      };
      return runtime.defineBot(value);
    },
  };
  const module = await import("../index");
  return { module, options, connect, approve, getConfig, async prepareInput(context: ExecutorContext, folderContext?: NodeContext["folderContext"]): Promise<AgentInput> {
    const input = await module.executor.createInput(context);
    return definition?.prepareInput ? definition.prepareInput(input, { ...context, folderContext } as never) : input;
  } };
}

describe("VS Code assistant host", () => {
  const definition = {
    id: "workflow-studio", command: [process.execPath, "/apps/cli/index.js", "mcp", "/apps/developer-assistant", "--entry", "studio-control"],
    inheritEnvironment: ["STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL", "STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN"],
  };

  it("offers Studio MCP tools with approvals, disabled-tool filtering and run-scoped cleanup", async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: "text", text: "opened" }], isError: false }));
    const close = vi.fn(async () => {});
    const connection = { id: "workflow-studio", tools: [
      { name: "studio_state", inputSchema: { type: "object", properties: {} } },
      { name: "open_file", inputSchema: { type: "object", properties: { filePath: { type: "string" } }, required: ["filePath"] } },
      { name: "get_entries", inputSchema: { type: "object", properties: { projectDir: { type: "string" } } } },
      { name: "get_kanban_diagnostics", inputSchema: { type: "object", properties: { input: { type: "string" } }, required: ["input"] } },
      { name: "legacy_desktop_tool", inputSchema: { type: "object" } },
    ], callTool, close };
    const host = await loadHost({ STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER: JSON.stringify(definition),
      STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL: "http://127.0.0.1:1/studio-control", STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN: "test-capability" }, connection);
    const context = { toolPermissions: { getTool: (name: string) => ({ enabled: name !== "workflow-studio_studio_state" }) } } as unknown as NodeContext;
    const deferred = await host.options.createTools!(context) as AgentToolSet;
    expect(host.connect).not.toHaveBeenCalled();
    expect(deferred.catalogs?.[0]?.allowedTools).not.toContain("workflow-studio_studio_state");
    const set = await deferred.catalogs![0]!.open();
    expect(set.tools.map(tool => tool.name)).toContain("workflow-studio_open_file");
    expect(set.tools.map(tool => tool.name)).not.toContain("workflow-studio_studio_state");
    expect(set.tools.map(tool => tool.name)).not.toContain("workflow-studio_legacy_desktop_tool");
    const tool = set.tools.find(tool => tool.name === "workflow-studio_open_file")!;
    await tool.execute("call", { filePath: "index.ts" });
    expect(host.approve).toHaveBeenCalledWith({ name: "workflow-studio_open_file", arguments: { filePath: "index.ts" } }, context);
    expect(callTool).toHaveBeenCalledWith("open_file", { filePath: "index.ts" }, undefined);
    const related = set.tools.find(tool => tool.name === "workflow-studio_get_entries")!;
    await related.execute("related", { projectDir: "projects/notes" });
    expect(host.approve).toHaveBeenCalledWith({ name: "workflow-studio_get_entries", arguments: { projectDir: "projects/notes" } }, context);
    expect(callTool).toHaveBeenCalledWith("get_entries", { projectDir: "projects/notes" }, undefined);
    const diagnostics = set.tools.find(tool => tool.name === "workflow-studio_get_kanban_diagnostics")!;
    const request = { input: JSON.stringify({ projectDir: "projects/notes", entryId: "map-2d" }) };
    await diagnostics.execute("runtime", request);
    expect(callTool).toHaveBeenCalledWith("get_kanban_diagnostics", request, undefined);
    expect(host.approve).toHaveBeenCalledWith({ name: "workflow-studio_get_kanban_diagnostics", arguments: request }, context);
    expect(host.connect).toHaveBeenCalledWith({ ...definition, environment: { STEAMHARNESS_STUDIO_CONTROL_PERMISSION_POLICY: "auto" } },
      expect.objectContaining({ env: expect.objectContaining({ STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN: "test-capability" }) }));
    await set.close!(); expect(close).toHaveBeenCalledOnce();
  });

  it("uses the conversation approval card for Store publication and only forwards approved requests", async () => {
    const gate = installProjectRuntimeGlobal().createToolApprovalGate();
    const callTool = vi.fn(async () => ({ content: [], isError: false }));
    const host = await loadHost({ STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER: JSON.stringify(definition) }, {
      id: "workflow-studio", tools: [{ name: "publish_store_project", inputSchema: { type: "object", properties: { input: { type: "string" } } } }],
      callTool, close: async () => {},
    });
    host.approve.mockImplementation(gate.approve);
    const publish = host.module.executor.tools!.find(tool => tool.name === "workflow-studio_publish_store_project")!;
    expect(publish).toMatchObject({ enabled: true, autoApprove: false, approvalMode: "always" });
    const requestInput = vi.fn(async () => {});
    let approved: boolean | undefined;
    let autoApprove = false;
    const context = {
      metadata: { studioControlPermissionPolicy: "workspace", runId: "store" },
      toolPermissions: { requiresUserApproval: false, getTool: () => ({ ...publish, autoApprove }) },
      userInput: { requestInput, getResolvedInput: async () => approved === undefined ? undefined : { values: { approved } } },
    } as unknown as NodeContext;
    const catalog = await host.options.createTools!(context) as AgentToolSet;
    const set = await catalog.catalogs![0]!.open();
    const fields = { projectDir: ".", action: "saveProfile", title: "Notes", description: "Read notes", usesSystemAI: false };
    const args = { input: JSON.stringify(fields) };
    const execute = () => set.tools[0]!.execute("publish", args);
    try {
      await expect(execute()).rejects.toThrow(/waiting for approval/);
      expect(requestInput).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({
        type: "tool-approval", toolName: publish.name, toolArguments: fields,
      }) }));
      approved = false;
      await expect(execute()).rejects.toThrow(/rejected/);
      expect(callTool).not.toHaveBeenCalled();
      approved = true;
      await execute();
      expect(callTool).toHaveBeenCalledWith("publish_store_project", args, undefined);
      approved = undefined;
      autoApprove = true;
      await execute();
      expect(callTool).toHaveBeenCalledTimes(2);
      expect(requestInput).toHaveBeenCalledTimes(1);
    } finally { await set.close!(); }
  });

  it("removes injected capability credentials from coding-tool shell environments", async () => {
    vi.stubEnv("STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER", JSON.stringify(definition));
    vi.stubEnv("STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL", "http://127.0.0.1:1/studio-control");
    vi.stubEnv("STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN", "test-capability");
    const host = await loadHost(Object.fromEntries(definition.inheritEnvironment.map(key => [key, process.env[key]!])));
    expect(process.env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN).toBeUndefined();
    expect(process.env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL).toBeUndefined();
    expect(process.env.STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER).toBeUndefined();
    expect(host.connect).not.toHaveBeenCalled();
  });

  it("only offers Studio queries while planning, even under Auto approve", async () => {
    const names = ['studio_state', 'get_entries', 'manage_configurations', 'import_local_project', 'publish_store_project', 'set_theme', 'open_terminal'];
    const host = await loadHost({ STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER: JSON.stringify(definition) }, {
      id: 'workflow-studio', tools: names.map(name => ({ name, inputSchema: { type: 'object', properties: {} } })),
      callTool: vi.fn(), close: async () => {},
    });
    for (const agent of ['plan', 'build']) {
      const ctx = { metadata: { studioControlPermissionPolicy: 'auto', agent } } as unknown as NodeContext;
      const set = await host.options.createTools!(ctx) as AgentToolSet;
      const catalog = set.catalogs![0]!;
      const tools = await catalog.open();
      try {
        const expected = (agent === 'plan' ? ['studio_state', 'get_entries'] : names).map(name => `workflow-studio_${name}`);
        expect(tools.tools.map(tool => tool.name)).toEqual(expected);
        expect(catalog.allowedTools).toEqual(expect.arrayContaining(expected));
        if (agent === 'plan') expect(catalog.allowedTools).not.toContain('workflow-studio_manage_configurations');
        expect(host.connect.mock.calls.at(-1)![0].environment?.STEAMHARNESS_STUDIO_CONTROL_PERMISSION_POLICY).toBe(agent === 'plan' ? 'read-only' : 'auto');
      } finally { await tools.close?.(); }
    }
  });

  it("keeps Store queries discoverable and hides Store mutations in read-only sessions", async () => {
    const host = await loadHost({ STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER: JSON.stringify(definition) });
    for (const policy of ["read-only", "workspace", "auto"]) {
      const context = { metadata: { studioControlPermissionPolicy: policy } } as unknown as NodeContext;
      const set = await host.options.createTools!(context) as AgentToolSet;
      const names = set.catalogs![0]!.allowedTools;
      for (const name of ["search_store_projects", "get_store_project", "get_store_status"]) expect(names).toContain(`workflow-studio_${name}`);
      for (const name of ["download_store_project", "update_store_project", "publish_store_project", "create_local_project", "import_local_project"]) {
        expect(names?.includes(`workflow-studio_${name}`)).toBe(policy !== "read-only");
      }
    }
    const prompt = createDeveloperAssistantSystemPrompt({ schemaVersion: 2, primaryTarget: { kind: "folder", folderId: "file:///project" }, roots: [], warnings: [] });
    expect(prompt).toContain("workflow-studio_publish_store_project");
    expect(prompt).toContain("workflow-studio_create_local_project");
    expect(prompt).toContain("create the minimal Studio starter FIRST");
    expect(prompt).toContain("~/Documents/steamharness-projects");
    expect(prompt).toContain("Never put new projects in .steamharness");
    expect(host.module.executor.tools!.find(tool => tool.name === "workflow-studio_create_local_project")).toMatchObject({ enabled: true, autoApprove: false });
    expect(prompt).toContain("workflow-studio_import_local_project");
    expect(host.module.executor.tools!.find(tool => tool.name === "workflow-studio_import_local_project")).toMatchObject({ enabled: true, autoApprove: false, approvalMode: "always" });
    expect(prompt).toContain("without waiting for profile approval");
    expect(prompt).toContain("readyToList");
    expect(prompt).toContain("code.approvalValid=false");
    expect(prompt).toContain("Never perform the final listing");
  });

  it("rejects legacy server identities and inline capability secrets before connecting", async () => {
    for (const invalid of [{ ...definition, id: "workflow-desktop" }, { ...definition, environment: { STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN: "secret" } }]) {
      const host = await loadHost({ STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER: JSON.stringify(invalid) });
      await expect(host.options.createTools!({} as NodeContext)).rejects.toThrow();
      expect(host.connect).not.toHaveBeenCalled();
    }
  });

  it("closes the connection if the server publishes an unusable tool schema", async () => {
    const close = vi.fn(async () => {});
    const host = await loadHost({ STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER: JSON.stringify(definition) }, {
      id: "workflow-studio", tools: [{ name: "studio_state", inputSchema: null }], close,
      callTool: async () => ({ content: [], isError: false }),
    });
    const set = await host.options.createTools!({} as NodeContext) as AgentToolSet;
    expect(host.connect).not.toHaveBeenCalled();
    await expect(set.catalogs![0]!.open()).rejects.toThrow("schema");
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([undefined, "vscode"])("declares Core skill roots without a Desktop MCP process for host %s", async (value) => {
    const host = await loadHost({
      ...(value === undefined ? {} : { STEAMHARNESS_DEVELOPER_ASSISTANT_HOST: value }),
      STEAMHARNESS_DESKTOP_CONTROL_MCP_SERVER: "invalid legacy control configuration",
      STEAMHARNESS_DESKTOP_CONTROL_PROXY_URL: "http://127.0.0.1:1",
      STEAMHARNESS_DESKTOP_CONTROL_PROXY_TOKEN: "legacy-test-token",
    });
    const tools = await host.options.createTools!({} as NodeContext) as AgentToolSet;
    expect(tools.tools.map((tool) => tool.name)).toEqual([
      "workflow-ui_present_card",
    ]);
    expect(host.connect).not.toHaveBeenCalled();
    expect(host.getConfig.mock.calls.every(([name]) => !name.startsWith("STEAMHARNESS_DESKTOP_CONTROL"))).toBe(true);
    expect(tools.close).toBeUndefined();
    expect(host.options.skills?.directories).toEqual([path.resolve(import.meta.dirname, "..", "skills")]);
    const result = await runSkillAction(host.options.skills!.directories, { action: "list" });
    expect(JSON.stringify(result)).toContain("steamharness-generator");
    const disabled = await host.options.createTools!({
      toolPermissions: { getTool: (name: string) => ({ enabled: name !== "skill" }) },
    } as unknown as NodeContext) as AgentToolSet;
    expect(disabled.tools.some((tool) => tool.name === "skill")).toBe(false);
  });

  it("binds input and its prompt only to the independent scope supplied by the host", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "assistant-vscode-"));
    temporary.push(root);
    const primaryTarget = { kind: "folder", folderId: "current-folder" };
    const manifest = { schemaVersion: 2, primaryTarget, warnings: [], roots: [
      { target: primaryTarget, name: "Current <project>", rootPath: root, role: "primary", depth: 0 },
      { target: { kind: "folder", folderId: "linked-folder" }, name: "Linked", rootPath: path.join(root, "linked"), role: "linked", depth: 1 },
    ] };
    const manifestPath = path.join(root, "manifest.json");
    await writeFile(manifestPath, JSON.stringify(manifest));
    const host = await loadHost({ STEAMHARNESS_DEVELOPER_ASSISTANT_HOST: "vscode",
      STEAMHARNESS_DEVELOPER_ASSISTANT_WORKDIR: root,
      STEAMHARNESS_DEVELOPER_ASSISTANT_WORKSPACE_MANIFEST: manifestPath,
    });
    const executor = host.module.executor as unknown as { createInput(context: ExecutorContext): Promise<AgentInput> };
    const input = await withUserSettings({ agent: { permissionPolicy: "workspace" } }, () => host.prepareInput({ args: ["--message", "Read my project"],
      paramValues: { provider: "system", model: "model", plan: "true", permissionPolicy: "workspace" },
    } as unknown as ExecutorContext));
    expect(input).toMatchObject({ errCode: 0, errMessage: "", prompt: "Read my project", workdir: root,
      allowedDirectories: [root, path.join(root, "linked")], agent: "plan", permissionPolicy: "workspace" });
    expect(input.systemPrompt).toContain("Studio VS Code");
    expect(input.systemPrompt).toContain("Core coding tools");
    expect(input.systemPrompt).toContain("call the skill tool with action=list");
    expect(input.systemPrompt).toContain("run independently from any project opened in the editor");
    expect(input.systemPrompt).toContain("Do not infer additional roots from folders opened in VS Code");
    expect(input.systemPrompt).toContain("Use get_entries");
    expect(input.systemPrompt).toContain("includeModelCatalog:true");
    expect(input.systemPrompt).toContain("Read the same profile back to confirm the save");
    expect(input.systemPrompt).toContain("Never guess a credentialId");
    expect(input.systemPrompt).not.toContain("Workspace-specific recovery policy");
    expect(input.systemPrompt).not.toContain("call create_cloud_app");
    expect(input.systemPrompt).toContain("Current \\u003cproject\\u003e");
    expect(createDeveloperAssistantSystemPrompt(manifest as Parameters<typeof createDeveloperAssistantSystemPrompt>[0]))
      .toContain("Studio VS Code");
  });

  it("uses the folder Bot directory without inheriting a legacy workspace", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "assistant-folder-bot-"));
    temporary.push(base);
    const directory = path.join(base, "selected"), other = path.join(base, "other");
    await Promise.all([mkdir(directory), mkdir(other)]);
    const host = await loadHost({ STEAMHARNESS_DEVELOPER_ASSISTANT_WORKDIR: other,
      STEAMHARNESS_DEVELOPER_ASSISTANT_WORKSPACE_MANIFEST: path.join(other, "stale-manifest.json") });
    const input = await host.prepareInput({ projectName: "developer-assistant", projectDir: import.meta.dirname,
      args: ["--message", "Read my project"], paramValues: {}, config: {}, abortSignal: new AbortController().signal }, { directory });
    expect(input).toMatchObject({ workdir: directory, allowedDirectories: [directory] });
    expect(input.systemPrompt).toContain(directory);
    expect(input.systemPrompt).not.toContain(other);
  });

  it("uses the absolute Core workdir as its only root when launched without a Studio workspace", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "assistant-standalone-"));
    temporary.push(directory);
    const host = await loadHost({ STEAMHARNESS_DEVELOPER_ASSISTANT_WORKDIR: "", STEAMHARNESS_DEVELOPER_ASSISTANT_WORKSPACE_MANIFEST: "" });
    const input = await host.prepareInput({ args: ["--message", "Plan", "--workdir", directory], paramValues: {} } as unknown as ExecutorContext);
    expect(input).toMatchObject({ workdir: directory, allowedDirectories: [directory] });
    expect(input.systemPrompt).toContain(directory);
    vi.stubEnv("STEAMHARNESS_DEVELOPER_ASSISTANT_WORKDIR", directory);
    await expect(host.prepareInput({ args: [], paramValues: {} } as unknown as ExecutorContext)).rejects.toThrow(/manifest/);
  });

  it.each(["conversation", "openai"])("inherits the user policy for %s input and rejects per-turn permission overrides", async kind => {
    const root = await mkdtemp(path.join(tmpdir(), "assistant-permission-"));
    temporary.push(root);
    const target = { kind: "folder", folderId: "primary" };
    const manifestPath = path.join(root, "manifest.json");
    await writeFile(manifestPath, JSON.stringify({ schemaVersion: 2, primaryTarget: target, warnings: [],
      roots: [{ target, name: "Primary", rootPath: root, role: "primary", depth: 0 }],
    }));
    const host = await loadHost({ STEAMHARNESS_DEVELOPER_ASSISTANT_WORKDIR: root, STEAMHARNESS_DEVELOPER_ASSISTANT_WORKSPACE_MANIFEST: manifestPath });
    const executor = host.module.executor as unknown as {
      createInput(context: ExecutorContext): Promise<AgentInput>;
      createContext(context: ExecutorContext): Partial<NodeContext>;
    };
    const hostInput = kind === "openai" ? {
      kind: "openai.responses", requestId: "req_test", responseId: "resp_test",
      projectId: "a3aca697-b086-459b-84e4-d357ad2d9fb2", model: "provider/model",
      messages: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Read my project" }] }],
      settings: {},
    } : undefined;
    for (const userPolicy of ["read-only", "workspace", "auto"] as const) for (const permissionPolicy of [undefined, "inherit", "read-only", "workspace", "auto"] as const) {
      const context = { args: ["--message", "Read my project"],
        paramValues: permissionPolicy === undefined ? {} : { permissionPolicy }, hostInput,
      } as unknown as ExecutorContext;
      const input = await withUserSettings({ agent: { permissionPolicy: userPolicy } }, () => host.prepareInput(context));
      const expected = permissionPolicy === undefined || permissionPolicy === "inherit" ? userPolicy : permissionPolicy;
      expect(input.permissionPolicy).toBe(expected);
      if (input.permissionPolicy === "auto") {
        expect(input.systemPrompt).toContain("including absolute paths outside the workspace");
        expect(input.systemPrompt).not.toContain("Never access files outside those roots");
      } else expect(input.systemPrompt).toContain("Never access files outside those roots");
    }
    const context = { args: ["--message", "Read my project"], paramValues: {}, hostInput } as unknown as ExecutorContext;
    expect((await host.prepareInput(context)).permissionPolicy).toBe("auto");
  });

  it.each(["read-only", "workspace", "auto"])("passes the run's %s policy to MCP without accepting a configured override", async permissionPolicy => {
    const connection = { id: "workflow-studio", tools: [], close: async () => {}, callTool: async () => ({ content: [], isError: false }) };
    const host = await loadHost({ STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER: JSON.stringify({ ...definition,
      environment: { STEAMHARNESS_STUDIO_CONTROL_PERMISSION_POLICY: "auto" },
    }) }, connection);
    const deferred = await host.options.createTools!({ metadata: { studioControlPermissionPolicy: permissionPolicy } } as unknown as NodeContext) as AgentToolSet;
    expect(host.connect).not.toHaveBeenCalled();
    const tools = await deferred.catalogs![0]!.open();
    expect(host.connect).toHaveBeenCalledWith(expect.objectContaining({ environment: { STEAMHARNESS_STUDIO_CONTROL_PERMISSION_POLICY: permissionPolicy } }), expect.anything());
    await tools.close!();
  });

  it.each(["auto", "workspace"] as const)("enforces %s file access through Core coding tools for the assistant's actual input", async permissionPolicy => {
    const base = await mkdtemp(path.join(tmpdir(), "assistant-files-")); temporary.push(base);
    const root = path.join(base, "primary"), outside = path.join(base, "outside");
    await mkdir(root); await mkdir(outside);
    const existing = path.join(outside, "existing.txt"), created = path.join(outside, "created.txt");
    await writeFile(existing, "before");
    const target = { kind: "folder", folderId: "primary" }, manifestPath = path.join(base, "manifest.json");
    await writeFile(manifestPath, JSON.stringify({ schemaVersion: 2, primaryTarget: target, warnings: [],
      roots: [{ target, name: "Primary", rootPath: root, role: "primary", depth: 0 }],
    }));
    const host = await loadHost({ STEAMHARNESS_DEVELOPER_ASSISTANT_WORKDIR: root, STEAMHARNESS_DEVELOPER_ASSISTANT_WORKSPACE_MANIFEST: manifestPath });
    const executor = host.module.executor as unknown as { createInput(context: ExecutorContext): Promise<AgentInput> };
    const input = await withUserSettings({ agent: { permissionPolicy: permissionPolicy === "auto" ? "workspace" : "auto" } }, () => host.prepareInput({ args: ["--message", "Use the external fixture files"],
      paramValues: { permissionPolicy },
    } as unknown as ExecutorContext));
    const ai = await import("@earendil-works/pi-ai");
    const faux = ai.fauxProvider({ models: [{ id: "fixture", name: "Fixture", reasoning: false, contextWindow: 32_000, maxTokens: 1_000 }] });
    const models = ai.createModels(); models.setProvider(faux.provider);
    const calls = [
      ["read", { path: existing }], ["write", { path: created, content: "created" }],
      ["edit", { path: existing, edits: [{ oldText: "before", newText: "after" }] }],
      ["grep", { path: outside, pattern: "after" }], ["ls", { path: outside }],
    ] as const;
    faux.setResponses([...calls.map(([name, args]) => () => ai.fauxAssistantMessage([ai.fauxToolCall(name, args)], { stopReason: "toolUse" })),
      () => ai.fauxAssistantMessage([ai.fauxText("done")])]);
    // The pinned upstream fixture and bundled Core declarations have separate transcript brands.
    const runtime = await createAgentRuntime({ models: models as unknown as NonNullable<AgentProjectOptions["models"]>, provider: "faux", model: "fixture", workdir: root });
    const results = [];
    try {
      for await (const event of runtime.run(input)) if (event.type === "tool" && event.phase === "end") results.push(event);
    } finally { await runtime.close(); }
    expect(results).toHaveLength(calls.length);
    expect(results.every(event => event.isError === (permissionPolicy === "workspace"))).toBe(true);
    expect(await readFile(existing, "utf8")).toBe(permissionPolicy === "auto" ? "after" : "before");
    if (permissionPolicy === "auto") expect(await readFile(created, "utf8")).toBe("created");
    else await expect(readFile(created, "utf8")).rejects.toThrow();
  });

  it.each(["desktop", "unknown"])("rejects unsupported host %s", async (value) => {
    const unknown = await loadHost({ STEAMHARNESS_DEVELOPER_ASSISTANT_HOST: value });
    await expect(unknown.options.createTools!({} as NodeContext)).rejects.toThrow("Unsupported assistant host");
  });
});
