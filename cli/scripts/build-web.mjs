import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { mkdir, cp, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const output = path.join(root, 'dist/web');
await mkdir(output, { recursive: true });
await build({ absWorkingDir: root, entryPoints: ['src/web/ui/entry-view.ts'], outfile: path.join(output,'entry-view.js'),bundle:true,platform:'browser',target:'es2022',logLevel:'info' });
await build({ absWorkingDir: root, entryPoints: ['src/web/ui/main.ts'], outfile: path.join(output, 'workflow-ui.js'), bundle: true, platform: 'browser', target: 'es2022', logLevel: 'info', loader: { '.svg': 'dataurl' } });
await build({ absWorkingDir: root, entryPoints: ['src/web/ui/workflow-main.ts'], outfile: path.join(output, 'workflow-workspace.js'), bundle: true, platform: 'browser', target: 'es2022', logLevel: 'info' });
await build({ absWorkingDir: root, entryPoints: ['src/web/ui/kanban-main.ts'], outfile: path.join(output, 'kanban-workspace.js'), bundle: true, platform: 'browser', target: 'es2022', logLevel: 'info' });
await build({ absWorkingDir: root, entryPoints: ['src/web/ui/resource-preview.ts'], outfile: path.join(output, 'resource-preview.js'), bundle: true, platform: 'browser', target: 'es2022', logLevel: 'info' });
await build({ absWorkingDir: root, entryPoints: ['src/web/local-analysis.ts'], outfile: path.join(output, 'local-analysis.mjs'), bundle: true, format: 'esm', platform: 'node', target: 'es2022', logLevel: 'info' });
await build({ absWorkingDir: root, entryPoints: ['src/web/project-data-directory.ts'], outfile: path.join(output, 'project-data-directory.mjs'), bundle: true, format: 'esm', platform: 'node', target: 'es2022', logLevel: 'info' });
const require = createRequire(import.meta.url);
const codicons = path.dirname(require.resolve('@vscode/codicons/package.json'));
await cp(path.join(codicons, 'dist'), path.join(output, 'codicons'), { recursive: true });
await cp(path.join(root, 'src/web/theme.css'), path.join(output, 'theme.css'));
const sharedStyles = await build({
  absWorkingDir: path.resolve(root, '../shared/model-icons'),
  entryPoints: ['styles.css'],
  bundle: true,
  write: false,
  outfile: path.join(output, 'model-icons.css'),
  minify: true,
  loader: { '.svg': 'dataurl' },
});
// Embedded conversations have no asset origin. Inline just the WOFF2 faces for offline math.
const katexCss = require.resolve('katex/dist/katex.min.css');
const mathStyles = (await readFile(katexCss, 'utf8')).replace(/src:url\((fonts\/[\w-]+\.woff2)\)[^}]+/g, (_, font) => {
  const bytes = readFileSync(path.resolve(path.dirname(katexCss), font));
  return `src:url(data:font/woff2;base64,${bytes.toString('base64')}) format("woff2")`;
});
const webApps = ['workflow-ui', 'workflow-workspace', 'kanban-workspace', 'resource-preview', 'entry-view'];
for (const ui of webApps) {
  const file = path.join(output, `${ui}.css`);
  const icons = ui === 'workflow-ui' ? sharedStyles.outputFiles[0].text : '';
  await writeFile(file, `${mathStyles}\n${icons}\n${await readFile(file, 'utf8')}`);
}
const compressBrotli = promisify(brotliCompress), compressGzip = promisify(gzip);
// Project previews have their own assets. Precompress them once at build time
// so a remote project open doesn't spend CPU or network bandwidth on raw bundles.
for (const file of webApps.flatMap(ui => [`${ui}.js`, `${ui}.css`]).concat('theme.css')) {
  const asset = path.join(output, file);
  const content = await readFile(asset);
  const [br, gz] = await Promise.all([compressBrotli(content, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }), compressGzip(content)]);
  await Promise.all([writeFile(`${asset}.br`, br), writeFile(`${asset}.gz`, gz)]);
}
// The worker imports private workspace metadata at runtime. Inline those
// modules so installed CLI packages work outside a monorepo checkout.
await build({ absWorkingDir: root, entryPoints: ['src/web/worker.mjs'], outfile: path.join(output, 'worker.mjs'), bundle: true, format: 'esm', platform: 'node', target: 'es2022', external: ['tsx/esm/api', 'import-meta-resolve'], logLevel: 'info' });
await cp(path.join(root, 'src/web/worker-transport.mjs'), path.join(output, 'worker-transport.mjs'));
