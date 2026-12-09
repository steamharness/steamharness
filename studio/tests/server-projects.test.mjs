import {writeProjectFixture} from '../../scripts/test-project-fixture.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { compileFunction } from 'node:vm';
import { buildStudioNode } from '../scripts/node-extension-build.mjs';
import { register } from 'tsx/esm/api';
register();
const { ProjectServerClient } = await import('../extensions/studio-workstation/src/steamharness-server-projects.ts');
const { downloadServerProject, uploadServerProject, runWorkspaceTransfer, allocateServerProjectId } = await import('../extensions/studio-workstation/src/steamharness-server-projects-node.ts');
const { upgradeServerProject } = await import('../extensions/studio-workstation/src/workflow-project-update-node.ts');
const compiledRegistration = await buildStudioNode({ entryPoints: ['extensions/studio-workstation/src/project-registration-node.ts'], bundle: true, format: 'cjs', write: false });
const registration = { exports: {} };
compileFunction(compiledRegistration.outputFiles[0].text, ['module', 'exports', 'require'])(registration, registration.exports, createRequire(import.meta.url));
const { registerSourceProjectId } = registration.exports;
const { configureLocalization } = await import('../extensions/studio-workstation/src/localization.ts');
const id = '784af2d9-240a-45d1-a659-452a21867934';
const dependencyId = '4c8bed84-e667-446e-860d-663caa5c3587';
const entriesFor = (type='workflow') => [{entryId:'main',name:'Main',type,root:'.',entry:type==='kanban'?'index.html':'index.ts'}];
const signal = () => new AbortController().signal;

async function fixture(t, configuration = {}) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'studio-transfer-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const config = { name: 'demo', version: '1.2.3', entries:entriesFor(), ...configuration };
  await fs.writeFile(path.join(directory, 'transfer-fixture.json'), JSON.stringify(config));
  await writeProjectFixture(path.join(directory,'package.json'),JSON.stringify({id,name:config.name,version:config.version,entries:config.entries,defaultEntry:'main'}));
  const cliEntry = path.join(directory, 'cli.mjs');
  await fs.writeFile(cliEntry, `
    import * as fs from 'node:fs/promises'; import path from 'node:path';
    const args = process.argv.slice(2), config = JSON.parse(await fs.readFile('transfer-fixture.json', 'utf8'));
    await fs.writeFile('request.json', JSON.stringify({ args, server: process.env.STEAMHARNESS_SERVER_URL, token: process.env.STEAMHARNESS_SERVER_ADMIN_KEY, nodeOptions: process.env.NODE_OPTIONS, packs: process.env.STEAMHARNESS_WORKSPACE_PACKS_DIR }));
    if (config.failure) { console.error(process.env.STEAMHARNESS_SERVER_ADMIN_KEY + ' denied'); process.exit(1); }
    if (args.includes('pack')) { console.log(JSON.stringify({archivePath: args[args.indexOf('--output') + 1]})); }
    else if (args.includes('upload')) { console.log(JSON.stringify({errCode: 0, data: { jobId: 'job-1' }})); }
    else {
      const root = args[args.indexOf('--path') + 1];
      await fs.mkdir(root,{recursive:true});
      await fs.writeFile(path.join(root,'package.json'),JSON.stringify({name:config.name,version:'9.8.7',type:'module'}));
      const entries=config.entries.map(entry=>{if(entry.root==='.')return entry;const {entryId,root:childRoot,...child}=entry;return {entryId,root:childRoot};});
      await fs.writeFile(path.join(root,'steamharness.json'),JSON.stringify({id:config.wrongId||'${id}',name:config.name,version:config.version,entries,defaultEntry:'main'}));
      for(const {entryId,root:childRoot,...child} of config.entries){if(childRoot==='.')continue;await fs.mkdir(path.join(root,childRoot),{recursive:true});await fs.writeFile(path.join(root,childRoot,'steamharness.json'),JSON.stringify(child));}
      await fs.writeFile(path.join(root,'index.ts'),"throw new Error('Source must not execute');");
      await fs.writeFile(path.join(root,'image.bin'),Buffer.from([0,1,255]));
      for(const entry of config.entries){const target=path.join(root,entry.type==='kanban'?'.':entry.root,entry.entry);await fs.mkdir(path.dirname(target),{recursive:true});await fs.writeFile(target,entry.type==='kanban'?'<html>Board</html>':"throw new Error('Source must not execute');");}
      if (config.delay) { await new Promise(resolve => setTimeout(resolve, 10000)); }
      console.log(JSON.stringify({errCode: 0, data: {projectId:'${id}',path:config.complete===false?undefined:root}}));
    }
  `);
  const progress = [];
  return { directory, cliEntry, progress, options: { cliEntry, runtimeDirectory: directory, nodePath: process.execPath,
    connection: { serverUrl: 'https://steamharness.test', accessToken: 'host-secret-token' },
    signal: signal(), progress: value => progress.push(value.message), projectId: id, version: '1.2.3', parentDirectory: path.join(directory, 'projects') } };
}

