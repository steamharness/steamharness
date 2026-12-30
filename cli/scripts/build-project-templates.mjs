import { build } from 'esbuild';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { readProjectTemplateAssets } from './project-template-assets.mjs';

const root = path.resolve(import.meta.dirname, '..');
const assets = await readProjectTemplateAssets(path.join(root, 'src'));
await build({ entryPoints: [path.join(root, 'src/project-templates.ts')], outfile: path.join(root, 'dist/project-templates.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'es2022',
  define: { __STEAMHARNESS_PROJECT_TEMPLATE_ASSETS__: JSON.stringify(assets) } });
await rm(path.join(root, 'dist/project-templates'), { recursive: true, force: true });
