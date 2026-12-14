import { parseModelAttributes } from "@steamharness/project-configuration";
import { HarnessError } from "../workflow/errors";
import type { AgentModelAttributes } from "./types";

export function parseAgentModelAttributes(value: unknown): AgentModelAttributes {
  try {
    return parseModelAttributes(value);
  } catch (error) {
    throw new HarnessError({ type: "input_validation", message: (error as Error).message, cause: (error as Error).cause });
  }
}