async function server(t, handler) {
  const requests = [];
  const http = createServer(async (request, response) => {
    const body = []; for await (const chunk of request) { body.push(chunk); }
    requests.push({ url: request.url, method: request.method, auth: request.headers.authorization, body: Buffer.concat(body).toString() });
    const result = await handler(request);
    response.writeHead(result.status ?? 200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(result.payload ?? { errCode: 0, data: result.data }));
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => http.close(resolve)));
  return { url: `http://127.0.0.1:${http.address().port}`, requests };
}

test('project API reads use the host account, host language and cancellable requests', async () => {
  const reads = [];
  const client = new ProjectServerClient({ serverUrl: 'https://steamharness.test/', accessToken: 'host-token' }, async (url, options) => {
    reads.push({ url, options }); return Response.json({ errCode: 0, data: {items:[],total:0,page:1,pageSize:100} });
  });
  await client.projects(signal());
  assert.equal(reads[0].url, 'https://steamharness.test/api/projects?page=1&pageSize=100');
  assert.equal(reads[0].options.headers.Authorization, 'Bearer host-token');
  assert.equal(reads[0].options.redirect, 'error');
  const cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(client.versions(id, cancelled.signal), { name: 'AbortError' });
  assert.equal(reads.length, 1);
});

test('configuration reads, exports and writes select the intended entry using the Server API contract', async t => {
  const remote = await server(t, request => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname !== `/api/projects/${id}/configurations`) return { status: 404, payload: { errCode: 404 } };
    return { data: { entryId: url.searchParams.get('entryId') } };
  });
  const client = new ProjectServerClient({ serverUrl: remote.url, accessToken: 'configuration-token' });
  assert.equal((await client.configurations(id, 'agent', 'latest', signal())).entryId, 'agent');
  assert.equal((await client.configurations(id, 'database', '1.2.3', signal())).entryId, 'database');
  const exportCall = { action: 'export', id: 'personal' };
  const saveCall = { action: 'save', id: 'personal', revision: 3, values: { label: 'Database only' } };
  await client.configurations(id, 'agent', 'latest', signal(), exportCall);
  await client.configurations(id, 'database', 'draft', signal(), saveCall);
  assert.equal(new URL(remote.requests[1].url, remote.url).searchParams.get('target'), '1.2.3');
  assert.deepEqual(JSON.parse(remote.requests[2].body), { entryId: 'agent', target: 'latest', call: exportCall });
  assert.deepEqual(JSON.parse(remote.requests[3].body), { entryId: 'database', target: 'draft', call: saveCall });
  assert.ok(remote.requests.every(request => request.auth === 'Bearer configuration-token'));
  await assert.rejects(client.configurations(id, 'agent', 'draft', AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(remote.requests.length, 4);
});

for (const projectType of ['workflow', 'bot', 'kanban']) test(`new ${projectType} projects receive a Server-assigned UUID privately without uploading or publishing source`, async t => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'studio-register-')); t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const projectInfo = { localizedNames: { en: 'Created' }, declarations: [], platformSupport: { mode: 'agnostic' } };
  const projectCard = { icon: projectType === 'workflow' ? 'workflow' : projectType === 'bot' ? 'message-circle' : 'boxes', iconColor: '#ffffff', iconBackgroundColor: '#123456' };
  await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ id, version: "0.1.0", entries:entriesFor(projectType),defaultEntry:'main',projectInfo,projectCard }));
  await fs.writeFile(path.join(directory, 'index.ts'), "throw new Error('Registration must not read or execute source');");
  const http = await server(t, () => ({ data: { projectId:id,entries:entriesFor(projectType),defaultEntry:'main' } }));
  let checks = 0;
  const options = { project: {name:'Created',entries:entriesFor(projectType),defaultEntry:'main',projectInfo,projectCard},
    connection: { serverUrl: http.url, accessToken: 'registration-test-token' }, signal: signal(), assertCurrent: () => { checks++; } };
  await allocateServerProjectId(options); await allocateServerProjectId(options);
  assert.equal(checks, 4); assert.equal(http.requests.length, 2);
  for (const request of http.requests) {
    assert.equal(request.url, '/api/projects'); assert.equal(request.method, 'POST');
    assert.equal(request.auth, 'Bearer registration-test-token');
    assert.deepEqual(JSON.parse(request.body), {name:'Created',entries:entriesFor(projectType),defaultEntry:'main',visibility:'private',projectInfo,projectCard});
  }
  await assert.rejects(allocateServerProjectId({ ...options, assertCurrent: () => { throw new Error('account changed'); } }), /account changed/);
  await assert.rejects(allocateServerProjectId({ ...options, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(http.requests.length, 2);
});

test('registration rejects permission errors and an unexpected server identity', async t => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'studio-register-failed-')); t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ id, version: "0.1.0",  entries:entriesFor(),defaultEntry:'main',projectInfo:{platformSupport:{mode:'agnostic'}}  }));
  let forbidden = true;
  const http = await server(t, () => forbidden ? { status: 403, payload: { errCode: 403, errMessage: 'denied' } } : { data: { projectId:'111',entries:entriesFor(),defaultEntry:'main' } });
  const options = { project: { name:'Created',entries:entriesFor(),defaultEntry:'main',projectInfo:{platformSupport:{mode:'agnostic'}} }, connection: { serverUrl: http.url, accessToken: 'test-token' }, signal: signal(), assertCurrent() {} };
  await assert.rejects(allocateServerProjectId(options), error => error.status === 403);
  forbidden = false; await assert.rejects(allocateServerProjectId(options), /unexpected project/);
});

