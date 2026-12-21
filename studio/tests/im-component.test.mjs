import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { componentUrl, decodeComponent, digest, IM_PROJECT_CARD, readComponent, signingMessage, stageIm, verifyInstalledIm } from '../scripts/im-component.mjs';
import { verifyComponentRecord } from '../scripts/release/component-record.mjs';
import capabilities from '../config/capabilities.json' with { type: 'json' };
import tools from '../config/node-toolchain.json' with { type: 'json' };
import core from '../../core/package.json' with { type: 'json' };
import cli from '../../cli/package.json' with { type: 'json' };

const {privateKey,publicKey} = generateKeyPairSync('ed25519');
function pack(names=['index.html','assets/main.js','NOTICE.txt'], corrupt=false) {
  const version='1.2.3', protocol=1;
  const files=names.map(name=>({name,size:1,sha256:digest(corrupt?'x':'a'),data:'YQ=='}));
  const bytes=gzipSync(JSON.stringify({version,protocol,files}));
  const lock={version,protocol,sha256:digest(bytes),size:bytes.length,url:componentUrl(version),publicKey:publicKey.export({format:'der',type:'spki'}).toString('base64')};
  lock.signature=sign(null,signingMessage(lock),privateKey).toString('base64');
  return [lock,bytes];
}
test('IM lock authenticates protocol, size and bytes; signed unsafe paths and missing notices are rejected',()=>{
  const [lock,bytes]=pack();
  assert.equal(decodeComponent(lock,bytes).size,3);
  for (const delta of [{version:null},{protocol:2},{signature:'invalid'},{size:1},{url:'https://invalid.example/'}]) assert.throws(()=>decodeComponent({...lock,...delta},bytes));
  for (const field of ['publicKey','signature']) assert.throws(()=>decodeComponent({...lock,[field]:lock[field]+'!'},bytes),/signature/);
  assert.throws(()=>decodeComponent(lock,Buffer.alloc(bytes.length)),/digest/);
  for(const file of ['../index.html','assets/../bad.js','assets/COM1.js','assets/main.js.map','assets/test.ts','assets/a\\b.js','assets//x.js']) {
    assert.throws(()=>decodeComponent(...pack(['index.html','NOTICE.txt','assets/main.js',file])),/path/);
  }
  assert.throws(()=>decodeComponent(...pack(['index.html','assets/a.js'])),/Incomplete/);
  assert.throws(()=>decodeComponent(...pack(undefined,true)),/file digest/);
});
test('a verified IM cache works offline', async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'studio-component-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const [lock,bytes]=pack();
  await readComponent(root,lock,async url=>({ok:true,url,body:[bytes]}));
  assert.equal((await readComponent(root,lock,()=>assert.fail('network'))).size,3);
  await writeFile(path.join(root,'.studio/downloads/im',lock.sha256),Buffer.alloc(lock.size));
  await assert.rejects(readComponent(root,lock,()=>assert.fail('network')),/digest/);
  await rm(path.join(root,'.studio/downloads/im'),{recursive:true});
  await symlink(root,path.join(root,'.studio/downloads/im'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(readComponent(root,lock,()=>assert.fail('network')),/cache directory/);
});

test('a recovered build must match the component, capability and runtime pins', () => {
  const [lock] = pack();
  const record = {components:{im:lock, capabilities:digest(JSON.stringify(capabilities))},
    runtime:{nodeVersion:tools.nodeVersion,pnpmVersion:tools.pnpmVersion,toolchainSha256:digest('tools'),core:{version:core.version,sha256:digest('core')},cli:{version:cli.version,sha256:digest('cli')}}};
  verifyComponentRecord(record,lock);
  for (const field of ['version','sha256','protocol']) {
    const copy = structuredClone(record); delete copy.components.im[field];
    assert.throws(() => verifyComponentRecord(copy,lock), /component record/);
  }
  assert.throws(() => verifyComponentRecord({...record,components:{}},lock), /component record/);
  assert.throws(() => verifyComponentRecord({...record,runtime:{}},lock), /release tag/);
  for (const field of ['core','cli','nodeVersion','pnpmVersion','toolchainSha256']) {
    assert.throws(() => verifyComponentRecord({...record,runtime:{...record.runtime,[field]:undefined}},lock), /release tag/);
  }
});

test('Studio seals signed assets as an IM Kanban and rejects extra or modified installed files',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'studio-im-stage-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const runtime=fileURLToPath(new URL('../build-in/build-in-developer-assistant/',import.meta.url));
  const [lock,bytes]=pack();
  const verified=await readComponent(root,lock,async url=>({ok:true,url,body:[bytes]}));
  const dest=path.join(root,'dist/builtin-im');
  await mkdir(path.join(root,'config'));
  await writeFile(path.join(root,'config/im-component.json'),JSON.stringify(lock));
  await stageIm(root,dest,runtime,true);
  assert.deepEqual(JSON.parse(await readFile(path.join(dest,'steamharness.json'),'utf8')).projectCard, IM_PROJECT_CARD);
  await assert.rejects(verifyInstalledIm(dest,verified,'1.2.2'),/identity/);
  const extra=path.join(dest,'entries/im/extra.js');
  await writeFile(extra,'unexpected');
  await assert.rejects(verifyInstalledIm(dest,verified),/Unexpected/);
  await rm(extra);
  await writeFile(path.join(dest,'entries/im/assets/main.js'),'changed');
  await assert.rejects(verifyInstalledIm(dest,verified),/mismatch/);
});
