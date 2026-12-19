import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { installProjectRuntimeGlobal } from "steamharness/runtime-api";

it.each(["workspace", "read-only", "auto"])("exposes the Workflow through real stdio MCP with the %s policy and authenticated host", async permissionPolicy => {
  const calls: unknown[] = [];
  const token = "isolated-mcp-test-token";
  const home = await mkdtemp(path.join(tmpdir(), "studio-control-mcp-"));
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push(JSON.parse(Buffer.concat(chunks).toString()));
    response.setHeader("Content-Type", "application/json");
    if (request.headers.authorization !== `Bearer ${token}`) { response.writeHead(403); response.end(JSON.stringify({ ok: false })); return; }
    response.end(JSON.stringify({ ok: true, value: { marker: "studio-mcp-result" } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test address");
  const runtime = installProjectRuntimeGlobal();
  const cliManifest = createRequire(import.meta.url).resolve("@steamharness/cli/package.json");
  const cli = JSON.parse(await readFile(cliManifest, "utf8"));
  const keys = ["STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL", "STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN"];
  let connection;
  try {
    connection = await runtime.connectMcpServer({
      id: "workflow-studio", command: [process.execPath, path.resolve(path.dirname(cliManifest), cli.bin["steamharness"]), "mcp", path.resolve(import.meta.dirname, "../.."), "--entry", "studio-control"],
      inheritEnvironment: keys,
      environment: { HOME: home, USERPROFILE: home, STEAMHARNESS_STUDIO_CONTROL_PERMISSION_POLICY: permissionPolicy },
    }, { allowedInheritedEnvKeys: keys, env: {
      STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL: `http://127.0.0.1:${address.port}/studio-control`, STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN: token,
    } });
    expect(connection.tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
      "get_configurations", "manage_configurations", "open_configurations", "studio_state", "get_entries", "open_file", "get_diagnostics", "get_kanban_diagnostics", "set_theme", "open_terminal", "show_view",
    ]));
    const configurationInput = {storage:"local",projectDir:"/workspace",export:true};
    await connection.callTool("get_configurations", {input:JSON.stringify(configurationInput)});
    expect(calls).toContainEqual({operation:"studio.configurations.get",input:configurationInput,permissionPolicy});
    const result = await connection.callTool("studio_state", {});
    expect(result.isError).toBe(false);
    expect(JSON.stringify(result.content)).toContain("studio-mcp-result");
    expect(calls).toContainEqual({ operation: "studio.state.get", input: {}, permissionPolicy });
    await connection.callTool("open_file", { filePath: "index.ts", line: 2, column: 3 });
    expect(calls).toContainEqual({ operation: "studio.file.open", input: { filePath: "index.ts", line: 2, column: 3 }, permissionPolicy });
    const related = await connection.callTool("get_entries", { projectDir: "projects/notes" });
    expect(related.isError).toBe(false);
    expect(JSON.stringify(related.content)).toContain("studio-mcp-result");
    expect(calls).toContainEqual({ operation: "studio.entries.get", input: { projectDir: "projects/notes" }, permissionPolicy });
    for (const [tool, input, operation] of [
      ["search_store_projects", { query: "notes", page: 2 }, "studio.store.search"],
      ["get_store_project", { entryId: "store" }, "studio.store.get"],
      ["get_store_status", { projectDir: "." }, "studio.store.status"],
      ["download_store_project", { entryId: "store", version: "1.2.3", parentDir: "projects" }, "studio.store.download"],
      ["update_store_project", { projectDir: "notes", entryId: "store" }, "studio.store.update"],
      ["publish_store_project", { input: JSON.stringify({ action: "saveProfile", projectDir: ".", title: "Notes", description: "Description", usesSystemAI: false }) }, "studio.store.publish"],
      ["get_kanban_diagnostics", {input:JSON.stringify({projectDir:"/workspace",entryId:"map-2d",call:{instanceId:"page",configurationId:"config",method:"map.getInfo",args:{}}})}, "studio.kanban.diagnostics"],
      ["get_entries", {}, "studio.entries.get"],
      ["create_local_project", { name: "notes", templateId: "kanban-starter" }, "studio.project.create"],
      ["import_local_project", { projectDir: "projects/notes", projectId: "notes" }, "studio.project.import"],
      ["get_diagnostics", {}, "studio.diagnostics.get"],
      ["get_diagnostics", { filePath: "index.ts" }, "studio.diagnostics.get"],
      ["set_theme", { theme: "Dark" }, "studio.theme.set"],
      ["open_terminal", {}, "studio.terminal.open"],
      ["open_terminal", { cwd: "src" }, "studio.terminal.open"],
      ["show_view", { view: "explorer" }, "studio.view.show"],
    ] as const) {
      const response = await connection.callTool(tool, input);
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      expect(calls).toContainEqual({ operation, input: "input" in input ? JSON.parse(input.input) : input, permissionPolicy });
    }
  } finally {
    await connection?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);