test('ID allocation accepts normalized Server entries with reordered object keys and rejects changed entry paths', async t => {
  const entries = [{ ...entriesFor()[0], configuration: 'configuration.json' }];
  let different = false;
  const http = await server(t, () => ({ data: { projectId: id, defaultEntry: 'main', entries: entries.map(entry => ({
    configuration: different ? 'other.json' : entry.configuration, entry: entry.entry, root: entry.root,
    name: entry.name, type: entry.type, entryId: entry.entryId,
  })) } }));
  const options = { project: { name: 'Created', entries, defaultEntry: 'main', projectInfo: { platformSupport: { mode: 'agnostic' } } },
    connection: { serverUrl: http.url, accessToken: 'test-token' }, signal: signal(), assertCurrent() {} };
  assert.equal(await allocateServerProjectId(options), id);
  different = true;
  await assert.rejects(allocateServerProjectId(options), /unexpected project/);
});

test('API errors redact credentials and retain permission status', async () => {
  const client = new ProjectServerClient({ serverUrl: 'https://steamharness.test', accessToken: 'private-token' }, async () => Response.json({ errCode: 403, errMessage: 'private-token forbidden' }, { status: 403 }));
  await assert.rejects(client.projects(signal()), error => error.status === 403 && error.message === 'Your project or group role does not allow this operation.' && !error.message.includes('private-token'));
});

test('a missing account upload grant shows the administrator instruction', async () => {
  const client = new ProjectServerClient({ serverUrl:'https://steamharness.test', accessToken:'fixture' }, async () =>
    Response.json({errCode:403,errMessage:'Permission denied.',data:{code:'projectUploadPermissionRequired'}}, {status:403}));
  await assert.rejects(client.projects(signal()), error => error.status===403 && error.message === 'Ask a system administrator for project upload permission.');
});

test('only a read interrupted by the server is retried, once with a fresh deadline', async () => {
  let count = 0; const signals = [];
  const interrupted = () => Response.json({ errCode: 503, errMessage: 'Network error.', data: { code: 'connectionInterrupted' } }, { status: 503 });
  const client = new ProjectServerClient({ serverUrl: 'https://steamharness.test', accessToken: 'host-token' }, async (_url, request) => {
    signals.push(request.signal); return ++count === 2 ? Response.json({ errCode: 0, data: { id } }) : interrupted();
  });
  assert.deepEqual(await client.request('/project', signal()), { id }); assert.notEqual(signals[0], signals[1]);
  await assert.rejects(client.request('/project', signal(), { name: 'New' }), /Check the project on the server/); assert.equal(count, 3);
  await assert.rejects(client.request('/project', signal()), /Network error/); assert.equal(count, 5);
});

test('a timed-out GET recovers on the second attempt and timed-out writes are never replayed', async () => {
  let calls = 0;
  const client = new ProjectServerClient({ serverUrl: 'https://steamharness.test', accessToken: 'host-token' }, async (_url, init) => {
    if (++calls === 2) return Response.json({ errCode: 0, data: { ok: true } });
    // Keep one real timer alive: AbortSignal.timeout alone does not keep Node's event loop alive.
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('deadline missing')), 1000);
      init.signal.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal.reason); }, { once: true });
    });
  });
  assert.deepEqual(await client.request('/check', signal(), undefined, 10), { ok: true });
  await assert.rejects(client.request('/submit', signal(), {}, 10), /Check the project on the server/);
  assert.equal(calls, 3);
  await assert.rejects(client.request('/check', signal(), undefined, 10), /did not respond in time/);
  assert.equal(calls, 5);
});

test('upload check uses a previous server only after a missing endpoint, and confirms registration there', async () => {
  const paths = [];
  const client = new ProjectServerClient({ serverUrl: 'https://steamharness.test', accessToken: 'host-token' }, async url => {
    paths.push(new URL(url).pathname);
    if (url.includes('/upload-check?')) return new Response('Not found', { status: 404 });
    if (url.endsWith('/versions')) return Response.json({ errCode: 0, data: {id, versions: [{ version: '1.0.0' }] } });
    return Response.json({ errCode: 0, data: {id, access: { capabilities: ['upload','publish'] }} });
  });
  assert.deepEqual(await client.uploadCheck(id, '1.0.0', signal()), { state: 'registered', canUpload: true, versionExists: true });
  assert.equal(paths.length, 3);
});

