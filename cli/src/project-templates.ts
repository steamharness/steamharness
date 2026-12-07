import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateProjectCardMetadata, type ProjectCardMetadata } from '@steamharness/project-card-metadata';
import type { DeclaredProjectInfo } from '@steamharness/project-info';
import { isProjectUuid } from '@steamharness/workflow-ids';
import { copyProjectRuntimeArchives, projectRuntimeSpec, readProjectRuntimeArchives } from './project-runtime-packages';
import { parseJsonSummaryOptions } from './project-templates/workflow-draft/json-summary';

export type ProjectTemplateType = 'workflow' | 'bot' | 'kanban';
export interface ProjectTemplateDefinition {
  id: string;
  projectType: ProjectTemplateType;
  kind: 'starter' | 'example';
  name: Record<'en' | 'zh-CN', string>;
  description: Record<'en' | 'zh-CN', string>;
  files: string[];
  sources?: Record<string, string>;
  entryFile: string;
  folderContext?: true;
}
export type CreateProjectFromTemplateRequest = {
  templateId: string;
  name: string;
  parentDirectory: string;
  signal?: AbortSignal;
  /** Leave the ID empty so the destination host can register after opening the project. */
  deferProjectId?: boolean;
  allocateProjectId?: (project: TemplateProjectRegistration) => Promise<string>;
} & ({ versions: { harness: string; cli: string }; runtimePackageDirectory?: never } | { versions?: never; runtimePackageDirectory: string });
export interface TemplateProjectRegistration {
  name: string; entries: import("@steamharness/project-manifest").ProjectEntry[]; defaultEntry: string; projectInfo: DeclaredProjectInfo; projectCard: ProjectCardMetadata;
}
export interface CreatedTemplateProject {
  id: string;
  idAllocationError?: string;
  name: string;
  directory: string;
  projectType: ProjectTemplateType;
  entryFile: string;
}
export class ProjectTemplateError extends Error {
  constructor(readonly code: 'invalid-name' | 'invalid-template' | 'invalid-version' | 'invalid-parent' | 'directory-exists' | 'invalid-id' | 'identity-changed', message: string) {
    super(message);
    this.name = 'ProjectTemplateError';
  }
}

// Studio embeds the template assets during bundling. The standalone CLI reads its installed files.
declare const __STEAMHARNESS_PROJECT_TEMPLATE_ASSETS__: Readonly<Record<string, string>>;

const templateRoot = fileURLToPath(new URL('./project-templates/', import.meta.url));

