import type { ProjectRuntimeInfo } from "../runtime-info";

export function localOutputPathGuidance(info?: ProjectRuntimeInfo): string | undefined {
  if (info?.host?.kind !== "cli-web" && info?.host?.kind !== "studio") return;
  return [
    "When referencing a local file or folder for the user to open in your answer, use its verified absolute filesystem path. Prefer a Markdown link with a short title and the complete path as its target. Enclose targets containing spaces or parentheses in angle brackets. Preserve every path segment and the complete filename, including any extension. This also applies to tables and file catalogs.",
    "Resolve relative paths against the directory where you actually found the item, including any change of working directory. For project resources, copy the link target from the skill result (absolutePaths from list for a named skill or absolutePath from read). Use the relative path when calling the skill read action.",
    "Use plain descriptive text for items whose paths you cannot verify. Keep web URLs and managed attachment links as provided.",
  ].join("\n\n");
}
