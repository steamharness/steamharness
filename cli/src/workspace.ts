import { resolveProjectDistribution } from "./release/build";
import { readProjectReleaseSync } from "@steamharness/project-manifest/release-node";
import { PROJECT_RELEASE_BASE_DIRECTORY, type ProjectDistributionMode } from "@steamharness/project-manifest";
import { isProjectUploadExcludedPath } from "@steamharness/project-upload";
import { readProjectManifestFromDirectory, readProjectDeclarationFromDirectory } from '@steamharness/project-manifest/node';
import { readProjectDeclaration, projectManifestForDistribution, type ProjectEntry, type ProjectManifest } from "@steamharness/project-manifest";
import { configurationTemplatePath } from "@steamharness/project-configuration";
import { defaultServerUrl, serviceChannel } from "./service-url";
import { cliLoginDevice } from './auth-config';
import { normalizeAuthServer, ServerAuthClient, ServerAuthError } from "@steamharness/server-auth";

import type {ProjectConfigurationState} from '@steamharness/project-configuration';
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { writeProjectIdentity } from './project-identity';
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { tarCommand } from "./tar-command";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isProjectAuthExpiringSoon } from "@steamharness/auth-config";
import { isProjectUuid } from "@steamharness/workflow-ids";
import {
  copyProjectUploadFiles,
  createProjectUploadPlan,
  type UploadPlan,
} from "@steamharness/project-upload/node";
import {
  readProjectInfo,
  type ProjectInfoContract,
} from "@steamharness/project-info";
import { cacheVerifiedConfigurationTemplate, parseConfigurationTemplate, CONFIGURATION_TEMPLATE_FILE, isProjectKind, parseProjectFileReferences, RemoteProjectFileStore, type ProjectKind } from "steamharness";
import { clearCliAuthConfig, cliAuthIsUsable, readCliAuthConfig, readCliAuthConfigSync, writeCliAuthConfig } from "./auth-config";
import { findWorkspaceRepositoryRoot } from "./env";
import {
  getCurrentLocale,
  i18n,
  translateSteamHarnessError,
} from "@steamharness/i18n";
import { prepareCliInvocation } from "./locale";
import { createEmptyProjectAuthConfig } from '@steamharness/auth-config';
import { withoutPlatformEnvironment } from './online';

interface CliOptions {
  ai?: boolean;
  openBrowser?: boolean;
  server: string;
  token: string;
  target?: string;
  releaseLog?: string;
  mode?: ProjectDistributionMode;
  layout?: "workspace" | "project";
  file?: string;
  mimeType?: string;
  output?: string;
  path?: string;
  create?: boolean;
  noWait?: boolean;
  groupId?: string;
}

interface PreparationJob {
  jobId: string;
  projectId: string;
  archiveName: string;
  createOnly: boolean;
  status: "queued" | "preparing" | "success" | "failed";
  stage: "queued" | "extracting" | "validating" | "committing";
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  failureReason?: string;
  result?: unknown;
}

interface ParsedArgs {
  command: string;
  positional: string[];
  options: CliOptions;
  effective: CliEffectiveTarget;
}

/** Where a command's server and token actually come from. */
export type CliValueSource = "env" | "flag" | "file" | "default";

export interface CliEffectiveTarget {
  serverUrl: string;
  serverSource: CliValueSource;
  tokenSource: "env" | "flag" | "file" | "none";
}

interface ApiResponse<T = unknown> {
  errCode: number;
  errMessage: string;
  data?: T;
}

interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface DeviceStartResult {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresAt: string;
  intervalSeconds: number;
}

interface DeviceTokenResult {
  accessToken: string;
  apiKey: {
    prefix?: string;
    expiresAt?: string;
  };
  user: {
    userId: string;
    email: string | null;
    displayName: string;
  };
  expiresAt?: string;
}

const CLI_MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DEVICE_FLOW_CLIENT_NAME = "Workflow Workspace CLI";



export async function main(
  argv = process.argv.slice(2),
  options: { localeInitialized?: boolean } = {},
): Promise<void> {
  if (options.localeInitialized !== true) {
    argv = prepareCliInvocation(argv).argv;
  }
  const parsed = parseArgs(argv);

  switch (parsed.command) {
    case "login":
      await commandLogin(parsed);
      return;
    case "logout":
      await commandLogout(parsed);
      return;
    case "status":
      await commandStatus(parsed);
      return;
    case "pack":
      await commandPack(parsed);
      return;
    case "file-upload":
      await commandFileUpload(parsed);
      return;
    case "file-download":
      await commandFileDownload(parsed);
      return;
    case "file-delete":
      await commandFileDelete(parsed);
      return;
    case "health":
      await commandHealth(parsed);
      return;
    case "":
    case "help":
    case "--help":
    case "-h":
      printUsage();
      return;
    default:
      throw new Error(i18n.t("unknownWorkspaceCommand", { ns: "cli", command: parsed.command }));
  }
}

