import type { RuntimeApi } from "steamharness/runtime-api";
declare const steamharness: RuntimeApi;

export const executor = steamharness.defineBot({
  engine: "agent",
  name: "kanban-bot",
  agent: {
    modelSource: "user-settings",
    systemPrompt: "You are the Kanban Bot example. Reply briefly in the user's language. Do not change any files.",
    tools: [],
  },
});
export default executor;
