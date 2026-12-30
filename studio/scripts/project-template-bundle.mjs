import { build } from 'esbuild';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveMonorepoRoot } from './distribution.mjs';

export async function buildProjectTemplateBundle(source, outfile) {
  const root = await resolveMonorepoRoot();
  const { readProjectTemplateAssets } = await import(pathToFileURL(path.join(root, 'cli/scripts/project-template-assets.mjs')).href);
  const assets = await readProjectTemplateAssets(source);

  const { outputFiles } = await build({
    entryPoints: [path.join(source, 'project-templates.ts')], outfile, write: false,
    bundle: true, platform: 'node', format: 'esm', target: 'node22',
    define: { __STEAMHARNESS_PROJECT_TEMPLATE_ASSETS__: JSON.stringify(assets) },
  });
  const dist = path.dirname(outfile);
  await mkdir(dist, { recursive: true });
  const staging = await mkdtemp(path.join(dist, '.project-templates-'));
  try {
    const staged = path.join(staging, path.basename(outfile));
    await writeFile(staged, outputFiles[0].contents);
    // Running extension hosts can read either complete bundle during a rebuild.
    await rename(staged, outfile);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
