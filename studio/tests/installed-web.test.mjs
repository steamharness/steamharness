import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { generateKeyPairSync } from 'node:crypto';
import { bundleWebLauncher, containsCredential, verifyWebRuntime, verifyRuntimeArchives } from '../scripts/release/desktop.mjs';
import { buildStudioNode, sshCapabilityProbe } from '../scripts/node-extension-build.mjs';
import { digest } from '../scripts/im-component.mjs';
import core from '../../core/package.json' with {type:'json'};
import cli from '../../cli/package.json' with {type:'json'};
import tools from '../config/node-toolchain.json' with {type:'json'};

test('the bundled SSH client still supports Ed25519 without shipping the upstream fixture key',async()=>{
  const {outputFiles} = await buildStudioNode({stdin:{contents:`module.exports = {ssh:require('ssh2'), algorithms:require('ssh2/lib/protocol/constants').DEFAULT_SERVER_HOST_KEY};`,
    resolveDir:process.cwd()}, plugins:[sshCapabilityProbe],format:'cjs',bundle:true,write:false,minify:true});
  const content = outputFiles[0].text;
  assert.equal(containsCredential(content),false);
  const mod = {exports:{}};
  Function('module','require','__dirname',content)(mod,createRequire(import.meta.url),import.meta.dirname);
  assert.ok(mod.exports.algorithms.includes('ssh-ed25519'));
  const pem = generateKeyPairSync('ed25519').privateKey.export({format:'pem',type:'pkcs8'});
  assert.ok(containsCredential(pem));
  assert.ok(containsCredential(JSON.stringify({pem})));
  assert.ok(containsCredential('-----BEGIN OPENSSH PRIVATE KEY-----\n'+Buffer.alloc(32).toString('base64')));
  assert.ok(containsCredential('ghp_'+'a'.repeat(32)));
});

test('installer checks the copied runtime bytes, not just matching versions or a replacement manifest',async t=>{
  const app = await mkdtemp(path.join(tmpdir(),'studio-runtime-'));
  t.after(()=>rm(app,{recursive:true,force:true}));
  const root = path.join(app,'vendor/project-packages');
  await mkdir(root,{recursive:true});
  await mkdir(path.join(app,'vendor/node'));
  const records = {core:{version:core.version,sha256:digest('core')},cli:{version:cli.version,sha256:digest('cli')}};
  const manifest = path.join(root,'runtime-packages.json');
  const win = process.platform === 'win32', node = win ? 'node.exe' : 'bin/node';
  const npm = (win ? 'node_modules' : 'lib/node_modules') + '/npm/bin/npm-cli.js';
  const pnpm = 'pnpm/bin/pnpm.cjs', npmConfig = 'etc/npmrc', hashes = {};
  for (const file of [node,npm,pnpm,npmConfig,...(win ? ['npm','npm.cmd','npm.ps1','npx','npx.cmd','npx.ps1','pnpm.cmd'] : ['bin/npm','bin/npx','bin/pnpm'])]) {
    const content = file === npmConfig ? `registry=${tools.npmRegistry}\n` : file;
    const target = path.join(app,'vendor/node',file);
    await mkdir(path.dirname(target),{recursive:true});
    await writeFile(target,content);
    hashes[file] = digest(content);
  }
  const runtime = JSON.stringify({ ...tools, schemaVersion:1, integrityVersion:1, node,npm,pnpm,npmConfig,bin:win?'.':'bin',hashes });
  await writeFile(path.join(app,'vendor/node/runtime.json'),runtime);
  records.toolchainSha256 = digest(runtime);
  await writeFile(manifest,JSON.stringify({packages:records}));
  await writeFile(path.join(root,'steamharness.tgz'),'core');
  await writeFile(path.join(root,'steamharness-cli.tgz'),'cli');
  await verifyRuntimeArchives(app,records);
  const cache = path.join(app,'vendor/node',path.dirname(npm),'__pycache__');
  await mkdir(cache);
  await writeFile(path.join(cache,'unexpected.pyc'),'generated');
  await assert.rejects(verifyRuntimeArchives(app,records),/Corrupt toolchain: npm/);
  await rm(cache,{recursive:true});
  await writeFile(path.join(app,'vendor/node',node),'not the pinned Node');
  await assert.rejects(verifyRuntimeArchives(app,records),/Corrupt toolchain: node/);
  await writeFile(path.join(app,'vendor/node',node),node);
  await writeFile(path.join(root,'steamharness-cli.tgz'),'different');
  await assert.rejects(verifyRuntimeArchives(app,records),/cli archive mismatch/);
  const tampered = structuredClone(records); tampered.cli.sha256 = digest('different');
  await writeFile(manifest,JSON.stringify({packages:tampered}));
  await assert.rejects(verifyRuntimeArchives(app,records),/cli archive mismatch/);
});

test('installed gateway starts on demand from the bundle without a source tree or system PATH', {timeout:30_000}, async t => {
  const app = await mkdtemp(path.join(tmpdir(), 'Studio installed '));
  t.after(() => rm(app, {recursive:true, force:true, maxRetries:3}));
  const web = path.join(app, 'vendor/studio-web');
  await bundleWebLauncher(app);
  for (const file of ['out/vs/code/browser/workbench/workbench.html', 'out/vs/workbench/contrib/webview/browser/pre/index.html',
    'extensions/studio-workstation/dist/extension.js']) {
    await mkdir(path.dirname(path.join(web,file)),{recursive:true});
    await writeFile(path.join(web,file),'fixture');
  }
  await assert.rejects(verifyWebRuntime(app), /server-main/);
  const main = path.join(web,'out/server-main.js');
  await writeFile(main,`const http = require('node:http');
    if (process.env.VSCODE_DEV || process.env.STEAMHARNESS_STUDIO_WEB_DESKTOP_CONTROL) process.exit(9);
    const key = process.env.STEAMHARNESS_STUDIO_WEB_BACKEND_KEY;
    const server = http.createServer((req,res)=>{
      if (!key || req.headers['x-steamharness-gateway'] !== key) return res.writeHead(403).end();
      res.end('installed');
    });
    server.listen(0,'127.0.0.1',()=>console.log('Extension host agent listening on '+server.address().port));
    process.on('disconnect',()=>process.exit(0));`);
  await verifyWebRuntime(app);
  const probe = `import assert from 'node:assert/strict';
    import { installedWebControl } from './vendor/studio-web.mjs';
    const control=await installedWebControl(process.execPath);
    const {port,key}=JSON.parse(control.env.STEAMHARNESS_STUDIO_WEB_DESKTOP_CONTROL);
    const send=(action,secret=key)=>fetch('http://127.0.0.1:'+port+'/manage', {
      method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify({action})});
    try {
      assert.equal((await send('start','bad')).status,403);
      assert.equal((await (await send('status')).json()).running,false);
      const status=await (await send('start')).json();
      assert.equal(status.running,true);
      assert.deepEqual(status.remoteUrls,[]);
      assert.equal(await (await fetch(status.localUrls[0]+'/version')).text(),'installed');
      assert.equal((await (await send('stop')).json()).running,false);
    } finally {await control.close();}`;
  await promisify(execFile)(process.execPath,['--input-type=module','-e',probe], {cwd:app,timeout:20_000,
    env:{PATH:'',HOME:app,USERPROFILE:app,SystemRoot:process.env.SystemRoot,STEAMHARNESS_STUDIO_WEB_LOCAL_PORT:'32020-32100'}});
});
