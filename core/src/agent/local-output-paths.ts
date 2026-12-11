import type { ProjectRuntimeInfo } from "../runtime-info";

export function localOutputPathGuidance(info?: ProjectRuntimeInfo): string | undefined {
  if (info?.host?.kind !== "cli-web" && info?.host?.kind !== "studio") return;
  return [
    "When referencing a local file or folder for the user to open in your answer, use its verified absolute filesystem path. Give every file you mention its own Markdown link, including entries in lists and tables and filenames you give as examples. Link each file even when you also link the containing folder. Use the file's title or name as the label and preserve every path segment and the complete filename, including any extension, in the target. Enclose targets containing spaces or parentheses in angle brackets, as in [Paper template](</project/resources/Paper template.md>).",
    "Resolve relative paths against the directory where you actually found the item, including any change of working directory. For project resources, copy the link target from the skill result (absolutePaths from list for a named skill or absolutePath from read). If the general skill catalog gives only relative paths, call list with the specific skill name, such as project-resources, to get its absolutePaths. Use the relative path when calling the skill read action.",
    "Use plain descriptive text for items whose paths you cannot verify. Keep web URLs and managed attachment links as provided.",
  ].join("\n\n");
}
