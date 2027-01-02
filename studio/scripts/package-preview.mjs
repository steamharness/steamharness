import { build } from 'esbuild';
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createVSIX } from '../upstream/vscode/build/node_modules/@vscode/vsce/out/api.js';
import { ROOT } from './distribution.mjs';

// Stage only the requested format in the VSIX. Never add the staged files to the Studio distribution.
export async function packagePreview({ source, manifest, labels, main = 'main.ts', host = 'extension.ts', worker, prepare }) {
  const output = path.join(ROOT, '.studio');
  await mkdir(output, { recursive: true });
  const cwd = await mkdtemp(path.join(output, `${manifest.name}-`));
  try {
    const dist = path.join(cwd, 'dist'), licenses = path.join(dist, 'licenses');
    const compile = (entry, file, format = 'esm') => build({
      absWorkingDir: source, bundle: true, platform: 'browser', target: 'es2022', minify: true, legalComments: 'inline',
      loader: { '.woff': 'file', '.woff2': 'file', '.ttf': 'file' }, assetNames: 'fonts/[name]-[hash]',
      entryPoints: [entry], format, external: ['vscode'], outfile: path.join(dist, file),
    });
    await Promise.all([
      compile(host, 'extension.js', 'cjs'), compile(main, 'document-preview/main.js'),
      ...(worker ? [compile(worker, 'document-preview/parser.js')] : []),
    ]);
    await writeFile(path.join(cwd, 'package.json'), JSON.stringify(manifest));
    for (const language of ['', '.zh-cn']) {
      const file = `package.nls${language}.json`;
      if (labels) await writeFile(path.join(cwd, file), JSON.stringify(labels[language]));
      else await copyFile(path.join(source, file), path.join(cwd, file));
    }
    await copyFile(path.join(ROOT, '../LICENSE'), path.join(cwd, 'LICENSE'));
    await mkdir(path.join(dist, 'codicons'));
    for (const file of ['codicon.ttf', 'codicon.css']) {
      await copyFile(path.join(ROOT, 'node_modules/@vscode/codicons/dist', file), path.join(dist, 'codicons', file));
    }
    await mkdir(licenses);
    const notice = (file, name) => copyFile(path.resolve(ROOT, file), path.join(licenses, name));
    await notice('node_modules/@vscode/codicons/LICENSE', 'codicons.txt');
    await notice('node_modules/@vscode/codicons/LICENSE-CODE', 'codicons-code.txt');
    await notice('upstream/vscode/LICENSE.txt', 'vscode-l10n.txt');
    await prepare({ cwd, dist, licenses, notice });
    const packagePath = path.join(output, `${manifest.publisher}.${manifest.name}-${manifest.version}.vsix`);
    await createVSIX({ cwd, packagePath, dependencies: false });
    if ((await stat(packagePath)).size > 64 * 1024 * 1024) throw new Error(`${manifest.name} exceeds the 64 MiB Store limit`);
    console.log(packagePath);
  } finally { await rm(cwd, { recursive: true, force: true }); }
}
