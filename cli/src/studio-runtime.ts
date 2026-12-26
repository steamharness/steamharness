import { registerHooks } from "node:module";
import { resolve } from "import-meta-resolve";
import { projectUsesStudioRuntime } from "@steamharness/runtime-compatibility";

export function requireStudioRuntime(manifest: unknown): boolean {
  const follows = projectUsesStudioRuntime(manifest);
  if (follows && process.env.STEAMHARNESS_STUDIO_RUNTIME !== "1") {
    throw new Error("Open this project in SteamHarness Studio to use its bundled Core and CLI.");
  }
  return follows;
}

// Studio selects the CLI executable. Resolve the public SDK exports from that
// installation even when an ancestor of the project has its own node_modules.
export function registerStudioRuntime() {
  if (process.env.STEAMHARNESS_STUDIO_RUNTIME !== "1") return;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "steamharness" || specifier.startsWith("steamharness/")) {
        return { shortCircuit: true, url: resolve(specifier, import.meta.url) };
      }
      return nextResolve(specifier, context);
    },
  });
}
