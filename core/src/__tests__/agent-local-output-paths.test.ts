import assert from "node:assert/strict";
import { test } from "node:test";
import { localOutputPathGuidance } from "../agent/local-output-paths";
import type { ProjectRuntimeInfo } from "../runtime-info";

const project: ProjectRuntimeInfo["project"] = {
  name: "Test Project",
  directory: process.cwd(),
  entry: { entryId: "main", name: "Main", type: "bot" },
};

test("only conversation UI hosts ask for verified absolute output paths", () => {
  for (const kind of ["cli-web", "studio"] as const) {
    const guidance = localOutputPathGuidance({ host: { kind }, project });
    assert.match(guidance ?? "", /verified absolute filesystem path/);
    assert.match(guidance ?? "", /Give every file you mention its own Markdown link, including entries in lists and tables and filenames you give as examples/);
    assert.match(guidance ?? "", /Link each file even when you also link the containing folder/);
    assert.match(guidance ?? "", /call list with the specific skill name, such as project-resources, to get its absolutePaths/);
    assert.match(guidance ?? "", /complete filename, including any extension/);
    assert.match(guidance ?? "", /final answer, use Markdown image syntax instead of a regular link or bare path/);
    assert.ok(guidance?.includes("![Preview](</project/screenshots/Light mode (final).png>)"));
    assert.match(guidance ?? "", /forward slashes for Windows paths/);
    assert.match(guidance ?? "", /absolutePaths from list for a named skill or absolutePath from read/);
    assert.match(guidance ?? "", /relative path when calling the skill read action/);
    assert.match(guidance ?? "", /Keep web URLs and managed attachment links/);
  }
  for (const kind of ["cli", "openai-responses"] as const) {
    assert.equal(localOutputPathGuidance({ host: { kind }, project }), undefined);
  }
  assert.equal(localOutputPathGuidance({ project }), undefined);
  assert.equal(localOutputPathGuidance(), undefined);
});