async function readTemplateAsset(filename: string): Promise<string> {
  if (typeof __STEAMHARNESS_PROJECT_TEMPLATE_ASSETS__ === 'undefined') {
    return readFile(path.join(templateRoot, filename), 'utf8');
  }
  if (!Object.hasOwn(__STEAMHARNESS_PROJECT_TEMPLATE_ASSETS__, filename)) {
    throw new ProjectTemplateError('invalid-template', `Missing packaged project template asset: ${filename}`);
  }
  return __STEAMHARNESS_PROJECT_TEMPLATE_ASSETS__[filename]!;
}
const exactVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function validateProjectName(value: string): string {
  const name = value.trim();
  if (!name || name.length > 120 || Buffer.byteLength(name, 'utf8') > 240 || /[<>:"/\\|?*\x00-\x1f\x7f]/.test(name) || /[. ]$/.test(name) || /^\./.test(name)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
    throw new ProjectTemplateError('invalid-name', 'Choose a name that is valid as a folder on Windows, macOS and Linux.');
  }
  return name;
}

function safeRelative(filename: string): boolean {
  return !!filename && !filename.includes('\\') && !path.posix.isAbsolute(filename)
    && filename.split('/').every(part => !!part && part !== '.' && part !== '..' && !part.includes(':'));
}

export async function listProjectTemplates(): Promise<ProjectTemplateDefinition[]> {
  const templates: ProjectTemplateDefinition[] = JSON.parse(await readTemplateAsset('catalog.json'));
  const ids = new Set<string>();
  for (const template of templates) {
    if (!/^[a-z][a-z0-9-]*$/.test(template.id) || ids.has(template.id) || !['workflow', 'bot', 'kanban'].includes(template.projectType)
      || !['starter', 'example'].includes(template.kind) || !Array.isArray(template.files) || !template.files.every(safeRelative)
      || !(template.files.includes(template.entryFile) || template.entryFile === 'dist/steamharness/build/main/index.html' && template.files.includes('build.mjs')) || Object.values(template.sources ?? {}).some(source => !safeRelative(source))
      || (template.folderContext !== undefined && (template.projectType !== 'bot' || template.folderContext !== true))
      || ['en', 'zh-CN'].some(locale => !template.name?.[locale as 'en'] || !template.description?.[locale as 'en'])) {
      throw new ProjectTemplateError('invalid-template', 'Invalid project template catalog.');
    }
    ids.add(template.id);
  }
  return templates;
}

export async function createProjectFromTemplate(request: CreateProjectFromTemplateRequest): Promise<CreatedTemplateProject> {
  request.signal?.throwIfAborted();
  const template = (await listProjectTemplates()).find(entry => entry.id === request.templateId);
  if (!template) { throw new ProjectTemplateError('invalid-template', 'Unknown project template.'); }
  return createProject(request, template);
}

/** The draft is a fixed Workflow, not a template that can supply arbitrary project source. */
export async function createJsonSummaryDraft(request: Omit<CreateProjectFromTemplateRequest, 'templateId' | 'allocateProjectId' | 'deferProjectId'> & { options: unknown }, allocateProjectId?: CreateProjectFromTemplateRequest['allocateProjectId']): Promise<CreatedTemplateProject> {
  const options = parseJsonSummaryOptions(request.options);
  const template: ProjectTemplateDefinition = {
    id: 'workflow-draft', projectType: 'workflow', kind: 'starter', name: { en: 'JSON summary', 'zh-CN': 'JSON 汇总' },
    description: { en: '', 'zh-CN': '' }, entryFile: 'index.ts', files: ['index.ts', 'json-summary.ts'],
  };
  // Only the host can supply an allocator; never copy identity or credentials from the original run.
  const { name, parentDirectory, signal, versions, runtimePackageDirectory } = request;
  return createProject({ name, parentDirectory, signal, allocateProjectId, ...(runtimePackageDirectory === undefined ? { versions: versions! } : { runtimePackageDirectory }) }, template,
    { filename: 'draft-options.json', content: JSON.stringify(options, null, 2) + '\n' });
}

async function createProject(request: Omit<CreateProjectFromTemplateRequest, 'templateId'>, template: ProjectTemplateDefinition, extra?: { filename: string; content: string }): Promise<CreatedTemplateProject> {
  request.signal?.throwIfAborted();
  const name = validateProjectName(request.name);
  const { versions, runtimePackageDirectory } = request;
  if (runtimePackageDirectory === undefined && (!versions || !exactVersion.test(versions.harness) || !exactVersion.test(versions.cli))) {
    throw new ProjectTemplateError('invalid-version', 'Project dependencies must use exact published versions.');
  }
  const archives = runtimePackageDirectory === undefined ? undefined : await readProjectRuntimeArchives(runtimePackageDirectory);
  const runtimeDependencies = archives
    ? Object.fromEntries(archives.map(({ name, file }) => [name, projectRuntimeSpec(file)]))
    : { steamharness: versions!.harness, '@steamharness/cli': versions!.cli };
  let parent: string;
  try {
    if (!path.isAbsolute(request.parentDirectory)) { throw new Error('Not absolute'); }
    parent = await realpath(request.parentDirectory);
    if (!(await stat(parent)).isDirectory()) { throw new Error('Not a directory'); }
  } catch { throw new ProjectTemplateError('invalid-parent', 'Choose an existing parent folder.'); }
  const directory = path.join(parent, name);
  const projectCard = generateProjectCardMetadata(template.projectType);
  const projectInfo: DeclaredProjectInfo = { localizedNames: { en: name, 'zh-CN': name }, declarations: [], platformSupport: { mode: 'agnostic' } };
  const packageName = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  const manifest = {
    name: packageName, version: '0.1.0', private: true, type: 'module',
    scripts: { dev: 'steamharness web .', release: 'steamharness release .', inspect: 'steamharness structure .',
      ...(template.files.includes('build.mjs') ? { build: 'node build.mjs' } : {}),
      ...(template.projectType === 'kanban' ? {} : { 'run:json': 'steamharness json .' }) },
    devDependencies: { ...runtimeDependencies, ...(template.files.includes('build.mjs') ? { esbuild: '0.28.2' } : {}) },
  };
  const projectManifest = {
    id: "", name, version: "0.1.0",
      entries: [{ entryId: 'main', type: template.projectType, name, root: '.', entry: template.entryFile, configuration: 'configuration.json',
        ...(template.folderContext === true && { folderContext: true }) }],
      defaultEntry: 'main',
      projectCard,
      projectInfo,
  };
  // Read and render everything before reserving the destination folder.
  const files = await Promise.all(template.files.map(async filename => {
    const content = await readTemplateAsset(template.sources?.[filename] ?? `${template.id}/${filename}`);
    return { filename, content: content.replaceAll('__PROJECT_NAME_HTML__', () => escapeHtml(name)).replaceAll('__PROJECT_TITLE__', () => name) };
  }));
  if (extra) files.push(extra);
  request.signal?.throwIfAborted();
  try { await mkdir(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') { throw new ProjectTemplateError('directory-exists', 'The project folder already exists.'); }
    throw error;
  }
  let idAllocationError: string | undefined;
  try {
    if (archives) await copyProjectRuntimeArchives(directory, archives, request.signal);
    if (!request.deferProjectId && request.allocateProjectId) {
      try {
        projectManifest.id = await request.allocateProjectId({ name, entries: projectManifest.entries, defaultEntry: projectManifest.defaultEntry, projectInfo, projectCard });
        if (!isProjectUuid(projectManifest.id)) { throw new ProjectTemplateError('invalid-id', 'The Server returned an invalid project ID.'); }
      } catch (error) {
        request.signal?.throwIfAborted();
        projectManifest.id = '';
        idAllocationError = error instanceof Error ? error.message : String(error);
      }
    }
    request.signal?.throwIfAborted();
    await writeFile(path.join(directory, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
    await writeFile(path.join(directory, 'steamharness.json'), `${JSON.stringify(projectManifest, null, 2)}\n`, { flag: 'wx' });
    await writeFile(path.join(directory, '.gitignore'), 'node_modules/\n/dist/\n.env\n.env.*\n*.log\n', { flag: 'wx' });
    await writeFile(path.join(directory, '.steamharnessignore'), '.git/\nnode_modules/\ndist/steamharness/cache/\ndist/steamharness/reports/\ndist/steamharness/release/\ndist/steamharness/tmp/\n.env\n.env.*\n*.log\n', { flag: 'wx' });
    if (!files.some(file => file.filename === 'configuration.json')) await writeFile(path.join(directory,'configuration.json'), JSON.stringify({version:1,fields:[]},null,2)+'\n',{flag:'wx'});
    for (const file of files) {
      request.signal?.throwIfAborted();
      await mkdir(path.dirname(path.join(directory, file.filename)), { recursive: true });
      await writeFile(path.join(directory, file.filename), file.content, { flag: 'wx' });
    }
    request.signal?.throwIfAborted();
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  return { id: projectManifest.id, ...(idAllocationError === undefined ? {} : { idAllocationError }), name, directory, projectType: template.projectType, entryFile: template.entryFile };
}

/** Retry registration without regenerating source files or replacing concurrent edits. */
export async function registerTemplateProject(request: {
  directory: string; signal?: AbortSignal; allocateProjectId: (project: TemplateProjectRegistration) => Promise<string>;
}): Promise<string> {
  request.signal?.throwIfAborted();
  const filename = path.join(request.directory, 'steamharness.json'), source = await readFile(filename, 'utf8');
  const manifest = JSON.parse(source);
  if (manifest.id !== '') { throw new ProjectTemplateError('identity-changed', 'Project identity changed. Open the project folder to review it.'); }
  const id = await request.allocateProjectId({ name: manifest.name, entries: manifest.entries, defaultEntry: manifest.defaultEntry,
    projectInfo: manifest.projectInfo, projectCard: manifest.projectCard });
  request.signal?.throwIfAborted();
  if (!isProjectUuid(id)) { throw new ProjectTemplateError('invalid-id', 'The Server returned an invalid project ID.'); }
  const temporary = path.join(request.directory, `.steamharness-identity-${randomUUID()}.tmp`);
  try {
    const indentation = /\n([\t ]+)\S/.exec(source)?.[1] ?? '  ';
    const content = JSON.stringify({ ...manifest, id }, null, indentation) + '\n';
    await writeFile(temporary, source.includes('\r\n') ? content.replaceAll('\n', '\r\n') : content,
      { flag: 'wx', mode: (await stat(filename)).mode & 0o777 });
    request.signal?.throwIfAborted();
    if (await readFile(filename, 'utf8') !== source) { throw new ProjectTemplateError('identity-changed', 'Project identity changed. Open the project folder to review it.'); }
    await rename(temporary, filename);
  } finally { await rm(temporary, { force: true }); }
  return id;
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

/** Templates require the current SDK and are authored against its public API. */
export async function prepareProjectTemplateRuntime(_directory: string, signal?: AbortSignal): Promise<boolean> { signal?.throwIfAborted(); return false; }
