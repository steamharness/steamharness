import { build } from 'esbuild';
import { copyFile } from 'node:fs/promises';
import path from 'node:path';
const root = import.meta.dirname;
for (const entryId of ['main','tasks']) {
  const outdir = path.join(root, 'dist/steamharness/build', entryId);
  await build({ absWorkingDir:root, entryPoints:{board:`${entryId}.js`}, bundle:true, format:'esm', platform:'browser', outdir });
  await copyFile(path.join(root, `${entryId}.html`), path.join(outdir, 'index.html'));
}
