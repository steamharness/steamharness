import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildStudioNode } from '../scripts/node-extension-build.mjs';

const bundle = await buildStudioNode({ stdin: { contents: `
  export { reidentifyInstalledProject } from './extensions/studio-workstation/src/project-create-node.ts';
  export { readProjectReleaseSync, readReleaseStructureSync, sealProjectRelease } from '../shared/project-manifest/release-node.ts';
`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, format: 'cjs', write: false, external: ['vscode'] });
const fixture = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), fixture, fixture.exports);
const { reidentifyInstalledProject, readProjectReleaseSync, readReleaseStructureSync, sealProjectRelease } = fixture.exports;

test('Store installation can rebind a compiled release and its structure to the local instance UUID', async t => {
  const stage = await mkdtemp(path.join(tmpdir(), 'studio-store-release-'));
  t.after(() => rm(stage, { recursive: true, force: true }));
  const sourceId = randomUUID(), instanceId = randomUUID(), entryId = randomUUID();
  const entry = { entryId: 'main', root: 'entries/main', entry: 'index.mjs', structure: 'entries/main/structure.json' };
  const declaration = { id: sourceId, name: 'Project', version: '1.0.0', defaultEntry: entry.entryId, entries: [{ entryId: entry.entryId, root: entry.root }], store: { entryId, origin: "https://store.test" } };
  await mkdir(path.join(stage, entry.root), { recursive: true });
  await writeFile(path.join(stage, 'steamharness.json'), JSON.stringify(declaration));
  await writeFile(path.join(stage, entry.root, 'steamharness.json'), JSON.stringify({ name: 'Project', type: 'workflow', entry: entry.entry }));
  await writeFile(path.join(stage, entry.root, entry.entry), 'export {};');
  await writeFile(path.join(stage, entry.structure), JSON.stringify({ version: 1, report: { projectId: sourceId, entryId: entry.entryId, entryName: 'Project', projectType: 'workflow', diagnostics: { violations: [] } }, scripts: { definedNodes: [], violations: [] } }));
  await writeFile(path.join(stage, 'package.json'), JSON.stringify({ name: 'project', version: '1.0.0', type: 'module' }));
  const release = sealProjectRelease(stage, { kind: 'steamharness.project.release', version: 1, projectId: sourceId, projectVersion: '1.0.0', buildId: 'b'.repeat(64), inputHash: 'c'.repeat(64), entries: [entry] });
  const storeInstall = { entryId, origin: "https://store.test", releaseId: randomUUID() };
  await reidentifyInstalledProject(stage, instanceId, { storeInstall });
  const installed = readProjectReleaseSync(stage);
  assert.equal(installed.projectId, instanceId);
  assert.notEqual(installed.buildId, release.buildId);
  assert.equal(readReleaseStructureSync(stage, entry.entryId).report.projectId, instanceId);
  const project = JSON.parse(await readFile(path.join(stage, 'steamharness.json'), 'utf8'));
  assert.equal(project.id, instanceId);
  assert.equal(project.store, undefined);
  assert.deepEqual(project.storeInstall, storeInstall);
});