for (const oldId of [undefined, '', id]) test(`registering a source with ${oldId || 'no ID'} only sends metadata and changes the ID`, async t => {
  const { directory } = await fixture(t), file = path.join(directory, 'steamharness.json');
  const manifest = { id: oldId, name: 'Demo', entries: entriesFor(), defaultEntry: 'main', version: '0.1.0' };
  const source = JSON.stringify(manifest, null, '\t').replaceAll('\n', '\r\n') + '\r\n'; await fs.writeFile(file, source);
  const remote = await server(t, request => request.method === 'GET' ? { status: 404, payload: { errCode: 404 } } : { data: { projectId: dependencyId, entries: entriesFor(), defaultEntry: 'main' } });
  const registered = await registerSourceProjectId(directory, source, 'demo-group', { serverUrl: remote.url, accessToken: 'test' }, signal(), () => {});
  assert.equal(registered, dependencyId);
  const result = await fs.readFile(file, 'utf8'); assert.deepEqual(JSON.parse(result), { ...manifest, id: dependencyId });
  assert.ok(result.endsWith('\r\n')); assert.ok(result.includes('\r\n\t"name"')); if (oldId) assert.equal(result, source.replace(id, dependencyId));
  assert.deepEqual(remote.requests.map(r => r.method), oldId ? ['GET', 'POST'] : ['POST']);
  const create = remote.requests.at(-1); assert.equal(create.url, '/api/projects');
  const body = JSON.parse(create.body); assert.equal(body.visibility, 'private'); assert.equal(body.groupId, 'demo-group');
  assert.deepEqual(Object.keys(body).sort(), ['name', 'entries', 'defaultEntry', 'groupId', 'projectInfo', 'projectCard', 'visibility'].sort());
});

test('a stale, registered, unauthorized or sealed manifest never creates a remote project', async t => {
  const { directory } = await fixture(t), file = path.join(directory, 'steamharness.json'), source = await fs.readFile(file, 'utf8');
  let result = { data: { id, access: { capabilities: ['upload', 'publish'] } } };
  const remote = await server(t, () => result);
  const attempt = text => registerSourceProjectId(directory, text, undefined, { serverUrl: remote.url, accessToken: 'test' }, signal(), () => {});
  await assert.rejects(attempt(source + '\n'), /manifest changed/); assert.equal(remote.requests.length, 0);
  await assert.rejects(attempt(source), /already registered/);
  for (const status of [401, 403, 500]) { result = { status, payload: { errCode: status } }; await assert.rejects(attempt(source), e => e.status === status); }
  result = { status: 404, payload: {} }; await assert.rejects(attempt(source), /invalid response/);
  assert.ok(remote.requests.every(r => r.method === 'GET')); assert.equal(await fs.readFile(file, 'utf8'), source);
  await fs.writeFile(path.join(directory, 'steamharness.release.json'), '{}');
  const requests = remote.requests.length; await assert.rejects(attempt(source), /not in a release/); assert.equal(remote.requests.length, requests);
});

test('an explicitly independent copy creates a new private record without reading or updating the original', async t => {
  const { directory } = await fixture(t), file = path.join(directory, 'steamharness.json'), source = await fs.readFile(file, 'utf8');
  const remote = await server(t, () => ({ data: { projectId: dependencyId, entries: entriesFor(), defaultEntry: 'main' } }));
  const newId = await registerSourceProjectId(directory, source, undefined, { serverUrl: remote.url, accessToken: 'test' }, signal(), () => {}, 'independent');
  assert.equal(newId, dependencyId); assert.deepEqual(remote.requests.map(r => [r.method, r.url]), [['POST', '/api/projects']]);
  assert.equal(JSON.parse(remote.requests[0].body).visibility, 'private'); assert.ok(!remote.requests[0].body.includes(id));
  assert.equal(await fs.readFile(file, 'utf8'), source.replace(id, dependencyId));
});

test('concurrent registration allocates once and reports the allocated ID without overwriting new edits', async t => {
  const { directory } = await fixture(t), file = path.join(directory, 'steamharness.json'), source = await fs.readFile(file, 'utf8');
  const received = Promise.withResolvers(), finish = Promise.withResolvers();
  const remote = await server(t, async request => {
    if (request.method === 'GET') return { status: 404, payload: { errCode: 404 } };
    received.resolve(); await finish.promise; return { data: { projectId: dependencyId, entries: entriesFor(), defaultEntry: 'main' } };
  });
  const attempt = () => registerSourceProjectId(directory, source, undefined, { serverUrl: remote.url, accessToken: 'test' }, signal(), () => {});
  const first = attempt(); await received.promise;
  try { await assert.rejects(attempt(), /Another window/); await fs.writeFile(file, source + '\n'); } finally { finish.resolve(); }
  await assert.rejects(first, new RegExp(`assigned ID ${dependencyId}`));
  assert.equal(await fs.readFile(file, 'utf8'), source + '\n'); assert.deepEqual(remote.requests.map(r => r.method), ['GET', 'POST']);
});

test('configuration error codes survive the Server client boundary', async () => {
  const client = new ProjectServerClient({ serverUrl: 'https://steamharness.test', accessToken: 'configuration-token' }, async () => Response.json({
    errCode: 409, errMessage: 'Configuration changed.', data: { code: 'CONFIGURATION_CONFLICT' },
  }, { status: 409 }));
  await assert.rejects(client.configurations(id, 'agent', 'draft', signal()), error => error.status === 409 && error.code === 'CONFIGURATION_CONFLICT');
});

test('malformed API envelopes produce a readable error', async () => {
  const client = new ProjectServerClient({ serverUrl: 'https://steamharness.test', accessToken: 'private-token' }, async () => Response.json(null));
  await assert.rejects(client.projects(signal()), /invalid response/);
});

