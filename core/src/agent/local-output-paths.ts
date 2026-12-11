import type { ProjectRuntimeInfo } from "../runtime-info";

export function localOutputPathGuidance(info?: ProjectRuntimeInfo): string | undefined {
  if (info?.host?.kind !== "cli-web" && info?.host?.kind !== "studio") return;
  return "When referencing a local file or folder for the user to open in your answer, use its verified absolute filesystem path, including in Markdown links and inline code. Resolve relative paths against the directory where you actually found the item (including any change of working directory). Use plain descriptive text for items whose paths you cannot verify. Keep web URLs and managed attachment links as provided.";
}
