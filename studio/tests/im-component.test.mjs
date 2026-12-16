import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { componentUrl, decodeComponent, digest, readComponent, signingMessage } from '../scripts/im-component.mjs';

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
});
