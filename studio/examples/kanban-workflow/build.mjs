import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const root = import.meta.dirname;
const outdir = path.join(root, 'dist/steamharness/build/main');
await mkdir(outdir, { recursive: true });
await build({ absWorkingDir: root, entryPoints: ['board.js'], bundle: true, format: 'esm', platform: 'browser', outdir });
await copyFile(path.join(root, 'index.html'), path.join(outdir, 'index.html'));
