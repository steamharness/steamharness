import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildProjectTemplateBundle } from '../scripts/project-template-bundle.mjs';

const snapshot = fileURLToPath(new URL('../vendor/project-templates/', import.meta.url));
const versions = { harness: '1.2.3', cli: '1.2.3' };

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'studio-template-bundle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, outfile: path.join(root, 'dist/project-templates.mjs') };
}

test('Studio creates projects and Workflow drafts from the standalone template bundle', async t => {
  const { root, outfile } = await fixture(t);
  await buildProjectTemplateBundle(snapshot, outfile);
  assert.deepEqual(await readdir(path.dirname(outfile)), [path.basename(outfile)]);
  const runtime = await import(pathToFileURL(outfile).href);
  const templates = await runtime.listProjectTemplates();
  assert.deepEqual([...new Set(templates.map(template => template.projectType))].sort(), ['bot', 'kanban', 'workflow']);
  for (const template of templates) {
    const project = await runtime.createProjectFromTemplate({ templateId: template.id, name: template.id, parentDirectory: root, versions });
    assert.equal(project.projectType, template.projectType);
    for (const filename of template.files) {
      assert((await stat(path.join(project.directory, filename))).size > 0, filename);
    }
  }
  const draft = await runtime.createJsonSummaryDraft({ name: 'Workflow draft', parentDirectory: root, versions, options: { outputName: 'summary.json' } });
  assert((await stat(path.join(draft.directory, 'json-summary.ts'))).size > 0);
});

test('an incomplete template snapshot leaves the existing bundle in place', async t => {
  const { root, outfile } = await fixture(t);
  await buildProjectTemplateBundle(snapshot, outfile);
  const previous = await readFile(outfile);
  const source = path.join(root, 'broken');
  const assets = path.join(source, 'project-templates');
  await mkdir(assets, { recursive: true });
  await writeFile(path.join(assets, 'catalog.json'), JSON.stringify([{ id: 'kanban-starter', files: ['README.md'] }]));
  await assert.rejects(buildProjectTemplateBundle(source, outfile), /Missing project template asset: kanban-starter\/README\.md/);
  assert.deepEqual(await readFile(outfile), previous);
  assert.deepEqual(await readdir(path.dirname(outfile)), [path.basename(outfile)]);
});
