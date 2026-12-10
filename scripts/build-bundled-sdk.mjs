import { spawn } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Keep the public JS build configuration, but emit declarations with tsc in a
// separate process. Rollup's declaration worker exceeds the 2 GiB runner limit.
export async function buildSdk(mode, directory, scratch) {
  const sdk=path.resolve(directory);
  process.chdir(sdk);
  const require=createRequire(path.join(sdk,'package.json'));
  if(mode==='javascript') {
    await require('tsup').build({config:path.join(sdk,'tsup.config.ts'),dts:false});
    return;
  }
  if(mode!=='declarations'||!scratch)throw new Error('Expected javascript|declarations, SDK directory and private scratch directory.');
  await mkdir(scratch,{recursive:true});
  const slash=value=>value.replaceAll('\\','/');
  const configuration=path.join(scratch,'sdk-declarations.json');
  await writeFile(configuration,JSON.stringify({
    extends:slash(path.join(sdk,'tsconfig.json')),
    compilerOptions:{noEmit:false,emitDeclarationOnly:true,declaration:true,rootDir:slash(path.join(sdk,'src')),
      outDir:slash(path.join(sdk,'dist')),typeRoots:[slash(path.join(sdk,'node_modules/@types'))]},
    include:[`${slash(sdk)}/src/**/*.ts`],exclude:[`${slash(sdk)}/src/**/__tests__/**`],
  },null,2)+'\n');
  await new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[require.resolve('typescript/bin/tsc'),'--project',configuration],{stdio:'inherit'});
    child.once('error',reject);
    child.once('exit',code=>code===0?resolve():reject(new Error(`SDK declarations failed (${code}).`)));
  });
  for(const [entry,target] of [['agent','./agent/index.js'],['runtime-storage','./runtime-storage/index.js'],['node/output','./output/index.js']])
    await writeFile(path.join(sdk,'dist',`${entry}.d.ts`),`export * from ${JSON.stringify(target)};\n`);
  const {bundleAgentTypes}=await import(pathToFileURL(path.join(sdk,'scripts/bundle-agent-types.mjs')).href);
  await bundleAgentTypes(path.join(sdk,'dist'));
  const manifest=JSON.parse(await readFile(path.join(sdk,'package.json'),'utf8'));
  for(const entry of Object.values(manifest.exports))if(entry.types)await stat(path.join(sdk,entry.types));
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {await buildSdk(...process.argv.slice(2));}
  catch(error){console.error(error.message);process.exitCode=1;}
}
