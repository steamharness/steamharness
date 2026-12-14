import { build } from 'esbuild';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { ROOT } from './distribution.mjs';
import { createVSIX } from '../upstream/vscode/build/node_modules/@vscode/vsce/out/api.js';
import manifest from '../extensions/model-preview/package.json' with { type: 'json' };

// This package is installed separately. Do not stage it in the desktop or web distribution.
const source = path.join(ROOT, 'extensions/model-preview');
const output = path.join(ROOT, '.studio');
await mkdir(output, { recursive: true });
const cwd = await mkdtemp(path.join(output, 'model-preview-'));
try {
  const dist = path.join(cwd, 'dist');
  const options = { absWorkingDir: source, bundle: true, platform: 'browser', target: 'es2022', minify: true, legalComments: 'inline' };
  await Promise.all([
    build({ ...options, entryPoints: ['extension.ts'], format: 'cjs', external: ['vscode'], outfile: path.join(dist, 'extension.js') }),
    build({ ...options, entryPoints: ['main.ts'], format: 'esm', outfile: path.join(dist, 'document-preview/main.js') }),
  ]);
  for (const file of ['package.json', 'package.nls.json', 'package.nls.zh-cn.json']) {
    await copyFile(path.join(source, file), path.join(cwd, file));
  }
  await copyFile(path.join(ROOT, '../LICENSE'), path.join(cwd, 'LICENSE'));
  await mkdir(path.join(dist, 'codicons'));
  for (const file of ['codicon.ttf', 'codicon.css']) {
    await copyFile(path.join(ROOT, 'node_modules/@vscode/codicons/dist', file), path.join(dist, 'codicons', file));
  }
  await mkdir(path.join(dist, 'licenses'));
  for (const dependency of ['three', '@vscode/codicons']) {
    await copyFile(path.join(ROOT, 'node_modules', dependency, 'LICENSE'), path.join(dist, 'licenses', path.basename(dependency) + '.txt'));
  }
  await copyFile(path.join(ROOT, 'node_modules/@vscode/codicons/LICENSE-CODE'), path.join(dist, 'licenses/codicons-code.txt'));
  await copyFile(path.join(ROOT, 'upstream/vscode/LICENSE.txt'), path.join(dist, 'licenses/vscode-l10n.txt'));
  const packagePath = path.join(output, `${manifest.publisher}.${manifest.name}-${manifest.version}.vsix`);
  await createVSIX({ cwd, packagePath, dependencies: false });
  console.log(packagePath);
} finally { await rm(cwd, { recursive: true, force: true }); }