test('cancelling while reading the API body retains cancellation semantics', async () => {
  const controller = new AbortController();
  const client = new ProjectServerClient({ serverUrl: 'https://steamharness.test', accessToken: 'private-token' }, async () => ({
    status: 200, ok: true, json: async () => { controller.abort(); throw controller.signal.reason; },
  }));
  await assert.rejects(client.projects(controller.signal), { name: 'AbortError' });
});

test('downloads preserve bytes and source without executing it, and every repeat gets a new version directory', async t => {
  const f = await fixture(t);
  const first = await downloadServerProject(f.options);
  const second = await downloadServerProject(f.options);
  assert.equal(path.basename(first[0].directory), 'demo-1.2.3');
  assert.equal(path.basename(second[0].directory), 'demo-1.2.3-2');
  assert.deepEqual(await fs.readFile(path.join(first[0].directory, 'image.bin')), Buffer.from([0, 1, 255]));
  assert.match(await fs.readFile(path.join(first[0].directory, 'index.ts'), 'utf8'), /must not execute/);
  assert.deepEqual((await fs.readdir(f.options.parentDirectory)).sort(), ['demo-1.2.3', 'demo-1.2.3-2']);
  const request = JSON.parse(await fs.readFile(path.join(f.directory, 'request.json'), 'utf8'));
  assert.equal(request.token, f.options.connection.accessToken);
  assert.equal(request.server, f.options.connection.serverUrl);
  assert.equal(request.args.includes(f.options.connection.accessToken), false);
  assert.ok(request.args.includes('--target'));
});

test('the built CLI fetches a published snapshot over HTTP, verifies its bytes and saves a separate versioned copy', async t => {
  const cli = fileURLToPath(new URL('../../cli/dist/index.js', import.meta.url));
  try { await fs.access(cli); } catch { t.skip('Build the CLI to exercise its packaged transfer entrypoint.'); return; }
  const root = await fs.mkdtemp(path.join(tmpdir(), 'studio-download-with-cli-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = { id, name: 'Download sample', version: '1.2.3', entries: entriesFor(), defaultEntry: 'main' };
  const bytes = Buffer.from([0, 127, 193, 0, 254]);
  const files = [{ path: 'asset.bin', content: bytes.toString('base64'), encoding: 'base64' },
    { path: 'index.ts', content: 'throw new Error("downloads must never run project code");\n' },
    { path: 'package.json', content: '{"name":"download-sample","private":true}' }, { path: 'steamharness.json', content: JSON.stringify(project) }];
  const hash = createHash('sha256'); for (const f of files) hash.update(f.path).update('\0').update(Buffer.from(f.content, f.encoding ?? 'utf8')).update('\0');
  const sourceHash = hash.digest('hex'); let corrupt = false;
  const remote = await server(t, req => { const url = new URL(req.url, 'http://localhost');
    if (req.method !== 'GET' || url.pathname !== `/api/projects/${id}/source-files` || url.searchParams.get('target') !== project.version || req.headers.authorization !== 'Bearer fixture-user') return { status: 403, payload: { errCode: 403 } };
    return { data: { projectId: id, resolvedTarget: project.version, files, sourceHash: corrupt ? '0'.repeat(64) : sourceHash } };
  });
  const progress = [], parentDirectory = path.join(root, 'projects');
  const opts = { cliEntry: cli, nodePath: process.execPath, runtimeDirectory: root, parentDirectory, projectId: id, version: project.version,
    connection: { serverUrl: remote.url, accessToken: 'fixture-user' }, signal: signal(), progress: p => progress.push(p.message) };
  await fs.mkdir(path.join(parentDirectory, 'Download sample-1.2.3'), { recursive: true });
  await fs.writeFile(path.join(parentDirectory, 'Download sample-1.2.3', 'keep'), 'original');
  const [download] = await downloadServerProject(opts);
  assert.equal(path.basename(download.directory), 'Download sample-1.2.3-2'); assert.deepEqual(await fs.readFile(path.join(download.directory, 'asset.bin')), bytes);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(download.directory, '.steamharness/download.json'), 'utf8')), { kind: 'steamharness.download', version: 1, projectId: id, projectVersion: project.version });
  assert.deepEqual(progress, ['Downloading project version', 'Verifying downloaded project files', `Saving files to ${download.directory}`]);
  corrupt = true; await assert.rejects(downloadServerProject(opts), /hash mismatch/i);
  assert.deepEqual((await fs.readdir(parentDirectory)).sort(), ['Download sample-1.2.3', 'Download sample-1.2.3-2']);
  assert.equal(await fs.readFile(path.join(parentDirectory, 'Download sample-1.2.3', 'keep'), 'utf8'), 'original');
});

test('an unusable download destination identifies the folder without replacing existing files', async t => {
  const f = await fixture(t); await fs.writeFile(f.options.parentDirectory, 'keep');
  await assert.rejects(downloadServerProject(f.options), error => error.message.includes(f.options.parentDirectory) && /writable folder/.test(error.message));
  assert.equal(await fs.readFile(f.options.parentDirectory, 'utf8'), 'keep');
});

