import assert from "node:assert/strict";
import { readFile, lstat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { validateDocs, validateStandaloneDocsSource } from "../validate-docs.mjs";

const root = path.resolve(import.meta.dirname, "../..");

test("Bot declarations use Core while conversation protocol terms remain valid", () => {
  for (const source of [
    'projectType: "conversation"',
    'steamharness.createAgentConversationProject({})',
    'steamharness.defineAgentConversationExecutor({})',
    'steamharness.defineExecutor({ projectType: "bot", workflow: custom })',
  ]) {
    assert.throws(() => validateStandaloneDocsSource("guide.mdx", source), /removed Bot declaration/u);
    assert.doesNotThrow(() => validateStandaloneDocsSource("guides/releases/core/v0.1.0.mdx", source));
  }
  assert.doesNotThrow(() => validateStandaloneDocsSource("guide.mdx",
    'steamharness.defineBot({}); conversationId; context.entries.bot("assistant"); presentation: "conversation"'));
  assert.throws(() => validateStandaloneDocsSource('guide.mdx','context.entries.conversations.get("assistant")'), /removed conversation client/);
  assert.doesNotThrow(() => validateStandaloneDocsSource('en/guides/releases/core/v0.1.0.mdx','context.entries.conversations'));
});

test("current documentation rejects old project and storage contracts while preserving release history", () => {
  for (const source of ["steamHarness.projectType", "projectInfo.relatedProjects", "context.storage.local", "--project-group", "dataStorage.mode"]) {
    assert.throws(() => validateStandaloneDocsSource("concepts/example.mdx", source), /removed single-entry project/);
    assert.doesNotThrow(() => validateStandaloneDocsSource("guides/releases/core/v0.1.0.mdx", source));
  }
});

test("public docs validate paired navigation, pages, and links", async () => {
  const result = await validateDocs({ root });
  assert.deepEqual(result.languages, ["zh-Hans", "en"]);
  assert.ok(result.pages > 0);
});

test("public docs bundle the site with public content only", async () => {
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  assert.match(manifest.scripts.build, /docusaurus build/u);
  assert.ok((await lstat(path.join(root, "docusaurus.config.mjs"))).isFile());
  await assert.rejects(lstat(path.join(root, "..", "docs-site", "package.json")), { code: "ENOENT" });
  for (const relativePath of [
    "openapi",
    "guides/server",
    "guides/releases/server",
    "guides/releases/server-web",
  ]) {
    await assert.rejects(lstat(path.join(root, relativePath)), { code: "ENOENT" });
  }
});

test("Studio documentation replaces Desktop navigation in both languages", async () => {
  const navigation = await readFile(path.join(root, "docs.json"), "utf8");
  assert.doesNotMatch(navigation, /guides\/(?:desktop\/|releases\/(?:desktop|downloads))/u);
  for (const prefix of ["", "en/"]) {
    assert.ok(navigation.includes(`${prefix}guides/studio/overview`));
    const overview = await readFile(path.join(root, prefix, "guides/studio/overview.mdx"), "utf8");
    for (const page of ["run-debug", "installation"]) {
      assert.ok(overview.includes(`/${prefix}guides/studio/${page}`));
      assert.ok(navigation.includes(`${prefix}guides/studio/${page}`));
    }
    const runtime = await readFile(path.join(root, prefix, "guides/studio/run-debug.mdx"), "utf8");
    const installation = await readFile(path.join(root, prefix, "guides/studio/installation.mdx"), "utf8");
    assert.match(runtime, /@steamharness\/cli/u);
    assert.match(installation, /npm run dev:web/u);
  }
});

test("public docs reject removed Desktop Web and legacy monorepo references", () => {
  for (const legacySource of [
    "`packages/steamharness/src/index.ts`",
    "`packages/cli/dist/index.js`",
    "`app/builtin-projects/conversation`",
    "`pnpm -C app build`",
    "`pnpm -C server/web build`",
    "`pnpm -C workspace workspace help`",
    "`pnpm app:dev`",
    "`app/out/studio-web`",
    "http://localhost:7133",
  ]) {
    assert.throws(
      () => validateStandaloneDocsSource("example.mdx", legacySource),
      /removed Desktop Web Studio|legacy monorepo/,
    );
  }

  assert.doesNotThrow(() => validateStandaloneDocsSource(
    "example.mdx",
    "Server Web remains in the Server repository at `web/src/App.tsx`.",
  ));
});
