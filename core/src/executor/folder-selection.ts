import { HarnessError } from "../workflow/index";
import type { ConversationFolderSelectionDefinition } from "./types";

export function assertConversationFolderSelection(
  value: unknown,
): asserts value is ConversationFolderSelectionDefinition | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HarnessError({ type: "input_validation", message: "Conversation folderSelection must be an object." });
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => key !== "enabled") || record.enabled !== true) {
    throw new HarnessError({ type: "input_validation", message: "Conversation folderSelection.enabled must be true." });
  }
}