test('version downloads reserve directories atomically and do not reuse another version by UUID', async t => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.options.parentDirectory, 'demo-1.2.3'), { recursive: true });
  await fs.writeFile(path.join(f.options.parentDirectory, 'demo-1.2.3', 'keep.txt'), 'keep');
  const results = await Promise.all([downloadServerProject(f.options), downloadServerProject(f.options)]);
  assert.equal(new Set(results.map(result => result[0].directory)).size, 2);
  assert.equal(await fs.readFile(path.join(f.options.parentDirectory, 'demo-1.2.3', 'keep.txt'), 'utf8'), 'keep');
  assert.deepEqual((await fs.readdir(f.options.parentDirectory)).sort(), ['demo-1.2.3', 'demo-1.2.3-2', 'demo-1.2.3-3']);
});

test('a temporary Windows sharing error does not discard a verified download', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  const directory = path.join(f.options.parentDirectory, 'demo-1.2.3');
  const fsPromises = fs.default;
  const rename = fsPromises.rename;
  let attempted = false;
  t.mock.method(fsPromises, 'rename', async (from, to) => {
    if (!attempted && to === path.toNamespacedPath(path.join(directory, 'index.ts'))) {
      attempted = true;
      throw Object.assign(new Error('Downloaded file is temporarily locked'), { code: 'EPERM' });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const [download] = await downloadServerProject(f.options);
  assert.equal(attempted, true);
  assert.equal(download.directory, directory);
  assert.deepEqual(await fs.readFile(path.join(directory, 'image.bin')), Buffer.from([0, 1, 255]));
  assert.deepEqual(await fs.readdir(f.options.parentDirectory), ['demo-1.2.3']);
  assert.equal(f.progress.filter(message => message === 'Downloading project version').length, 1);
});

for (const abort of [false, true]) test(`Windows project upgrade ${abort ? 'restores the original project after cancellation' : 'completes after a temporary lock'}`,
  { skip: process.platform !== 'win32' }, async t => {
    const f = await fixture(t);
    const directory = path.join(await fs.realpath(f.directory), 'installed');
    const projectFile = path.join(directory, 'steamharness.json');
    const localData = path.join(directory, '.env');
    const controller = new AbortController();
    await fs.mkdir(directory);
    await fs.writeFile(projectFile, JSON.stringify({ id, version: '1.0.0' }));
    await fs.writeFile(localData, 'fixture local settings');
    const fsPromises = fs.default;
    const rename = fsPromises.rename;
    const namespacedRoot = path.toNamespacedPath(directory);
    let publishAttempts = 0, restoreAttempts = 0;
    t.mock.method(fsPromises, 'rename', async (from, to) => {
      if (to === namespacedRoot && path.basename(from) === 'source') {
        publishAttempts++;
        if (publishAttempts === 1) {
          if (abort) controller.abort();
          throw Object.assign(new Error('Upgrade staging is temporarily locked'), { code: 'EPERM' });
        }
      }
      if (to === namespacedRoot && path.basename(from).startsWith('.installed-backup-')) {
        restoreAttempts++;
        if (restoreAttempts === 1) throw Object.assign(new Error('Upgrade backup is temporarily locked'), { code: 'EBUSY' });
      }
      return rename(from, to);
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

    const upgrade = upgradeServerProject({ ...f.options, directory, expectedVersion: '1.0.0', signal: controller.signal,
      beforeReplace: async () => {}, afterReplace: async () => {} });
    if (abort) {
      await assert.rejects(upgrade, { name: 'AbortError' });
      assert.equal(publishAttempts, 1);
      assert.equal(restoreAttempts, 2);
    } else {
      const result = await upgrade;
      assert.equal(publishAttempts, 2);
      assert.equal(restoreAttempts, 0);
      assert.equal(JSON.parse(await fs.readFile(path.join(result.backupDirectory, 'steamharness.json'), 'utf8')).version, '1.0.0');
    }
    assert.equal(JSON.parse(await fs.readFile(projectFile, 'utf8')).version, abort ? '1.0.0' : f.options.version);
    assert.equal(await fs.readFile(localData, 'utf8'), 'fixture local settings');
    assert.equal((await fs.readdir(f.directory)).some(name => name.startsWith('.studio-upgrade-') || name.endsWith('.studio-upgrade.lock')), false);
  });

test('a downloaded aggregate retains all registered entry files in one install directory', async t => {
 const entries=[...entriesFor(),{entryId:'chat',type:'bot',name:'Chat',root:'chat',entry:'index.ts'},{entryId:'board',type:'kanban',name:'Board',root:'board',entry:'dist/steamharness/entries/board/build/board/index.html'}];
 const f=await fixture(t,{entries});const result=await downloadServerProject(f.options);
 assert.equal(result.length,1);const pkg=JSON.parse(await fs.readFile(path.join(result[0].directory,'steamharness.json'),'utf8'));
 assert.deepEqual(pkg.entries,entries.map(entry=>entry.root==='.'?entry:{entryId:entry.entryId,root:entry.root}));
 for (const entry of entries.filter(entry=>entry.root!=='.')){const {entryId,root,...child}=entry;assert.deepEqual(JSON.parse(await fs.readFile(path.join(result[0].directory,root,'steamharness.json'),'utf8')),child);}await fs.access(path.join(result[0].directory,'dist/steamharness/entries/board/build/board/index.html'));
});

for (const configuration of [{ wrongId: dependencyId }, { complete: false }]) {
  test(`invalid or incomplete downloads leave no partial version: ${JSON.stringify(configuration)}`, async t => {
    const f = await fixture(t, configuration);
    await assert.rejects(downloadServerProject(f.options));
    assert.deepEqual(await fs.readdir(f.options.parentDirectory), []);
  });
}

test('cancelling a download stops its CLI and removes temporary files', async t => {
  const f = await fixture(t, { delay: true });
  const controller = new AbortController();
  const downloading = downloadServerProject({ ...f.options, signal: controller.signal });
  const rejection = assert.rejects(downloading, { name: 'AbortError' });
  for (let attempt = 0;; attempt++) {
    try { await fs.access(path.join(f.directory, 'request.json')); break; }
    catch { assert.ok(attempt < 100); await new Promise(resolve => setTimeout(resolve, 10)); }
  }
  controller.abort(); await rejection;
  assert.deepEqual(await fs.readdir(f.options.parentDirectory), []);
});

test('CLI failure messages cannot disclose the host token', async t => {
  const f = await fixture(t, { failure: true });
  await assert.rejects(runWorkspaceTransfer(f.options, ['download', id], f.directory), error => error.message.includes('[redacted]') && !error.message.includes(f.options.connection.accessToken));
});

test('upload waits for static preparation and only then publishes release notes', async t => {
  const f = await fixture(t);
  let polls = 0;
  const remote = await server(t, request => request.url === `/api/projects/${id}` ? { data: { id, hasDraft: true } }
    : request.url === `/api/projects/${id}/configurations?entryId=main&target=draft` ? {data:{publicationRevision:4}}
    : request.method === 'POST' ? { data: { version: '1.2.3' } }
      : { data: { jobId: 'job-1', projectId: id, status: ++polls === 1 ? 'preparing' : 'success', stage: 'validating', result: { projectId: id, sourceHash: 'a'.repeat(64) } } });
  await uploadServerProject({ ...f.options, directory: f.directory, releaseLog: 'New version', connection: { ...f.options.connection, serverUrl: remote.url } });
  assert.equal(remote.requests.at(-1).url, `/api/projects/${id}/publish`);
  assert.deepEqual(JSON.parse(remote.requests.at(-1).body), { releaseLog: 'New version', expectedVersion: '1.2.3', expectedSourceHash: 'a'.repeat(64),expectedConfigurationRevisions:{main:4} });
  assert.ok(remote.requests.every(request => request.auth === 'Bearer host-secret-token'));
  assert.ok(f.progress.includes('Validating project files'));
  const request = JSON.parse(await fs.readFile(path.join(f.directory, 'request.json'), 'utf8'));
  assert.equal(request.args.includes('--create'), false);
  assert.equal(request.args.includes('--no-wait'), true);
  await assert.rejects(fs.stat(request.packs), { code: 'ENOENT' });
});

test('a confirmed upload keeps polling its job across a dropped connection and submits once with captured revisions', async t => {
  const f = await fixture(t);
  let polls = 0;
  const remote = await server(t, request => {
    if (request.url === `/api/projects/${id}/publish`) return { data: { version: '1.2.3' } };
    assert.equal(request.url, `/api/projects/${id}/preparations/job-1`);
    if (++polls <= 2) return { status: 503, payload: { errCode: 503, data: { code: 'connectionInterrupted' } } };
    return { data: { status: 'success', result: { projectId: id, sourceHash: 'b'.repeat(64) } } };
  });
  await uploadServerProject({ ...f.options, directory: f.directory, releaseLog: 'Notes', publicationRevisions: { main: 7 },
    connection: { ...f.options.connection, serverUrl: remote.url } });
  assert.equal(polls, 3);
  assert.ok(f.progress.includes('Waiting for the server to report upload progress'));
  const writes = remote.requests.filter(request => request.method === 'POST');
  assert.equal(writes.length, 1);
  assert.deepEqual(JSON.parse(writes[0].body).expectedConfigurationRevisions, { main: 7 });
});

for (const differs of [false, true]) {
  test(`publish response timeout checks the stored version ${differs ? 'and rejects a different archive' : 'and confirms a matching archive'}`, async t => {
    const f = await fixture(t);
    const sourceHash = 'b'.repeat(64);
    let versionChecks = 0;
    const remote = await server(t, request => {
      if (request.url === `/api/projects/${id}`) return { data: { id, hasDraft: false } };
      if (request.url.endsWith('/preparations/job-1')) return { data: { status: 'success', result: { projectId: id, sourceHash } } };
      if (request.url.endsWith('/publish')) return { status: 504, payload: { errCode: 504, errMessage: 'Response timed out' } };
      if (request.url.endsWith('/versions')) {
        const versions = ++versionChecks === 1 ? [] : [{ version: f.options.version, sourceHash: differs ? 'c'.repeat(64) : sourceHash, releaseLog: 'First version' }];
        return { data: { id, versions } };
      }
      assert.fail(request.url);
    });
    const uploading = uploadServerProject({ ...f.options, directory: f.directory, releaseLog: ' First version ',
      connection: { ...f.options.connection, serverUrl: remote.url } });
    if (differs) await assert.rejects(uploading, /different files or release notes/);
    else await uploading;
    assert.equal(versionChecks, 2);
    assert.equal(remote.requests.filter(request => request.method === 'POST').length, 1);
    assert.deepEqual(f.progress, ['Packing project files', 'Uploading project files', 'Publishing project version', 'Confirming the published version']);
  });
}

test('the first upload pins revision zero without reading a nonexistent draft', async t => {
  const f = await fixture(t);
  const remote = await server(t, request => request.url === `/api/projects/${id}` ? { data: { id, hasDraft: false } }
    : request.url.endsWith('/preparations/job-1') ? { data: { status: 'success', result: { projectId: id, sourceHash: 'b'.repeat(64) } } }
    : request.url.endsWith('/publish') ? { data: { version: f.options.version } } : { status: 404, payload: { errCode: 404, errMessage: 'No draft.' } });
  await uploadServerProject({ ...f.options, directory: f.directory, releaseLog: 'First version', connection: { ...f.options.connection, serverUrl: remote.url } });
  assert.deepEqual(remote.requests.map(r => r.url), [`/api/projects/${id}`, `/api/projects/${id}/preparations/job-1`, `/api/projects/${id}/publish`]);
  assert.deepEqual(JSON.parse(remote.requests.at(-1).body).expectedConfigurationRevisions, {main:0});
});

test('uploading an unregistered ID guides reapplication without creating a project or uploading files', async t => {
  const f = await fixture(t);
  const remote = await server(t, () => ({ status: 404, payload: { errCode: 404 } }));
  await assert.rejects(uploadServerProject({ ...f.options, directory: f.directory, releaseLog: '', connection: { ...f.options.connection, serverUrl: remote.url } }), /source steamharness.json to request a server ID/);
  assert.ok(remote.requests.every(request => request.method === 'GET'));
  await assert.rejects(fs.stat(path.join(f.directory, 'request.json')), { code: 'ENOENT' });
});

test('a failed source preparation never publishes a registered project', async t => {
  const f = await fixture(t);
  const remote = await server(t, request => request.url === `/api/projects/${id}` ? { data: { id, hasDraft: false } } : { data: { jobId: 'job-1', projectId: id, status: 'failed', failureReason: 'Invalid source metadata' } });
  await assert.rejects(uploadServerProject({ ...f.options, directory: f.directory, releaseLog: '', connection: { ...f.options.connection, serverUrl: remote.url } }), /Invalid source metadata/);
  assert.ok(remote.requests.every(request => request.method === 'GET'));
  const request = JSON.parse(await fs.readFile(path.join(f.directory, 'request.json'), 'utf8'));
  assert.equal(request.args.includes('--create'), false);
  await assert.rejects(fs.stat(request.packs), { code: 'ENOENT' });
});

test('a concurrent draft replacement rejects publication without retrying another snapshot', async t => {
  const f = await fixture(t);
  const remote = await server(t, request => request.url === `/api/projects/${id}` ? { data: { id, hasDraft: false } }
    : request.method === 'POST' ? { status: 409, payload: { errCode: 409, errMessage: 'Project draft changed after preparation.' } }
      : { data: { status: 'success', result: { projectId: id, sourceHash: 'a'.repeat(64) } } });
  await assert.rejects(uploadServerProject({ ...f.options, directory: f.directory, releaseLog: '', connection: { ...f.options.connection, serverUrl: remote.url } }), /draft changed/);
  assert.equal(remote.requests.filter(request => request.method === 'POST').length, 1);
  assert.deepEqual(JSON.parse(remote.requests.at(-1).body), { releaseLog: '', expectedVersion: '1.2.3', expectedSourceHash: 'a'.repeat(64),expectedConfigurationRevisions:{main:0} });
});

test('a preparation without matching upload identity cannot publish', async t => {
  const f = await fixture(t);
  const remote = await server(t, request => request.url === `/api/projects/${id}` ? { data: { id, hasDraft: false } }
    : { data: { status: 'success', result: { projectId: dependencyId, sourceHash: 'a'.repeat(64) } } });
  await assert.rejects(uploadServerProject({ ...f.options, directory: f.directory, releaseLog: '', connection: { ...f.options.connection, serverUrl: remote.url } }), /invalid response/);
  assert.ok(remote.requests.every(request => request.method === 'GET'));
});

test('Chinese transfer progress follows Studio language', async t => {
  const f = await fixture(t);
  const chinese = JSON.parse(await fs.readFile(new URL('../extensions/studio-workstation/l10n/bundle.l10n.zh-cn.json', import.meta.url), 'utf8'));
  configureLocalization(chinese, 'zh-cn'); t.after(() => configureLocalization({}, 'en'));
  const [download] = await downloadServerProject(f.options);
  assert.deepEqual(f.progress, ['正在下载项目版本', '正在核对下载的项目和版本', `正在保存文件到 ${download.directory}`]);
  const request = JSON.parse(await fs.readFile(path.join(f.directory, 'request.json'), 'utf8'));
  assert.equal(request.args[request.args.indexOf('--locale') + 1], 'zh-CN');
});
