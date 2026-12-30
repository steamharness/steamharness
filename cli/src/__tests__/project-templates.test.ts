import { offlineModel } from "./offline-model";
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createProjectFromTemplate, listProjectTemplates, prepareProjectTemplateRuntime, validateProjectName } from '../project-templates';
import { createWebRuntime } from '../web/runtime';
import { resolveHarnessRoot } from './harness-source';
import { defaultProjectCardIcon, getProjectCardColorContrastRatio } from '@steamharness/project-card-metadata';
import { runtimeStorageService } from './runtime-storage-service';

const folders: string[] = [];
const versions = { harness: '0.2.4-20260929001', cli: '0.2.4-20261013009.codex-studio-integration' };
const packagedTemplates = await import(new URL('../../dist/project-templates.mjs', import.meta.url).href) as typeof import('../project-templates');
afterEach(async () => { for (const folder of folders.splice(0)) { await rm(folder, { recursive: true, force: true }); } });
async function parent() {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'project-templates-')));
  folders.push(directory); return directory;
}
async function linkCore(directory: string) {
  const harnessRoot = await resolveHarnessRoot();
  await mkdir(path.join(directory, 'node_modules'));
  await symlink(harnessRoot, path.join(directory, 'node_modules/steamharness'), process.platform === 'win32' ? 'junction' : 'dir');
}

