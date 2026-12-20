import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Run after building Core and both examples. This test owns the only binding and never writes it to either project.
const home = await mkdtemp(path.join(tmpdir(),'entry-contracts-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.STEAMHARNESS_CLI_AUTH_DIR = path.join(home,'auth');
try {
  const { compareProjectCapabilities, inspectLocalProjectStructure, prepareRunInput, readEntrypointOutput,
    readProjectManifestFromDirectory, runLocalProjectWithReport } = await import('../../core/dist/index.js');
  const {createMemoryRuntimePersistence} = await import('../../core/dist/runtime-storage.js');
  const root = path.resolve(import.meta.dirname,'../examples/project-dependencies');
  const run = async (projectDir,options) => {
    const report = await runLocalProjectWithReport({projectDir,...options,
      storage:{host:'local',local:{runtimePersistence:createMemoryRuntimePersistence()}}});
    assert.equal(report.status,'success',report.error?.message);
    return readEntrypointOutput(report.result.data);
  };
  for (const suffix of ['', 'dist/steamharness/release/project']) {
    const provider = path.join(root,'provider',suffix), consumer = path.join(root,'consumer',suffix);
    const target = await readProjectManifestFromDirectory(provider), caller = await readProjectManifestFromDirectory(consumer);
    assert.deepEqual(compareProjectCapabilities(caller.imports.inventory,target.exports),[]);
    const args = ['--sku','A-17'];
    assert.equal((await run(consumer,{args})).status,'PROJECT_DEPENDENCY_UNBOUND');
    let calls = 0;
    const result = await run(consumer,{args,entryProjectHost:{
      async resolve(alias,identity) {
        assert.equal(alias,'inventory');
        assert.equal(identity.projectId,caller.projectId);
        assert.equal(identity.sourceEntryId,'order');
        return {exports:target.exports,grant:{entries:{stock:{type:'workflow',allow:['call']}}},
          async invoke(operation,[entrypointId,params]) {
            calls++;
            assert.deepEqual(operation,{alias,entryId:'stock',type:'workflow',method:'call',allow:['call']});
            const {entryId} = operation;
            const structure = inspectLocalProjectStructure({projectDir:provider,entryId});
            const method = structure.entrypoints.find(item=>item.id===entrypointId);
            const prepared = await prepareRunInput(method.params,params);
            return run(provider,{entryId,entrypointId,args:prepared.args,abortSignal:identity.abortSignal,actor:identity.actor});
          },
        };
      },
    }});
    assert.equal(calls,1);
    assert.equal(result.stock.sku,'A-17');
    assert.equal(result.stock.available,24);
    console.log('PASS',suffix ? 'release' : 'source','unbound lookup and scoped inventory host');
  }
} finally { await rm(home,{recursive:true,force:true,maxRetries:4}); }
