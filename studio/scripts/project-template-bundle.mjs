import { build } from 'esbuild';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function buildProjectTemplateBundle(source, outfile) {
  const assetsDirectory = path.join(source, 'project-templates');
  const catalog = await readFile(path.join(assetsDirectory, 'catalog.json'), 'utf8');
  const required = new Set(['workflow-draft/index.ts', 'workflow-draft/json-summary.ts']);
  for (const template of JSON.parse(catalog)) {
    for (const filename of template.files) {
      required.add(template.sources?.[filename] ?? `${template.id}/${filename}`);
    }
  }
  const entries = await readdir(assetsDirectory, { recursive: true, withFileTypes: true });
  const available = new Map(entries.filter(entry => entry.isFile()).map(entry => {
    const absolute = path.join(entry.parentPath, entry.name);
    return [path.relative(assetsDirectory, absolute).split(path.sep).join('/'), absolute];
  }));
  const assets = Object.fromEntries(await Promise.all([...required].sort().map(async filename => {
    const file = available.get(filename);
    if (file === undefined) throw new Error(`Missing project template asset: ${filename}`);
    return [filename, await readFile(file, 'utf8')];
  })));
  assets['catalog.json'] = catalog;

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