async function commandLogin(parsed: ParsedArgs): Promise<void> {
  const server = parsed.options.server.trim();
  if (server === "") {
    throw new Error(i18n.t("loginRequiresServer", { ns: "cli" }));
  }

  const client = new ServerAuthClient(server, fetch, getCurrentLocale());
  const purpose = parsed.options.ai ? 'ai' : 'project';
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  let deviceCode: string | undefined, saved = false;
  try {
    const started = await client.start({ clientName: parsed.options.ai ? 'SteamHarness System AI CLI' : DEFAULT_DEVICE_FLOW_CLIENT_NAME, source: "cli",
      device: await cliLoginDevice(client.serverUrl,'cli'),
      context: { clientKind: "cli", channel: serviceChannel(), state: randomBytes(32).toString("base64url") } }, abort.signal);
    deviceCode = started.deviceCode;
    if (parsed.options.openBrowser !== false) void openExternalBrowser(started.verificationUriComplete);
    console.error(i18n.t("deviceLoginPrompt", { ns: "cli", url: started.verificationUriComplete, code: started.userCode }));
    const completed = await client.poll(started, abort.signal);
    abort.signal.throwIfAborted();
    const previous = await readCliAuthConfig(process.env, client.serverUrl, purpose);
    await writeCliAuthConfig({ serverUrl: client.serverUrl, apiKey: completed.accessToken,
      expiresAt: completed.expiresAt ?? completed.apiKey.expiresAt, user: completed.user, source: "device_flow" }, process.env, purpose);
    if (abort.signal.aborted) { await clearCliAuthConfig(process.env, completed.accessToken, purpose, client.serverUrl); abort.signal.throwIfAborted(); }
    saved = true;
    if (previous.apiKey && previous.apiKey !== completed.accessToken) {
      await fetch(`${previous.serverUrl}/api/auth/logout`, { method: "POST", redirect: "error",
        headers: { Authorization: `Bearer ${previous.apiKey}` }, signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
    }
    printApiResponse({ errCode: 0, errMessage: "", data: { loggedIn: true, serverUrl: client.serverUrl,
      user: completed.user, expiresAt: completed.expiresAt ?? completed.apiKey.expiresAt, apiKeyPrefix: completed.apiKey.prefix } });
  } finally {
    process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel);
    if (deviceCode && !saved) await client.cancel(deviceCode).catch(() => undefined);
  }
}

async function commandLogout(parsed: ParsedArgs): Promise<void> {
  const purpose = parsed.options.ai ? 'ai' : 'project', server = parsed.effective.serverSource === 'flag' ? parsed.options.server : undefined;
  const saved = await readCliAuthConfig(process.env,server,purpose);
  await clearCliAuthConfig(process.env,saved.apiKey,purpose,server);
  if (saved.apiKey && saved.source !== 'manual') await fetch(`${saved.serverUrl}/api/auth/logout`,{method:'POST',redirect:'error',headers:{Authorization:`Bearer ${saved.apiKey}`},signal:AbortSignal.timeout(5000)}).catch(()=>undefined);
  printApiResponse({ errCode: 0, errMessage: "", data: { loggedIn: false } });
}

async function commandStatus(parsed: ParsedArgs): Promise<void> {
  const authConfig = await readCliAuthConfig(process.env, parsed.effective.serverSource === 'flag' ? parsed.options.server : undefined, parsed.options.ai ? 'ai' : 'project');
  // Everything above `effective` describes the saved login file, which is only
  // the fallback identity. `effective` is what a command started with these
  // arguments would actually use, so a caller comparing a project's server
  // binding against this output reads the right field.
  printApiResponse({
    errCode: 0,
    errMessage: "",
    data: {
      loggedIn: cliAuthIsUsable(authConfig),
      serverUrl: authConfig.serverUrl,
      user: authConfig.user,
      expiresAt: authConfig.expiresAt,
      expiringSoon: isProjectAuthExpiringSoon(authConfig.expiresAt),
      source: authConfig.source ?? null,
      effective: parsed.effective,
    },
  });
}

async function commandPack(parsed: ParsedArgs): Promise<void> {
  const projectName = requirePositional(parsed, 0, "workflow");
  const archivePath = await packProject(projectName, parsed.options.output, parsed.options.path, parsed.options.mode, parsed.options.layout);

  console.log(JSON.stringify({ archivePath }, null, 2));
}

async function commandUpload(parsed: ParsedArgs): Promise<void> {
  requireLogin(parsed);
  if (parsed.options.create && parsed.options.file) { throw new Error(i18n.t('newApplicationArchiveUnsupported', { ns: 'cli' })); }
  const projectArg = requirePositional(parsed, 0, "workflow");
  const packageContext = await readProjectPackageContext(projectArg, parsed.options.path);
  let projectId = packageContext.projectId;

  if (parsed.options.create === true) {
    const created = await ensureProjectCreated({
      packageContext,
      groupId: parsed.options.groupId,
      server: parsed.options.server,
      token: parsed.options.token,
      allowNewApplication: true,
    });
    projectId = created.projectId;
  }

  if (!projectId) {
    throw new Error(i18n.t("projectIdRequired", { ns: "cli" }));
  }

  const archivePath = parsed.options.file
    ? path.resolve(parsed.options.file)
    : await packProject(projectArg, parsed.options.output, parsed.options.path, parsed.options.mode);
  const uploadResult = await uploadPackage({
    projectId,
    archivePath,
    server: parsed.options.server,
    token: parsed.options.token,
  });

  if (uploadResult.errCode !== 0 || uploadResult.data === undefined) {
    printApiResponse(uploadResult);
    assertApiOk(uploadResult);
    return;
  }
  if (parsed.options.noWait === true) {
    printApiResponse(uploadResult);
    return;
  }

  const preparationResult = await waitForPreparation({
    projectId,
    jobId: uploadResult.data.jobId,
    server: parsed.options.server,
    token: parsed.options.token,
  });
  printApiResponse(preparationResult);
  assertApiOk(preparationResult);
  if (preparationResult.errCode !== 0) {
    return;
  }

  if (parsed.options.releaseLog !== undefined) {
    const publishResult = await fetchApi({
      server: parsed.options.server,
      token: parsed.options.token,
      path: `/api/projects/${encodeURIComponent(projectId)}/publish`,
      method: "POST",
      body: {
        releaseLog: parsed.options.releaseLog,
      },
    });

    printApiResponse(publishResult);
    assertApiOk(publishResult);
  }
}

async function commandPreparation(parsed: ParsedArgs): Promise<void> {
  requireLogin(parsed);
  const projectId = requirePositional(parsed, 0, "workflow");
  const jobId = requirePositional(parsed, 1, "jobId");
  const result = await getPreparation({
    projectId,
    jobId,
    server: parsed.options.server,
    token: parsed.options.token,
  });
  printApiResponse(result);
  assertApiOk(result);
}

async function commandFileUpload(parsed: ParsedArgs): Promise<void> {
  requireLogin(parsed);
  if (!parsed.options.file) throw new Error(i18n.t("fileUploadRequiresFile", { ns: "cli" }));
  const projectId = await resolveRemoteProjectId(parsed);
  const filePath = path.resolve(parsed.options.file);
  const info = await stat(filePath);
  if (!info.isFile() || info.size > 50 * 1024 * 1024) {
    throw new Error(i18n.t("invalidUploadFile", { ns: "cli" }));
  }
  const [source] = parseProjectFileReferences(filePath);
  const store = new RemoteProjectFileStore({
    serverUrl: parsed.options.server,
    token: parsed.options.token,
    projectName: projectId,
  });
  const file = await store.createFile({
    name: path.basename(filePath),
    mimeType: parsed.options.mimeType ?? source!.mimeType,
    buffer: await readFile(filePath),
  });
  printApiResponse({ errCode: 0, errMessage: "", data: file });
}

async function commandFileDownload(parsed: ParsedArgs): Promise<void> {
  requireLogin(parsed);
  const fileId = requirePositional(parsed, 0, "file-id");
  if (!parsed.options.output) throw new Error(i18n.t("fileDownloadRequiresOutput", { ns: "cli" }));
  const response = await fetch(
    `${trimTrailingSlash(parsed.options.server)}/api/projects/files/${encodeURIComponent(fileId)}`,
    { headers: { Authorization: `Bearer ${parsed.options.token}`, 'X-SteamHarness-Client-Entry':'cli' }, redirect: "error" },
  );
  if (!response.ok) {
    const result = await response.json() as ApiResponse;
    printApiResponse(result);
    assertApiOk(result.errCode === 0 ? { errCode: response.status, errMessage: response.statusText } : result);
    return;
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const output = path.resolve(parsed.options.output);
  await writeFile(output, buffer, { flag: "wx" });
  printApiResponse({ errCode: 0, errMessage: "", data: { id: fileId, output, size: buffer.byteLength } });
}

async function commandFileDelete(parsed: ParsedArgs): Promise<void> {
  requireLogin(parsed);
  const fileId = requirePositional(parsed, 0, "file-id");
  const result = await fetchApi({
    server: parsed.options.server,
    token: parsed.options.token,
    path: `/api/projects/files/${encodeURIComponent(fileId)}`,
    method: "DELETE",
  });
  printApiResponse(result);
  assertApiOk(result);
}

async function commandVersions(parsed: ParsedArgs): Promise<void> {
  requireLogin(parsed);
  const projectId = await resolveRemoteProjectId(parsed);
  const result = await fetchApi({
    server: parsed.options.server,
    token: parsed.options.token,
    path: `/api/projects/${encodeURIComponent(projectId)}/versions`,
  });

  printApiResponse(result);
  assertApiOk(result);
}

async function commandDownload(parsed: ParsedArgs): Promise<void> {
  requireLogin(parsed);
  const projectArg = requirePositional(parsed, 0, "workflow");
  const projectId = await resolveRemoteProjectId(parsed);
  const target = parsed.options.target ?? "latest";
  const result = await fetchApi<AggregateDownload>({ server: parsed.options.server, token: parsed.options.token,
    path: `/api/projects/${encodeURIComponent(projectId)}/${target === "draft" ? "files" : "source-files"}?target=${encodeURIComponent(target)}&includeBinary=true` });
  if (result.errCode !== 0) {
    printApiResponse({ errCode: result.errCode, errMessage: result.errMessage });
    assertApiOk(result);
    return;
  }
  if (!result.data) throw new Error("Project download is unavailable.");
  const targetDir = parsed.options.path ? path.resolve(parsed.options.path) : path.join(resolveRepoRoot(), "workspace", "workflow", projectArg);
  await materializeAggregateDownload({ ...result.data, projectId }, targetDir);
  printApiResponse({ ...result, data: { projectId, path: targetDir, entries: (await readProjectManifestFromDirectory(targetDir)).entries } });
}

interface AggregateDownload { projectId: string; resolvedTarget?: string; sourceHash?: string; files: Array<{path:string;content:string;encoding?:"base64"}> }
export async function materializeAggregateDownload(download: AggregateDownload, targetDir: string): Promise<void> {
  if (existsSync(targetDir)) throw new Error("The download destination already exists. Choose an empty destination.");
  if (download.sourceHash && hashProjectSourceFiles(download.files) !== download.sourceHash) throw new Error("Downloaded project source hash mismatch.");
  const stage = `${targetDir}.${randomUUID()}.download`;
  const seen = new Set<string>();
  try {
    await mkdir(stage, { recursive: true });
    for (const file of download.files) {
      const relative = normalizeProjectFilePath(file.path), portable = createPortableLocalPathKey(relative);
      if (seen.has(portable) || isProjectUploadExcludedPath(relative)) throw new Error("Invalid or duplicate download path.");
      seen.add(portable);
      const destination = path.join(stage, ...relative.split("/"));
      await mkdir(path.dirname(destination), { recursive: true }); await writeFile(destination, decodeProjectFileContent(file), { flag: "wx" });
    }
    const pkg = await assertDownloadedProjectMetadata(stage, download.projectId);
    const plan = await createProjectUploadPlan(stage);
    const included = new Set(plan.files.map(file => file.path));
    for (const file of download.files) {
      const filename = normalizeProjectFilePath(file.path);
      if (filename.startsWith("dist/") && !included.has(filename)) throw new Error("Invalid downloaded project artifact.");
    }
    const manifest = await readProjectManifestFromDirectory(stage);
    for (const entry of manifest.entries) {
      const templateFile = download.files.find(file => file.path === configurationTemplatePath(entry.entryId));
      if (!templateFile) continue;
      const template = parseConfigurationTemplate(JSON.parse(templateFile.content));
      if (template.projectId !== download.projectId || template.entryId !== entry.entryId || template.projectVersion !== download.resolvedTarget) throw new Error("Downloaded configuration binding mismatch.");
      const attachments = (template.attachments ?? []).map(asset => { const file = download.files.find(file => file.path === asset.path); if (!file) throw new Error("Downloaded configuration attachment is missing."); return { id: asset.id, bytes: Buffer.from(decodeProjectFileContent(file)) }; });
      await cacheVerifiedConfigurationTemplate(template, attachments);
    }
    if (!readProjectReleaseSync(stage)) {
      await writeFile(path.join(stage, "steamharness.json"), JSON.stringify(projectManifestForDistribution(pkg), null, 2) + "\n");
      // Local provenance stays outside uploaded source and sealed release inventories.
      await mkdir(path.join(stage, '.steamharness'), { recursive: true });
      await writeFile(path.join(stage, '.steamharness', 'download.json'), JSON.stringify({ kind: 'steamharness.download', version: 1, projectId: manifest.projectId, projectVersion: manifest.version }), { flag: 'wx' });
    }
    await rename(stage, targetDir);
  } finally { await rm(stage, { recursive: true, force: true }); }
}

async function commandPublish(parsed: ParsedArgs): Promise<void> {
  requireLogin(parsed);
  const projectId = await resolveRemoteProjectId(parsed);
  const publishResult = await fetchApi({
    server: parsed.options.server,
    token: parsed.options.token,
    path: `/api/projects/${encodeURIComponent(projectId)}/publish`,
    method: "POST",
    body: {
      releaseLog: parsed.options.releaseLog,
    },
  });

  printApiResponse(publishResult);
  assertApiOk(publishResult);
}

async function assertDownloadedProjectMetadata(
  projectDir: string,
  projectId: string,
  packageJson?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const metadata = packageJson ?? await readPackageJsonFile(path.join(projectDir, "steamharness.json"));
  if (metadata["id"] !== projectId) {
    throw new Error(i18n.t("downloadedPackageIdMismatch", {
      ns: "cli",
      projectId: JSON.stringify(projectId),
    }));
  }
  await readProjectDeclarationFromDirectory(projectDir);
  return metadata;
}

function createPortableLocalPathKey(filePath: string): string {
  return filePath.normalize("NFC").toLowerCase();
}

async function commandHealth(parsed: ParsedArgs): Promise<void> {
  const result = await fetchApi({
    server: parsed.options.server,
    token: "",
    path: "/health",
    auth: false,
  });

  printApiResponse(result);
  assertApiOk(result);
}

async function packProject(
  projectName: string,
  outputPath: string | undefined,
  sourcePath: string | undefined,
  mode: ProjectDistributionMode = "auto",
  layout: "workspace" | "project" = "workspace",
): Promise<string> {
  if (!projectName || /[\\/\u0000-\u001f:*?"<>|]/.test(projectName) || /[. ]$/.test(projectName)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(projectName)) throw new Error("Project name must be a single portable directory name.");
  const repoRoot = resolveRepoRoot();
  const projectDir = sourcePath === undefined
    ? path.join(repoRoot, "workspace", "workflow", projectName)
    : path.resolve(sourcePath);
  await readPackageJsonFile(path.join(projectDir, "steamharness.json"));
  // Hosts can supply their own writable data directory for installed projects.
  const packsDir = process.env.STEAMHARNESS_WORKSPACE_PACKS_DIR
    ? path.resolve(process.env.STEAMHARNESS_WORKSPACE_PACKS_DIR)
    : path.join(projectDir, PROJECT_RELEASE_BASE_DIRECTORY);
  const stagingRoot = path.join(packsDir, "tmp", randomUUID());
  const stagingDir = path.join(stagingRoot, projectName);
  const archivePath = outputPath
    ? path.resolve(outputPath)
    : path.join(packsDir, `${projectName}-${createTimestamp()}.tgz`);

  try {
    const sourceRoot = layout === "project" ? stagingRoot : path.join(stagingDir, "workspace", "workflow");
    await mkdir(sourceRoot, { recursive: true });
    await mkdir(path.dirname(archivePath), { recursive: true });
    const distribution = await resolveProjectDistribution(projectDir, mode, { progress: message => process.stderr.write(message + "\n") });
    await stageProjectSource({ projectDir: distribution.directory, projectName, stagingRoot: sourceRoot });
    // macOS can attach extended attributes to staged files. Store rejects those tar headers.
    const tarOptions = process.platform === "darwin" ? ["--no-xattrs"] : [];
    const result = await runCommand(tarCommand, ["-czf", archivePath, ...tarOptions, "-C", stagingDir, "."], {
      cwd: repoRoot,
      env: { ...withoutPlatformEnvironment(process.env), COPYFILE_DISABLE: "1" },
    });
    if (result.exitCode !== 0) {
      throw new Error(i18n.t("archiveCreateFailed", { ns: "cli", details: result.stderr || result.stdout }));
    }
    return archivePath;
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }
}

async function resolveRemoteProjectId(parsed: ParsedArgs): Promise<string> {
  const projectArg = requirePositional(parsed, 0, "workflow");
  if (isProjectUuid(projectArg)) {
    return projectArg;
  }
  const packageContext = await readProjectPackageContext(projectArg, parsed.options.path);
  if (packageContext.projectId) {
    return packageContext.projectId;
  }
  throw new Error(i18n.t("projectNotBound", {
    ns: "cli",
    workflow: projectArg,
  }));
}

async function readProjectPackageContext(
  projectArg: string,
  sourcePath: string | undefined,
): Promise<PackageContext> {
  const repoRoot = resolveRepoRoot();
  const projectDir = sourcePath === undefined
    ? path.join(repoRoot, "workspace", "workflow", projectArg)
    : path.resolve(sourcePath);
  const packageJsonPath = path.join(projectDir, "steamharness.json");
  const packageJson = await readPackageJsonFile(packageJsonPath);
  const projectId = typeof packageJson.id === "string" && isProjectUuid(packageJson.id)
    ? packageJson.id.trim()
    : undefined;
  const projectName = readRequiredPackageString(packageJson, "name");
  const manifest = await readProjectManifestFromDirectory(projectDir);

  return {
    projectArg,
    projectDir,
    packageJsonPath,
    projectId,
    projectName,
    entries: manifest.entries, defaultEntry: manifest.defaultEntry,
    projectCard: manifest.projectCard,
    packageJson,
  };
}

async function ensureProjectCreated(options: {
  packageContext: PackageContext;
  groupId?: string;
  server: string;
  token: string;
  allowNewApplication?: boolean;
}): Promise<ProjectCreateResult> {
  const projectInfo = readProjectInfo(options.packageContext.packageJson);
  const projectId = options.packageContext.projectId;
  if (projectId !== undefined) {
    const existing = await fetchApi<{ id: string; name: string; entries: ProjectEntry[]; defaultEntry: string; visibility: ProjectCreateResult['visibility'] }>({
      server: options.server, token: options.token, path: `/api/projects/${encodeURIComponent(projectId)}`, method: 'GET',
    });
    if (existing.errCode === 0 && existing.data) {
      if (typeof existing.data.id !== 'string' || existing.data.id.toLowerCase() !== projectId.toLowerCase()) { throw new Error(i18n.t('projectCreationIdMismatch', { ns: 'cli' })); }
      return { projectId, projectName: existing.data.name, entries: existing.data.entries, defaultEntry: existing.data.defaultEntry, visibility: existing.data.visibility };
    }
    if (existing.errCode !== 404) { assertApiOk(existing); }
  }
  if (!options.allowNewApplication) { throw new Error(i18n.t('projectRegistrationRequired', { ns: 'cli' })); }
  const source = await readFile(options.packageContext.packageJsonPath, 'utf8');
  if (JSON.stringify(JSON.parse(source)) !== JSON.stringify(options.packageContext.packageJson)) { throw new Error(i18n.t('projectIdentityChanged', { ns: 'cli' })); }
  const created = await fetchApi<ProjectCreateResult>({
    server: options.server,
    token: options.token,
    path: "/api/projects",
    method: "POST",
    body: {
      name: options.packageContext.projectName,
      entries: options.packageContext.entries, defaultEntry: options.packageContext.defaultEntry,
      projectInfo,
      projectCard: options.packageContext.projectCard,
      ...(options.groupId?{groupId:options.groupId}:{}),
    },
  });
  if (created.errCode !== 0 || created.data === undefined) {
    printApiResponse(created);
    assertApiOk(created);
    throw new Error(i18n.t("projectCreationFailed", { ns: "cli" }));
  }

  if (!isProjectUuid(created.data.projectId) || created.data.projectId.toLowerCase() === projectId?.toLowerCase()) {
    throw new Error(i18n.t("projectCreationIdMismatch", { ns: "cli" }));
  }
  await writeProjectIdentity(options.packageContext.projectDir, source, created.data.projectId);
  return created.data;
}

async function readPackageJsonFile(packageJsonPath: string): Promise<Record<string, unknown>> {
  try {
    const raw = JSON.parse(await readFile(packageJsonPath, "utf8")) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error(i18n.t("packageMustBeObject", { ns: "cli", path: packageJsonPath }));
    }
    return raw as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Error) {
      throw error;
    }
    throw new Error(i18n.t("packageReadFailed", { ns: "cli", path: packageJsonPath }));
  }
}

function readRequiredPackageString(packageJson: Record<string, unknown>, key: string): string {
  const value = packageJson[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(i18n.t("packageStringRequired", { ns: "cli", key }));
  }
  return value.trim();
}

function readProjectPackageVersion(packageJson: Record<string, unknown>): string {
  const version = readRequiredPackageString(packageJson, "version");
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(i18n.t("packageVersionInvalid", { ns: "cli", version }));
  }
  return version;
}

async function uploadPackage(options: {
  projectId: string;
  archivePath: string;
  server: string;
  token: string;
}): Promise<ApiResponse<PreparationJob>> {
  const archiveBuffer = await readFile(options.archivePath);
  const archiveName = path.basename(options.archivePath);
  const query = new URLSearchParams({ fileName: archiveName });
  const response = await fetch(
    `${trimTrailingSlash(options.server)}/api/projects/${encodeURIComponent(options.projectId)}/package?${query.toString()}`,
    {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${options.token}`,
        'X-SteamHarness-Client-Entry':'cli',
        "content-type": "application/octet-stream",
        "x-steamharness-package-name": archiveName,
        "x-steamharness-locale": getCurrentLocale(),
      },
      body: new Blob([archiveBuffer]),
    },
  );

  return response.json() as Promise<ApiResponse<PreparationJob>>;
}

async function waitForPreparation(options: {
  projectId: string;
  jobId: string;
  server: string;
  token: string;
  pollIntervalMs?: number;
}): Promise<ApiResponse> {
  // CLI cancellation only stops polling; the persisted server job
  // remains queryable and continues independently.
  let previousStage = "";
  while (true) {
    const response = await fetchApi<PreparationJob>({
      server: options.server,
      token: options.token,
      path: `/api/projects/${encodeURIComponent(options.projectId)}/preparations/${encodeURIComponent(options.jobId)}`,
    });
    if (response.errCode !== 0 || response.data === undefined) {
      return response;
    }
    if (response.data.stage !== previousStage) {
      previousStage = response.data.stage;
      process.stderr.write(`${i18n.t("preparationProgress", {
        ns: "cli",
        status: response.data.status,
        stage: response.data.stage,
      })}\n`);
    }
    if (response.data.status === "success") {
      return {
        errCode: 0,
        errMessage: "",
        data: response.data.result,
      };
    }
    if (response.data.status === "failed") {
      return {
        errCode: 500,
        errMessage: response.data.failureReason ?? `Preparation failed during ${response.data.stage}.`,
        data: response.data,
      };
    }
    await delay(options.pollIntervalMs ?? 1_000);
  }
}

async function getPreparation(options: {
  projectId: string;
  jobId: string;
  server: string;
  token: string;
}): Promise<ApiResponse<PreparationJob>> {
  return fetchApi<PreparationJob>({
    server: options.server,
    token: options.token,
    path: `/api/projects/${encodeURIComponent(options.projectId)}/preparations/${encodeURIComponent(options.jobId)}`,
  });
}

async function fetchApi<T = unknown>(options: {
  server: string;
  token: string;
  path: string;
  method?: string;
  body?: unknown;
  auth?: boolean;
}): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {};

  if (options.auth !== false) {
    headers.authorization = `Bearer ${options.token}`;
    headers['X-SteamHarness-Client-Entry'] = 'cli';
  }

  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
  }

  headers["x-steamharness-locale"] = getCurrentLocale();

  if(options.method==='POST' && /^\/api\/projects\/[^/]+\/publish$/.test(options.path) && options.body && typeof options.body==='object') {
    const projectPath=options.path.replace(/\/publish$/,'');
    const project=await fetchApi<{entries:ProjectEntry[]}>({server:options.server,token:options.token,path:projectPath});assertApiOk(project);
    const revisions:Record<string,number>={};let sourceHash:string|undefined;
    for(const entry of project.data!.entries){
      const configurations=await fetchApi<ProjectConfigurationState>({server:options.server,token:options.token,path:`${projectPath}/configurations?target=draft&entryId=${encodeURIComponent(entry.entryId)}`});assertApiOk(configurations);
      revisions[entry.entryId]=configurations.data?.publicationRevision??configurations.data?.publication?.revision??0;
      sourceHash??=configurations.data?.sourceHash;
    }
    options={...options,body:{expectedSourceHash:sourceHash,...options.body,expectedConfigurationRevisions:revisions}};
  }
  const response = await fetch(`${trimTrailingSlash(options.server)}${options.path}`, {
    method: options.method ?? "GET",
    redirect: "error",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });

  return response.json() as Promise<ApiResponse<T>>;
}

async function copyProjectSource(sourceDir: string, targetDir: string): Promise<UploadPlan> { return copyProjectUploadFiles(sourceDir, targetDir); }

async function stageProjectSource(options: {
  projectDir: string;
  projectName: string;
  stagingRoot: string;
}): Promise<void> {
  const uploadPlan=await copyProjectSource(options.projectDir,path.join(options.stagingRoot,options.projectName));
  if(!uploadPlan.projectIgnoreConfigured)process.stderr.write(`${i18n.t('projectIgnoreWarning',{ns:'cli',files:uploadPlan.files.length,bytes:uploadPlan.totalBytes})}\n`);
}

export function normalizeProjectFilePath(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").replace(/^\.\/+/, "");
  if (
    normalized === "" ||
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(i18n.t("invalidProjectFilePath", { ns: "cli", path: filePath }));
  }
  return normalized;
}

function decodeProjectFileContent(file: {
  path: string;
  content: string;
  encoding?: "base64";
}): string | Buffer {
  if (file.encoding === undefined) {
    return file.content;
  }
  if (file.encoding !== "base64") {
    throw new Error(i18n.t("unsupportedProjectEncoding", { ns: "cli", path: file.path }));
  }

  const normalized = file.content.replace(/=+$/, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(file.content)) {
    throw new Error(i18n.t("invalidBase64Content", { ns: "cli", path: file.path }));
  }
  const decoded = Buffer.from(file.content, "base64");
  if (decoded.toString("base64").replace(/=+$/, "") !== normalized) {
    throw new Error(i18n.t("invalidBase64Content", { ns: "cli", path: file.path }));
  }
  return decoded;
}

function hashProjectSourceFiles(
  files: ReadonlyArray<{ path: string; content: string; encoding?: "base64" }>,
): string {
  const hash = createHash("sha256");
  const normalizedFiles = files.map((file) => ({
    file,
    path: normalizeProjectFilePath(file.path),
  })).sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  for (const item of normalizedFiles) {
    hash.update(item.path);
    hash.update("\0");
    hash.update(decodeProjectFileContent(item.file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function parseArgs(argv: string[]): ParsedArgs {
  const [command = "", ...rest] = argv;
  const positional: string[] = [];
  const local = ['', 'help', '--help', '-h', 'pack', 'login', 'logout'].includes(command);
  const ai = ['login', 'logout', 'status'].includes(command) && rest.slice(0, rest.includes('--') ? rest.indexOf('--') : undefined).includes('--ai');
  const purpose = ai ? 'ai' : 'project';
  const authConfig = local ? createEmptyProjectAuthConfig() : readCliAuthConfigSync(process.env, undefined, purpose);
  const envServer = (!local || command === 'login' && !ai)
    ? (ai ? process.env.STEAMHARNESS_AI_SERVER_URL : process.env.STEAMHARNESS_SERVER_URL)?.trim() || undefined : undefined;
  const envToken = !local && envServer
    ? (ai ? process.env.STEAMHARNESS_AI_API_KEY : process.env.STEAMHARNESS_SERVER_ADMIN_KEY)?.trim() || undefined : undefined;
  // The saved CLI login is only the fallback: a host that spawns this CLI
  // (SteamHarness Desktop) passes its own session through the environment,
  // and that is the server the command really talks to.
  const options: CliOptions = {
    server: envServer ?? (authConfig.serverUrl.trim() || defaultServerUrl()),
    token: envToken ?? authConfig.apiKey ?? "",
  };
  const effective: CliEffectiveTarget = {
    serverUrl: options.server,
    serverSource: envServer !== undefined
      ? "env"
      : authConfig.serverUrl.trim() !== "" ? "file" : "default",
    tokenSource: envToken !== undefined
      ? "env"
      : authConfig.apiKey.trim() !== "" ? "file" : "none",
  };

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];

    if (arg === "--") {
      positional.push(...rest.slice(index + 1));
      break;
    }

    switch (arg) {
      case '--ai':
        if (!['login', 'logout', 'status'].includes(command)) throw new Error('--ai is only available with login, logout, or status.');
        options.ai = true;
        break;
      case '--no-open':
        if (command !== 'login') throw new Error('--no-open is only available with login.');
        options.openBrowser = false;
        break;
      case "--server":
        options.server = requireValue(rest, (index += 1), "--server");
        effective.serverUrl = options.server;
        effective.serverSource = "flag";
        break;
      case "--token":
        options.token = requireValue(rest, (index += 1), "--token");
        effective.tokenSource = "flag";
        break;
      case "--group-id":
        options.groupId = requireValue(rest, (index += 1), "--group-id");
        break;
      case "--target":
        options.target = requireValue(rest, (index += 1), "--target");
        break;
      case "--version":
        throw new Error(i18n.t("versionOptionUnsupported", { ns: "cli" }));
      case "--layout": {
        const layout = requireValue(rest, ++index, "--layout");
        if (layout !== "workspace" && layout !== "project") throw new Error("--layout must be workspace or project.");
        options.layout = layout;
        break;
      }
      case "--mode": {
        const mode = requireValue(rest, ++index, "--mode");
        if (!["auto", "source", "release"].includes(mode)) throw new Error("--mode must be auto, source, or release.");
        options.mode = mode as ProjectDistributionMode; break;
      }
      case "--release-log":
        options.releaseLog = requireValue(rest, (index += 1), "--release-log");
        break;
      case "--file":
        options.file = requireValue(rest, (index += 1), "--file");
        break;
      case "--mime-type":
        options.mimeType = requireValue(rest, (index += 1), "--mime-type");
        break;
      case "--output":
        options.output = requireValue(rest, (index += 1), "--output");
        break;
      case "--path":
        options.path = requireValue(rest, (index += 1), "--path");
        break;
      case "--create":
        options.create = true;
        break;
      case "--no-wait":
        options.noWait = true;
        break;
      default:
        if (arg?.startsWith("--")) throw new Error(i18n.t("unknownWorkspaceOption", { ns: "cli", option: arg }));
        positional.push(arg);
        break;
    }
  }

  if (command === 'login' && options.ai && effective.serverSource !== 'flag') throw new Error('Usage: steamharness workspace login --ai --server <URL>');
  if (!local && effective.tokenSource !== 'flag') {
    const usesEnvToken = envToken && envServer && normalizeAuthServer(envServer) === normalizeAuthServer(options.server);
    if (!usesEnvToken) {
      const matching = readCliAuthConfigSync(process.env, options.server, purpose);
      options.token = cliAuthIsUsable(matching) ? matching.apiKey : '';
      effective.tokenSource = options.token ? 'file' : 'none';
    }
  }

  if (command === "upload" && options.noWait === true && options.releaseLog !== undefined) {
    throw new Error(i18n.t("noWaitReleaseLogConflict", { ns: "cli" }));
  }
  if (options.mimeType !== undefined && command !== "file-upload") {
    throw new Error(i18n.t("mimeTypeCommandUnsupported", { ns: "cli" }));
  }
  if (options.noWait === true && command !== "upload") {
    throw new Error(i18n.t("noWaitCommandUnsupported", { ns: "cli" }));
  }

  return {
    command,
    positional,
    options,
    effective: { ...effective, serverUrl: options.server },
  };
}

interface ProjectCreateResult {
  projectId: string;
  projectName: string;
  visibility: "private" | "public";
  entries: ProjectEntry[];
  defaultEntry: string;
}

interface PackageContext {
  projectArg: string;
  projectDir: string;
  packageJsonPath: string;
  projectId?: string;
  projectName: string;
  entries: ProjectEntry[];
  defaultEntry: string;
  projectCard?: ProjectManifest["projectCard"];
  packageJson: Record<string, unknown>;
}

function requireLogin(parsed: ParsedArgs): void {
  if (parsed.options.server.trim() === "" || parsed.options.token.trim() === "") {
    throw new Error(i18n.t("notLoggedIn", { ns: "cli" }));
  }
}

function requirePositional(parsed: ParsedArgs, index: number, name: string): string {
  const value = parsed.positional[index];

  if (value === undefined || value.trim() === "") {
    throw new Error(i18n.t("missingPositional", { ns: "cli", name }));
  }

  return value;
}

function requireValue(argv: string[], index: number, name: string): string {
  const value = argv[index];

  if (value === undefined || value.trim() === "") {
    throw new Error(i18n.t("missingOptionValue", { ns: "cli", name }));
  }

  return value;
}

function runCommand(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];

    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => {
      resolve({
        exitCode: 1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: `${Buffer.concat(stderr).toString("utf8")}${error.message}`,
      });
    });
    child.on("close", (exitCode) => {
      resolve({
        exitCode: exitCode ?? 1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

function printApiResponse(response: ApiResponse): void {
  console.log(JSON.stringify(response, null, 2));
}

function assertApiOk(response: ApiResponse): void {
  if (response.errCode !== 0) {
    if (response.errCode === 403) {
      process.stderr.write(`${formatForbiddenMessage(response)}\n`);
    }
    process.exitCode = 1;
  }
}

function formatForbiddenMessage(response: ApiResponse): string {
  const message = response.errMessage.toLowerCase();
  if (message.includes("permission denied")) {
    return i18n.t("forbiddenNoPermission", { ns: "cli" });
  }
  return i18n.t("forbiddenFallback", { ns: "cli", message: response.errMessage });
}

function printUsage(): void {
  const zh = i18n.language.startsWith('zh');
  console.log(`${i18n.t("workspaceHelp", { ns: "cli" })}\n  steamharness workspace login --ai --server <URL> [--no-open]\n  steamharness workspace status|logout [--ai] [--server <URL>]\n\n${zh
    ? 'pack 始终在本地运行；status 和 logout 管理本地凭证。其余命令需要连接服务器。'
    : 'pack always runs locally; status and logout manage local credentials. The other commands require a Server connection.'}`);
}

export function resolveRepoRoot(startDir = process.cwd()): string {
  if (process.env.STEAMHARNESS_REPO_ROOT !== undefined) {
    return path.resolve(process.env.STEAMHARNESS_REPO_ROOT);
  }

  // Source commands may start inside the Core repository workspace.
  for (const candidate of [startDir, CLI_MODULE_DIR]) {
    const repoRoot = findWorkspaceRepositoryRoot(candidate);
    if (repoRoot !== undefined) {
      return repoRoot;
    }
  }

  return process.cwd();
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function createTimestamp(): string {
  const date = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");

  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    "-",
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join("");
}

// keeps the CLI device-flow poll contract reusable in tests so
// slow_down / expired_token behavior stays stable across later phases.
export async function waitForDeviceToken(options: {
  server: string;
  deviceCode: string;
  intervalSeconds: number;
  expiresAt: string;
}): Promise<ApiResponse<DeviceTokenResult>> {
  try {
    const data = await new ServerAuthClient(options.server).poll({ ...options, userCode: "", verificationUri: "", verificationUriComplete: "" }, new AbortController().signal);
    return { errCode: 0, errMessage: "", data };
  } catch (error) {
    if (error instanceof ServerAuthError) return { errCode: error.status ?? 400, errMessage: error.message };
    throw error;
  }
}

async function openExternalBrowser(url: string): Promise<void> {
  const commands = process.platform === "darwin"
    ? [["open", url]]
    : process.platform === "win32"
      ? [["cmd", "/c", "start", "", url]]
      : [["xdg-open", url]];

  for (const [command, ...args] of commands) {
    const result = await runCommand(command, args);
    if (result.exitCode === 0) {
      return;
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readRetryAfterSeconds(data: unknown): number | undefined {
  if (typeof data !== "object" || data === null) {
    return undefined;
  }
  const value = (data as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

// keeps the server workspace CLI importable for unit tests without
// executing network or filesystem commands at module load time.
if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(translateSteamHarnessError(error));
    process.exitCode = 1;
  });
}

export {
  ensureProjectCreated,
  formatForbiddenMessage,
  decodeProjectFileContent,
  packProject,
  getPreparation,
  readPackageJsonFile,
  readProjectPackageContext,
  resolveRemoteProjectId,
  stageProjectSource,
  waitForPreparation,
};
