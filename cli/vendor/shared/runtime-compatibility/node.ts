import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import semver from "semver";
import { Parser } from "tar";
import {
  BUNDLED_PROJECT_RUNTIME_FILES, normalizeExactVersion, projectBundlesRuntime, projectUsesStudioRuntime,
  STEAMHARNESS_CLI_PACKAGE_NAME, STEAMHARNESS_HARNESS_PACKAGE_NAME,
} from "./index";

const archiveLimit = 128 * 1024 * 1024;
const expandedLimit = 512 * 1024 * 1024;
const manifestLimit = 256 * 1024;

async function readArchiveManifest(root: string, relative: string, name: string, signal?: AbortSignal, includeDigest = false) {
  try {
    const file = path.join(root, relative);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > archiveLimit || await realpath(file) !== file) {
      throw new Error("Expected a regular archive inside the project.");
    }

    let found = false, expanded = 0, compressed = 0;
    const digest = includeDigest ? createHash("sha256") : undefined;
    const chunks: Buffer[] = [];
    const deadline = AbortSignal.timeout(10_000);
    await new Promise<void>((resolve, reject) => {
      const input = createReadStream(file, { signal: signal ? AbortSignal.any([deadline, signal]) : deadline });
      // Examine the npm package manifest only; do not extract or execute archive entries.
      const parser = new Parser({ strict: true, maxMetaEntrySize: manifestLimit, maxDecompressionRatio: 100,
        onReadEntry(entry) {
          expanded += entry.size + 512;
          if (!Number.isSafeInteger(expanded) || expanded > expandedLimit) {
            parser.abort(new Error("Runtime archive is too large."));
            return;
          }
          if (entry.path === "package/package.json" || entry.path === "./package/package.json") {
            if (found || !["File", "OldFile"].includes(entry.type) || entry.size > manifestLimit) {
              parser.abort(new Error("Invalid archive package.json entry."));
              return;
            }
            found = true;
            entry.on("data", (chunk: Buffer) => chunks.push(chunk));
          }
          entry.resume();
        },
      });
      input.once("error", reject);
      if (digest) input.on("data", chunk => {
        compressed += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
        if (compressed > archiveLimit) { input.destroy(new Error("Runtime archive is too large.")); return; }
        digest.update(chunk);
      });
      parser.on("error", error => { input.destroy(); reject(error); });
      parser.once("end", resolve);
      input.pipe(parser);
    });
    if (!found) throw new Error("Archive has no package/package.json.");
    const pkg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (pkg?.name !== name || typeof pkg.version !== "string") throw new Error(`Expected manifest for ${name}.`);
    return { version: normalizeExactVersion(pkg.version, `${name} archive version`), sha256: digest?.digest("hex"),
      readsArchiveManifest: pkg.steamharnessProjectRuntime === "archive-manifest" };
  } catch (cause) {
    signal?.throwIfAborted();
    throw new Error(`Cannot read the runtime package version from ${relative}.`, { cause });
  }
}

/** The tarballs are authoritative, including when an older project still has the legacy version field. */
export async function readBundledProjectRuntime(directory: string, manifest: unknown, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!projectBundlesRuntime(manifest)) return undefined;
  const root = await realpath(directory);
  const [core, cli] = await Promise.all([
    readArchiveManifest(root, BUNDLED_PROJECT_RUNTIME_FILES[0], STEAMHARNESS_HARNESS_PACKAGE_NAME, signal),
    readArchiveManifest(root, BUNDLED_PROJECT_RUNTIME_FILES[1], STEAMHARNESS_CLI_PACKAGE_NAME, signal),
  ]);
  if (core.version !== cli.version) throw new Error(`The bundled Core (${core.version}) and CLI (${cli.version}) versions do not match.`);
  return { version: core.version, cliReadsArchiveManifest: cli.readsArchiveManifest };
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

async function readPackageManifest(file: string, signal: AbortSignal) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > manifestLimit) return undefined;
  return object(JSON.parse(await readFile(file, { encoding: "utf8", signal })));
}

async function installedPackage(root: string, name: string, signal: AbortSignal) {
  try {
    const modules = path.join(root, "node_modules");
    // Studio links the app's node_modules to its runtime; workspace packages may link again.
    // Follow the package directory, but not a separate symlink on package.json.
    const directory = await realpath(path.join(modules, name));
    const pkg = await readPackageManifest(path.join(directory, "package.json"), signal);
    if (pkg?.name === name && typeof pkg.version === "string") {
      return { installed: normalizeExactVersion(pkg.version), linked: directory.startsWith(modules + path.sep) ? undefined : true as const };
    }
  } catch { /* No readable installation through this project's node_modules. */ }
}

function localArchive(spec: string | undefined) {
  const match = /^file:(?:\.\/)?((?:[\w.-]+\/)*[\w.-]+\.tgz)$/u.exec(spec ?? "");
  const relative = match?.[1];
  return relative && !relative.split("/").some(part => part === "." || part === "..") ? relative : undefined;
}

/** Inspect the project's own declarations, installation and archives, independently for each package. */
export async function readProjectRuntimeDependencies(directory: string, signal = AbortSignal.timeout(12_000),
  studioVersion?: () => Promise<string>) {
  let root: string, manifest: Record<string, unknown> | undefined;
  try {
    root = await realpath(directory);
    manifest = await readPackageManifest(path.join(root, "package.json"), signal);
  } catch { return undefined; }
  if (!manifest || signal.aborted) return undefined;
  const pkg = manifest;
  if (projectUsesStudioRuntime(pkg)) {
    const installed = await studioVersion?.();
    return ([STEAMHARNESS_HARNESS_PACKAGE_NAME, STEAMHARNESS_CLI_PACKAGE_NAME] as const)
      .map(name => ({ name, installed, source: "studio" as const }));
  }
  const dependencies = await Promise.all(([STEAMHARNESS_HARNESS_PACKAGE_NAME, STEAMHARNESS_CLI_PACKAGE_NAME] as const).map(async (name, index) => {
    const spec = ["optionalDependencies", "dependencies", "devDependencies", "peerDependencies"]
      .map(group => object(pkg[group])?.[name]).find((value): value is string => typeof value === "string")?.trim();
    const installation = await installedPackage(root, name, signal);
    const installed = installation?.installed;
    const dependency = { name, installed, linked: installation?.linked };
    const file = localArchive(spec);
    if (file) {
      const source = file === BUNDLED_PROJECT_RUNTIME_FILES[index] ? "vendor" as const : "archive" as const;
      try {
        const { version, sha256 } = await readArchiveManifest(root, file, name, signal, true);
        return { ...dependency, source, archive: { version, sha256: sha256! }, matches: installed === undefined ? undefined : installed === version };
      } catch (error) {
        const missing = (error as { cause?: NodeJS.ErrnoException }).cause?.code === "ENOENT";
        return { ...dependency, source, archive: { error: missing ? "missing" as const : "unreadable" as const } };
      }
    }
    if (!spec) return { ...dependency, source: "undeclared" as const };
    if (/^(?:file|link|workspace):/u.test(spec)) return { ...dependency, source: "local" as const };
    const range = spec.length <= 128 ? semver.validRange(spec) : null;
    if (!range && !/^[a-z][\w.-]{0,47}$/iu.test(spec)) return { ...dependency, source: "other" as const };
    return { ...dependency, source: "npm" as const, requested: spec,
      matches: installed && range ? semver.satisfies(installed, range) : undefined };
  }));
  return signal.aborted ? undefined : dependencies;
}
