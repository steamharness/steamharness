import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { create } from "tar";
import { afterEach, expect, it } from "vitest";
import { BUNDLED_PROJECT_RUNTIME_FILES } from "../index";
import { readBundledProjectRuntime, readProjectRuntimeDependencies } from "../node";

const [core, cli] = BUNDLED_PROJECT_RUNTIME_FILES;
const manifest = { devDependencies: { steamharness: `file:./${core}`, "@steamharness/cli": `file:./${cli}` } };
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "runtime-archives-"));
  roots.push(root);
  const project = path.join(root, "project");
  await mkdir(path.join(project, path.dirname(core)), { recursive: true });
  await mkdir(path.join(root, "package"));
  const pack = async (file: string, pkg: unknown) => {
    await writeFile(path.join(root, "package/package.json"), JSON.stringify(pkg));
    await create({ cwd: root, file: path.join(project, file), gzip: true }, ["package"]);
  };
  await pack(core, { name: "steamharness", version: "0.2.6" });
  await pack(cli, { name: "@steamharness/cli", version: "0.2.6", steamharnessProjectRuntime: "archive-manifest" });
  await writeFile(path.join(project, "package.json"), JSON.stringify(manifest));
  return { project, pack };
}

it("reads the exact pair before installation and ignores a stale legacy declaration", async () => {
  const { project, pack } = await fixture();
  const result = { version: "0.2.6", cliReadsArchiveManifest: true };
  await expect(readBundledProjectRuntime(project, manifest)).resolves.toEqual(result);
  await expect(readBundledProjectRuntime(project, { ...manifest, steamharnessRuntime: { version: "0.1.0" } })).resolves.toEqual(result);
  await pack(cli, { name: "@steamharness/cli", version: "0.2.6" });
  await expect(readBundledProjectRuntime(project, manifest)).resolves.toEqual({ ...result, cliReadsArchiveManifest: false });
});

it("rejects mismatched, misnamed and missing archives even with legacy metadata present", async () => {
  const { project, pack } = await fixture();
  const legacy = { ...manifest, steamharnessRuntime: { version: "0.2.6" } };
  await pack(cli, { name: "@steamharness/cli", version: "0.2.5" });
  await expect(readBundledProjectRuntime(project, legacy)).rejects.toThrow(/versions do not match/);
  await pack(cli, { name: "other", version: "0.2.6" });
  await expect(readBundledProjectRuntime(project, legacy)).rejects.toThrow(/steamharness-cli\.tgz/);
  await rm(path.join(project, cli));
  await expect(readBundledProjectRuntime(project, legacy)).rejects.toThrow(/steamharness-cli\.tgz/);
});

it("rejects symlinked archive directories instead of reading packages outside the project", async () => {
  const { project } = await fixture();
  const directory = path.join(project, path.dirname(core)), external = path.join(path.dirname(project), "external");
  await rename(directory, external);
  await symlink(external, directory, process.platform === "win32" ? "junction" : "dir");
  await expect(readBundledProjectRuntime(project, manifest)).rejects.toThrow(/runtime package version/);
  await expect(readProjectRuntimeDependencies(project)).resolves.toMatchObject([
    { source: "vendor", archive: { error: "unreadable" } }, { source: "vendor", archive: { error: "unreadable" } },
  ]);
});

async function install(directory: string, name: string, version: string) {
  const installed = path.join(directory, "node_modules", name);
  await mkdir(installed, { recursive: true });
  await writeFile(path.join(installed, "package.json"), JSON.stringify({ name, version }));
}

it("identifies the current archive bytes even if a separately packed archive has the same version", async () => {
  const { project, pack } = await fixture();
  const hash = async () => createHash("sha256").update(await readFile(path.join(project, core))).digest("hex");
  const original = await hash();
  await expect(readProjectRuntimeDependencies(project)).resolves.toMatchObject([
    { name: "steamharness", source: "vendor", archive: { version: "0.2.6", sha256: original } },
    { name: "@steamharness/cli", source: "vendor", archive: { version: "0.2.6", sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) } },
  ]);
  await pack(core, { name: "steamharness", version: "0.2.6", description: "Different build" });
  const replacement = await hash();
  expect(replacement).not.toBe(original);
  await install(project, "steamharness", "0.2.5");
  await rm(path.join(project, cli));
  await expect(readProjectRuntimeDependencies(project)).resolves.toMatchObject([
    { installed: "0.2.5", matches: false, archive: { version: "0.2.6", sha256: replacement } },
    { archive: { error: "missing" } },
  ]);
});

it("reads npm and vendor dependencies separately, including pnpm installs and unmet declarations", async () => {
  const { project } = await fixture();
  const file = path.join(project, "package.json");
  await writeFile(file, JSON.stringify({ dependencies: { steamharness: "^0.2.0" }, devDependencies: { "@steamharness/cli": `file:${cli}` } }));
  const store = path.join(project, "node_modules", ".pnpm", "steamharness@0.2.6");
  await install(store, "steamharness", "0.2.6");
  await symlink(path.join(store, "node_modules", "steamharness"), path.join(project, "node_modules", "steamharness"), process.platform === "win32" ? "junction" : "dir");
  await expect(readProjectRuntimeDependencies(project)).resolves.toMatchObject([
    { source: "npm", requested: "^0.2.0", installed: "0.2.6", matches: true },
    { source: "vendor", archive: { version: "0.2.6" } },
  ]);
  await writeFile(file, JSON.stringify({ devDependencies: { steamharness: "0.2.7", "@steamharness/cli": "0.2.7" } }));
  await expect(readProjectRuntimeDependencies(project)).resolves.toMatchObject([
    { source: "npm", requested: "0.2.7", installed: "0.2.6", matches: false },
    { source: "npm", requested: "0.2.7", installed: undefined },
  ]);
});
