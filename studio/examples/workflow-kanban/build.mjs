import {build} from 'esbuild';
import {copyFile} from 'node:fs/promises';
import path from 'node:path';
const root = import.meta.dirname, outdir = path.join(root,'dist/steamharness/build/tasks');
await build({absWorkingDir:root,entryPoints:['board.js'],outdir,platform:'browser',format:'esm',bundle:true});
await copyFile(path.join(root,'index.html'),path.join(outdir,'index.html'));
