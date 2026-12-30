import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateProjectCardMetadata } from '@steamharness/project-card-metadata';
import type { DeclaredProjectInfo } from '@steamharness/project-info';
import { copyProjectRuntimeArchives, projectRuntimeSpec, readProjectRuntimeArchives } from './project-runtime-packages';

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
} & (
  | { dependencyMode: 'studio'; versions?: never; runtimePackageDirectory?: never }
  | { dependencyMode?: 'npm'; versions: { harness: string; cli: string }; runtimePackageDirectory?: never }
  | { dependencyMode?: 'fixed'; versions?: never; runtimePackageDirectory: string }
);
export interface CreatedTemplateProject {
  id: string;
  name: string;
  directory: string;
  projectType: ProjectTemplateType;
  entryFile: string;
}
export class ProjectTemplateError extends Error {
  constructor(readonly code: 'invalid-name' | 'invalid-template' | 'invalid-version' | 'invalid-parent' | 'directory-exists', message: string) {
    super(message);
    this.name = 'ProjectTemplateError';
  }
}

// Studio and the packaged CLI embed the assets. Read source files during development.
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

async function createProject(request: Omit<CreateProjectFromTemplateRequest, 'templateId'>, template: ProjectTemplateDefinition): Promise<CreatedTemplateProject> {
  request.signal?.throwIfAborted();
  const name = validateProjectName(request.name);
  const { versions, runtimePackageDirectory } = request;
  const studio = request.dependencyMode === 'studio';
  if (studio && (versions || runtimePackageDirectory !== undefined)) {
    throw new ProjectTemplateError('invalid-version', 'A Studio runtime project cannot pin its runtime packages.');
  }
  if (!studio && runtimePackageDirectory === undefined && (!versions || !exactVersion.test(versions.harness) || !exactVersion.test(versions.cli))) {
    throw new ProjectTemplateError('invalid-version', 'Project dependencies must use exact published versions.');
  }
  const archives = runtimePackageDirectory === undefined ? undefined : await readProjectRuntimeArchives(runtimePackageDirectory);
  const runtimeDependencies = studio ? {} : archives
    ? Object.fromEntries(archives.map(({ name, file }) => [name, projectRuntimeSpec(file)]))
    : { steamharness: versions!.harness, '@steamharness/cli': versions!.cli };
  let parent: string;
  try {
    if (!path.isAbsolute(request.parentDirectory)) { throw new Error('Not absolute'); }
    parent = await realpath(request.parentDirectory);
    if (!(await stat(parent)).isDirectory()) { throw new Error('Not a directory'); }
  } catch { throw new ProjectTemplateError('invalid-parent', 'Choose an existing parent folder.'); }
  const directory = path.join(parent, name);
  if (!template.files.includes(template.entryFile)) {
    throw new ProjectTemplateError('invalid-template', `Missing built template entry: ${template.entryFile}`);
  }
  const projectCard = generateProjectCardMetadata(template.projectType);
  const projectInfo: DeclaredProjectInfo = { localizedNames: { en: name, 'zh-CN': name }, declarations: [], platformSupport: { mode: 'agnostic' } };
  const packageName = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  const templatePackage = template.files.includes('package.json')
    ? JSON.parse(await readTemplateAsset(template.sources?.['package.json'] ?? `${template.id}/package.json`)) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    } : undefined;
  const devDependencies = {
    ...(template.files.includes('build.mjs') && !templatePackage ? { esbuild: '0.28.2' } : {}),
    ...templatePackage?.devDependencies,
    ...runtimeDependencies,
  };
  const build = template.files.includes('build.mjs') ? { build: 'node build.mjs' } : {};
  const manifest = {
    name: packageName, version: '0.1.0', private: true, type: 'module',
    ...(studio ? { steamharnessRuntimeSource: 'studio', ...(build.build && { scripts: build }) } : {
      scripts: { dev: 'steamharness web .', release: 'steamharness release .', inspect: 'steamharness structure .', ...build,
        ...(template.projectType === 'kanban' ? {} : { 'run:json': 'steamharness json .' }) },
    }),
    ...(templatePackage?.dependencies && { dependencies: templatePackage.dependencies }),
    ...(Object.keys(devDependencies).length && { devDependencies }),
  };
  const projectManifest = {
    id: randomUUID(), name, version: "0.1.0",
      entries: [{ entryId: 'main', type: template.projectType, name, root: '.', entry: template.entryFile, configuration: 'configuration.json', projectCard,
        ...(template.folderContext === true && { folderContext: true }) }],
      defaultEntry: 'main',
      projectCard,
      projectInfo,
  };
  // Read and render everything before reserving the destination folder.
  const files = await Promise.all(template.files.filter(filename => filename !== 'package.json').map(async filename => {
    const content = studio && filename === 'README.md' && !templatePackage
      ? '# __PROJECT_TITLE__\n\nOpen this project in SteamHarness Studio to edit and run it. It uses the Core and CLI bundled with your current Studio.\n\n在 SteamHarness Studio 中打开项目即可编辑和运行。项目使用当前 Studio 自带的 Core 和 CLI。\n'
      : await readTemplateAsset(template.sources?.[filename] ?? `${template.id}/${filename}`);
    return { filename, content: content.replaceAll('__PROJECT_NAME_HTML__', () => escapeHtml(name)).replaceAll('__PROJECT_TITLE__', () => name) };
  }));
  request.signal?.throwIfAborted();
  try { await mkdir(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') { throw new ProjectTemplateError('directory-exists', 'The project folder already exists.'); }
    throw error;
  }
  try {
    if (archives) await copyProjectRuntimeArchives(directory, archives, request.signal);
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
  return { id: projectManifest.id, name, directory, projectType: template.projectType, entryFile: template.entryFile };
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

/** Templates require the current SDK and are authored against its public API. */
export async function prepareProjectTemplateRuntime(_directory: string, signal?: AbortSignal): Promise<boolean> { signal?.throwIfAborted(); return false; }
