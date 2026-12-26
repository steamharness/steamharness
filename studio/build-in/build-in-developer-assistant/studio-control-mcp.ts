const readHostEnvironment = (key: string) => process.env[key];
import type { AgentToolSet, McpServerDefinition } from "steamharness";
import type { DeveloperAssistantPermissionPolicy } from "./interface";
import { steamharness } from "./workflow-runtime";

const environmentKeys = ["STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL", "STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN"];
const rawDefinition = readHostEnvironment("STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER");
const environment: NodeJS.ProcessEnv = Object.fromEntries(environmentKeys.map(key => [key, readHostEnvironment(key)]));

// Capability credentials belong only to the control child, never to coding-tool shells.
for (const key of ["STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER", ...environmentKeys]) delete process.env[key];

const projectWrites = new Set(["download_store_project", "update_store_project", "publish_store_project", "create_local_project", "import_local_project"]);
const planningTools = new Set(["get_configurations", "studio_state", "get_entries", "get_diagnostics", "get_kanban_diagnostics",
  "search_store_projects", "get_store_project", "get_store_status"]);
const toolNames = new Set([...planningTools, "manage_configurations", "open_configurations", "open_file", "set_theme", "open_terminal", "show_view", ...projectWrites]);

export async function createStudioControlTools(approve: (toolId: string, args: unknown) => Promise<void>, permissionPolicy: DeveloperAssistantPermissionPolicy,
  enabled: (toolId: string) => boolean, planning = false): Promise<AgentToolSet> {
  if (!rawDefinition) return { tools: [] };
  const [definition] = steamharness.normalizeMcpServers([JSON.parse(rawDefinition) as McpServerDefinition], {
    allowedInheritedEnvKeys: environmentKeys,
  });
  if (!definition || definition.id !== "workflow-studio"
    || environmentKeys.some(key => !definition.inheritEnvironment?.includes(key))) {
    throw new Error("Invalid Studio Control MCP configuration.");
  }
  const allowed = new Set([...(planning ? planningTools : toolNames)].filter(name => (permissionPolicy !== "read-only" || !projectWrites.has(name)) && enabled(`workflow-studio_${name}`)));
  if (!allowed.size) return { tools: [] };
  return { tools: [], catalogs: [{ id: "workflow-studio", allowedTools: [...allowed].map(name => `workflow-studio_${name}`), open: async () => {
    const connection = await steamharness.connectMcpServer({ ...definition,
      environment: { ...definition.environment, STEAMHARNESS_STUDIO_CONTROL_PERMISSION_POLICY: planning ? "read-only" : permissionPolicy },
    }, { allowedInheritedEnvKeys: environmentKeys, env: environment });
    try {
      const tools = await steamharness.createMcpTools({ connection: { ...connection, tools: connection.tools.filter(tool => allowed.has(tool.name)) }, approve });
      return { tools, close: () => connection.close() };
    } catch (error) { await connection.close(); throw error; }
  } }] };
}
