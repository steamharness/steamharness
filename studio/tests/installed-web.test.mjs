import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { bundleWebLauncher, verifyWebRuntime } from '../scripts/release/desktop.mjs';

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
