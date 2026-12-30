import { cp, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import capabilities from '../config/capabilities.json' with { type: 'json' };

const studioTypesEntry = 'node_modules/@steamharness/studio-types/index.js';
const studioTypesSource = new URL('../extensions/studio-workstation/runtime/studio-types.cjs', import.meta.url);

export async function installStudioTypes(extension) {
  await cp(studioTypesSource, path.join(extension, studioTypesEntry));
}

// Read through the same extension directory that VS Code registers (or ships).
export async function verifyWorkbenchPayload(extension, { createProjects = false } = {}) {
  const json = async file => JSON.parse(await readFile(path.join(extension, file), 'utf8'));
  const manifest = await json('package.json');
  const files = [manifest.main, manifest.browser, 'dist/extension.js', 'dist/project-templates.mjs', 'dist/project-template-versions.json',
    studioTypesEntry,
    'package.nls.json', 'package.nls.zh-cn.json', path.posix.join(manifest.l10n, 'bundle.l10n.json'), path.posix.join(manifest.l10n, 'bundle.l10n.zh-cn.json'),
    'dist/workflow-process-service.cjs', 'dist/project-usage-worker.cjs', 'dist/bot-management-worker.mjs',
    'dist/account-ui.js', 'dist/account-ui.css', 'dist/login-ui.js', 'dist/login-ui.css',
    'dist/bot-chat-ui.js', 'dist/bot-chat-ui.css', 'dist/git-review-ui.js', 'dist/git-review-ui.css',
    'dist/workflow-workbench-ui.js', 'dist/workflow-workbench-ui.css',
    'dist/kanban-launch-ui.js', 'dist/kanban-launch-ui.css',
    'dist/document-preview/main.js', 'dist/document-preview/main.css', 'dist/developer-assistant/project/steamharness.release.json',
    'dist/analysis/steamharness.release.json',
    ...capabilities.kanbanProjectCreation.assistantSkills.map(skill => `dist/developer-assistant/skills/${skill}/SKILL.md`)];
  for (const file of new Set(files)) {
    const info = typeof file === 'string' && await stat(path.join(extension, file)).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    });
    if (!info || !info.isFile() || !info.size) throw new Error(`Missing Studio extension payload: ${file} (${extension})`);
  }
  const plugin = await readFile(path.join(extension, studioTypesEntry));
  if (!plugin.equals(await readFile(studioTypesSource))) throw new Error('Studio TypeScript plugin does not match the source.');
  const bundle = await import(pathToFileURL(path.join(extension, 'dist/project-templates.mjs')).href);
  const templates = await bundle.listProjectTemplates();
  for (const type of ['workflow', 'bot', 'kanban']) {
    if (!templates.some(item => item.projectType === type && item.kind === 'starter')) throw new Error(`Missing Studio starter template: ${type}`);
  }
  for (const id of capabilities.kanbanProjectCreation.exampleTemplates) {
    if (!templates.some(item => item.id === id && item.projectType === 'kanban' && item.kind === 'example')) {
      throw new Error(`Missing Studio Kanban example: ${id}`);
    }
  }
  if (createProjects) {
    const versions = await json('dist/project-template-versions.json');
    const parentDirectory = await mkdtemp(path.join(tmpdir(), 'studio-payload-'));
    try {
      for (const template of templates) {
        const follow = await bundle.createProjectFromTemplate({ name: template.id + '-studio', templateId: template.id, dependencyMode: 'studio', parentDirectory });
        const pkg = JSON.parse(await readFile(path.join(follow.directory, 'package.json'), 'utf8'));
        if (pkg.steamharnessRuntimeSource !== 'studio' || pkg.devDependencies?.steamharness || pkg.devDependencies?.['@steamharness/cli']) {
          throw new Error(`Invalid Studio runtime template: ${template.id}`);
        }
        const project = await bundle.createProjectFromTemplate({ name: template.id, templateId: template.id, versions, parentDirectory });
        const declaration = JSON.parse(await readFile(path.join(project.directory, 'steamharness.json'), 'utf8'));
        if (!declaration.entries.some(entry => entry.type === template.projectType && entry.entry === template.entryFile)) {
          throw new Error(`Invalid generated Studio project: ${template.id}`);
        }
        for (const file of template.files) {
          if (!(await stat(path.join(project.directory, file))).isFile()) throw new Error(`Missing generated template file: ${template.id}/${file}`);
        }
      }
    } finally { await rm(parentDirectory, { recursive: true, force: true }); }
  }
  return templates.length;
}