describe('project templates', () => {
  it('inspects every Studio template offline and runs both source and release without a local SDK', async () => {
    const parentDirectory = await parent();
    const entry = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
    for (const template of await packagedTemplates.listProjectTemplates()) {
      const { directory } = await packagedTemplates.createProjectFromTemplate({ templateId: template.id, name: template.id, parentDirectory, dependencyMode: 'studio' });
      const run = async (cwd: string, ...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath, [entry, ...args], {
        cwd, env: { ...process.env, STEAMHARNESS_STUDIO_RUNTIME: '1', HOME: parentDirectory, USERPROFILE: parentDirectory }, timeout: 30_000,
      })).stdout);
      const check = async (root: string) => {
        const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
        expect(pkg.steamharnessRuntimeSource).toBe('studio');
        expect(pkg.devDependencies?.steamharness).toBeUndefined();
        expect(pkg.devDependencies?.['@steamharness/cli']).toBeUndefined();
        expect(pkg.scripts?.dev).toBeUndefined();
        expect(await readdir(root)).not.toContain('node_modules');
        expect(await readdir(root)).not.toContain('vendor');
        const inspected = await run(root, 'web', '.', '--inspect', '--json', '--no-open');
        expect(inspected.errors).toEqual([]);
        expect(inspected.projects[0].projectType).toBe(template.projectType);
      };
      await check(directory);
      if (template.id !== 'workflow-hello') continue;
      expect((await run(directory, 'json', '.')).status).toBe('success');
      const release = await run(directory, 'release', '.', '--json');
      await check(release.directory);
      expect((await run(release.directory, 'json', '.')).status).toBe('success');
      expect(await readdir(directory)).not.toContain('node_modules');
    }
  }, 90_000);
  it('ships both Bot engines as starters alongside Workflow and Kanban templates', async () => {
    const templates = await listProjectTemplates();
    expect(templates.filter(template => template.kind === 'starter').map(template => template.id)).toEqual([
      'workflow-starter', 'bot-starter', 'bot-llm', 'kanban-starter',
    ]);
    expect(templates.filter(template => template.projectType === 'bot').map(template => template.id)).toEqual(['bot-starter', 'bot-llm']);
    expect(templates.filter(template => template.kind === 'example').map(template => template.id)).toEqual(['workflow-hello', 'workflow-dev-server', 'kanban-shadcn']);
    expect(templates.every(template => template.name.en && template.name['zh-CN'] && template.description.en && template.description['zh-CN'])).toBe(true);
  });

  it('renders a starter README from the CLI asset directory', async () => {
    const name = 'Workflow on disk';
    const project = await createProjectFromTemplate({ templateId: 'workflow-starter', name, parentDirectory: await parent(), versions });
    const readme = await readFile(new URL('../project-templates/workflow-starter/README.md', import.meta.url), 'utf8');
    expect(await readFile(path.join(project.directory, 'README.md'), 'utf8')).toBe(readme.replace('__PROJECT_TITLE__', name));
  });

  it('ships the editable shadcn example and all assets needed to preview it immediately', async () => {
    const { directory, entryFile } = await packagedTemplates.createProjectFromTemplate({
      templateId: 'kanban-shadcn', name: 'Release planning', parentDirectory: await parent(), versions,
    });
    const json = async (filename: string) => JSON.parse(await readFile(path.join(directory, filename), 'utf8'));
    const pkg = await json('package.json');
    expect(pkg.name).toBe('release-planning');
    expect(pkg.scripts.build).toBe('node build.mjs');
    expect(pkg.dependencies).toHaveProperty('react');
    expect(pkg.devDependencies.steamharness).toBe(versions.harness);
    expect(pkg.devDependencies['@steamharness/cli']).toBe(versions.cli);
    expect((await json('steamharness.json')).entries[0]).toMatchObject({ entry: entryFile, type: 'kanban' });
    expect(await json('components.json')).toMatchObject({ style: 'base-nova', rsc: false });
    expect(await readFile(path.join(directory, 'README.md'), 'utf8')).toContain('sidebar-07');
    for (const component of ['calendar', 'chart', 'dialog', 'field', 'sidebar', 'table']) {
      expect(await readFile(path.join(directory, 'src/components/ui', `${component}.tsx`), 'utf8')).not.toBe('');
    }
    const html = await readFile(path.join(directory, entryFile), 'utf8');
    const assets = [...html.matchAll(/(?:src|href)="(\.\/assets\/[^"]+)"/g)].map(match => match[1]);
    expect(assets.some(file => file.endsWith('.js'))).toBe(true);
    expect(assets.some(file => file.endsWith('.css'))).toBe(true);
    for (const file of assets) {
      expect(await readFile(path.join(directory, path.dirname(entryFile), file), 'utf8')).not.toBe('');
    }
    expect(await readdir(directory)).not.toContain('node_modules');
  });

  it('runs every offline template with its own stable local identity and no authored ID', async () => {
    const connection = await runtimeStorageService().start();
    const model = await offlineModel();
    try {
    const parentDirectory = await parent(), ids = new Set<string>();
    const templates = await packagedTemplates.listProjectTemplates();
    for (const template of templates) {
      const created = await packagedTemplates.createProjectFromTemplate({ templateId: template.id, name: template.id, parentDirectory, versions });
      expect(created.id).toMatch(/^[a-f0-9-]{36}$/);
      const manifest = JSON.parse(await readFile(path.join(created.directory, 'steamharness.json'), 'utf8'));
      const npm = JSON.parse(await readFile(path.join(created.directory, 'package.json'), 'utf8'));
      expect(npm).toMatchObject({private:true, devDependencies:{steamharness:versions.harness,'@steamharness/cli':versions.cli}});
      expect(npm).not.toHaveProperty('steamharnessRuntime');
      expect(npm).not.toHaveProperty('id'); expect(npm).not.toHaveProperty('steamHarness');
      expect(npm.scripts.inspect).toBe('steamharness structure .');
      if (template.projectType === 'kanban') expect(npm.scripts).not.toHaveProperty('run:json');
      else expect(npm.scripts['run:json']).toBe('steamharness json .');
      expect(manifest).toMatchObject({ id: created.id,
        version: "0.1.0", defaultEntry:'main',entries:[{entryId:'main',type:template.projectType}] });
      const folderContext = template.id === 'bot-starter' ? true : undefined;
      expect(manifest.entries[0].folderContext).toBe(folderContext);
      expect(JSON.stringify(manifest)).not.toMatch(/link:|file:|workspace:|\/Users\//);
      const card = manifest.projectCard;
      expect(card.icon).toBe(defaultProjectCardIcon(template.projectType));
      expect(manifest.entries[0].projectCard).toEqual(card);
      expect(getProjectCardColorContrastRatio(card.iconColor, card.iconBackgroundColor)).toBeGreaterThanOrEqual(4.5);
      for (const filename of template.files) { expect((await readFile(path.join(created.directory, filename))).length).toBeGreaterThan(0); }
      await linkCore(created.directory);
      await prepareProjectTemplateRuntime(created.directory);
      const runtime = createWebRuntime(created.directory, path.join(parentDirectory, 'data'), () => connection, { userSettings: () => model.settings });
      try {
        const inspected = await runtime.inspect([created.directory]); expect(inspected.errors).toEqual([]);
        const project = { ...inspected.projects[0], uri: pathToFileURL(created.directory).href }; expect(project.projectType).toBe(template.projectType);
        ids.add(project.id);
        expect((await runtime.inspect([created.directory])).projects[0].id).toBe(project.id);
        expect(JSON.parse(await readFile(path.join(created.directory, 'steamharness.json'), 'utf8')).id).toBe(created.id);
        expect(project.entries.find(entry => entry.entryId === project.defaultEntry)?.folderContext).toBe(folderContext);
        expect(project.aggregateProjectCard).toMatchObject(card);
        if (template.projectType === 'kanban') { continue; }
        if (template.id === 'workflow-dev-server') {
          let detectedUrl = '';
          let settled: { status?: string; error?: unknown; logs?: string } | undefined;
          const running = runtime.run({ project: { ...project, conversation: undefined }, conversationId: 'dev-server-demo', runId: 'dev-server-run',
            entrypointId: project.defaultEntrypoint, args: ['--port', '0'] }, event => {
            const chunk = event.type === 'node_chunk' ? event.chunk as { type?: string; delta?: unknown } | undefined : undefined;
            if (chunk?.type === 'output_item_delta' && typeof chunk.delta === 'string') {
              const match = chunk.delta.match(/http:\/\/localhost:\d+\//);
              if (match && !detectedUrl) detectedUrl = match[0];
            }
          }).then(report => { settled = report; return report; }, error => { settled = { error: String(error) }; throw error; });
          const deadline = Date.now() + 10_000;
          while (!detectedUrl && !settled && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 40));
          expect(detectedUrl, JSON.stringify(settled)).toMatch(/^http:\/\/localhost:\d+\/$/);
          const ping = await fetch(`${detectedUrl}api/ping`).then(res => res.json()) as { ok: boolean };
          expect(ping.ok).toBe(true);
          runtime.cancel('dev-server-run');
          await running.catch(() => undefined);
          let closed = false;
          for (let attempt = 0; attempt < 30; attempt++) {
            try { await fetch(`${detectedUrl}api/ping`); await new Promise(resolve => setTimeout(resolve, 50)); }
            catch { closed = true; break; }
          }
          expect(closed).toBe(true);
          continue;
        }
        const execute = (round: number) => runtime.run({ project: { ...project, conversation: undefined }, conversationId: 'persistent-chat', runId: `round-${round}`,
          entrypointId: project.defaultEntrypoint, args: template.projectType === 'bot' ? ['--message', 'Local reply'] : [] }, () => {});
        const first = await execute(1); expect(first.status).toBe('success');
        const output = first.output?.items?.filter(item => !item.display && item.metadata?.kind !== 'agent-session').map(item => item.content).join('');
        expect(output).toBe(template.id === 'workflow-starter' ? 'Ready' : template.id === 'workflow-hello' ? 'Hello'
          : 'Local reply');
        if (template.projectType === 'bot') {
          const engine = template.id === 'bot-starter' ? 'agent' : 'llm';
          expect(project.conversation?.engine).toBe(engine);
          const answer = first.output?.items?.find(item => item.id === 'agent-answer');
          expect(answer?.content).toBe('Local reply');
          if (engine === 'agent') expect(answer).toMatchObject({ title: 'Output', collapsed: false });
          const second = await execute(2);
          expect(second.status).toBe('success');
          expect(second.output?.items?.find(item => item.id === 'agent-answer')?.content).toBe('Local reply');
        }
      } finally { runtime.dispose(); }
    }
    expect(ids.size).toBe(templates.length);
    } finally { await connection.close(); await model.close(); }
  }, 60_000);

  it('preserves authored template sources when preparing the installed runtime', async () => {
    const created = await createProjectFromTemplate({templateId:'workflow-starter',name:'current',parentDirectory:await parent(),versions});
    const filename=path.join(created.directory,'index.ts'),source=await readFile(filename,'utf8');
    await writeFile(filename,source+'\n// User changes\n');
    expect(await prepareProjectTemplateRuntime(created.directory)).toBe(false);
    expect(await readFile(filename,'utf8')).toBe(source+'\n// User changes\n');
  });

  it('retains useful script diagnostics from inspection instead of reporting only the validation summary', async () => {
    const created = await createProjectFromTemplate({ templateId: 'workflow-starter', name: 'invalid', parentDirectory: await parent(), versions });
    await linkCore(created.directory);
    await writeFile(path.join(created.directory, 'index.ts'), 'export const executor = {};');
    const runtime = createWebRuntime(created.directory, path.join(await parent(), 'data'), () => {});
    try {
      const result = await runtime.inspect([created.directory]);
      expect(result.projects).toEqual([]);
      expect(result.errors.join('\n')).toMatch(/script validation failed[\s\S]*Project must export steamharness\.defineExecutor/);
    } finally { runtime.dispose(); }
  });

  it.each(['', '..', '../escape', 'a/b', 'a\\b', 'nul', 'COM1.txt', 'a:b', 'a?', 'trailing.', 'a\u0000b', 'x'.repeat(121)])('rejects unsafe name %j', name => {
    expect(() => validateProjectName(name)).toThrow();
  });

  it('preserves Unicode, spaces, quotes and shell punctuation as data', async () => {
    const name = "\u6211\u7684 project ' $() ` &", parentDirectory = await parent();
    const created = await createProjectFromTemplate({ templateId: 'kanban-starter', name, parentDirectory, versions });
    expect(created.directory).toBe(path.join(parentDirectory, name));
    const html = await readFile(path.join(created.directory, 'index.html'), 'utf8');
    expect(html).toContain('&#39;'); expect(html).toContain('&amp;');
    expect(JSON.parse(await readFile(path.join(created.directory, 'steamharness.json'), 'utf8')).projectInfo.localizedNames.en).toBe(name);
  });

  it('reserves the destination once and never overwrites an existing directory', async () => {
    const parentDirectory = await parent(), input = { templateId: 'workflow-starter', name: 'same', parentDirectory, versions };
    const results = await Promise.allSettled([createProjectFromTemplate(input), createProjectFromTemplate(input)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'directory-exists' } });
    await writeFile(path.join(parentDirectory, 'same/keep.txt'), 'original');
    await expect(createProjectFromTemplate(input)).rejects.toMatchObject({ code: 'directory-exists' });
    expect(await readFile(path.join(parentDirectory, 'same/keep.txt'), 'utf8')).toBe('original');
  });

  it('rejects paths, versions and cancellation before creating any project files', async () => {
    const parentDirectory = await parent(), input = { templateId: 'workflow-starter', name: 'safe', parentDirectory, versions };
    for (const version of ['latest', '^0.2.4', 'link:../core', 'file:/private/core', '1.0.0;echo']) {
      await expect(createProjectFromTemplate({ ...input, versions: { ...versions, harness: version } })).rejects.toMatchObject({ code: 'invalid-version' });
    }
    await expect(createProjectFromTemplate({ ...input, parentDirectory: '.' })).rejects.toMatchObject({ code: 'invalid-parent' });
    await expect(createProjectFromTemplate({ ...input, templateId: '../../outside' })).rejects.toMatchObject({ code: 'invalid-template' });
    await expect(createProjectFromTemplate({ ...input, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(await readdir(parentDirectory)).toEqual([]);
  });
});
