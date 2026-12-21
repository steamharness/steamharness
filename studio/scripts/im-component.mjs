import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { gunzipSync } from 'node:zlib';
import { buildBuiltinProjectRelease, copyBuiltinProjectRelease, stageBuiltinKanban } from './builtin-project-release.mjs';

const limit = 32 * 1024 * 1024;
const base = 'https://github.com/steamharness/studio-components/releases/download';
const project = '0eb4ee58-ca05-40ba-9442-e6cc25afaf71';
export const IM_PROJECT_CARD = Object.freeze({ icon: 'message-circle', iconColor: '#fff7ed', iconBackgroundColor: '#c2410c' });
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const componentUrl = version => `${base}/im-v${version}/im-${version}.json.gz`;
export const signingMessage = ({version, protocol, sha256, size}) => Buffer.from(JSON.stringify(['steamharness.im',protocol,version,sha256,size]));

export function validateLock(lock) {
  if (!lock || lock.protocol !== 1 || !/^\d+\.\d+\.\d+$/.test(lock.version) || lock.url !== componentUrl(lock.version) ||
    !Number.isSafeInteger(lock.size) || lock.size <= 0 || lock.size > limit || !/^[a-f0-9]{64}$/.test(lock.sha256)) throw new Error('Missing or incompatible IM component lock.');
  if (typeof lock.publicKey !== 'string' || typeof lock.signature !== 'string' ||
      lock.publicKey.length !== 60 || lock.signature.length !== 88) throw new Error('Invalid IM component signature.');
  const key = createPublicKey({key:Buffer.from(lock.publicKey,'base64'),format:'der',type:'spki'});
  const signature = Buffer.from(lock.signature,'base64');
  if (key.asymmetricKeyType !== 'ed25519' || key.export({format:'der',type:'spki'}).toString('base64') !== lock.publicKey ||
      signature.length !== 64 || signature.toString('base64') !== lock.signature ||
      !verify(null, signingMessage(lock), key, signature)) throw new Error('Invalid IM component signature.');
}

// A JSON file table has no tar links, file modes or executable extraction hooks.
export function decodeComponent(lock, bytes) {
  validateLock(lock);
  if (bytes.length !== lock.size || digest(bytes) !== lock.sha256) throw new Error('Invalid IM component digest.');
  const {files, version, protocol} = JSON.parse(gunzipSync(bytes, {maxOutputLength:limit * 2}));
  if (version !== lock.version || protocol !== 1 || !Array.isArray(files) || files.length > 4096) throw new Error('Invalid IM component manifest.');
  const names = new Set(), output = new Map();
  for (const {name, data, sha256, size} of files) {
    if (typeof name !== 'string' || name.length > 240 || names.has(name.toLowerCase()) ||
      !/^(?:index\.html|NOTICE\.txt|(?:assets|static|modules)\/[a-zA-Z0-9_./@-]+\.(?:css|js|png|gif|jpe?g|svg|ttf|woff2?|webp|mp3|wav|ogg))$/.test(name) ||
      name.split('/').some(p => !p || p.startsWith('.') || p.endsWith('.') || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p))) throw new Error('Unsafe IM component path.');
    names.add(name.toLowerCase());
    const content = Buffer.from(data, 'base64');
    if (!content.length || content.length !== size || digest(content) !== sha256 || content.toString('base64') !== data) throw new Error('Invalid IM file digest.');
    if (/\.(?:js|css|html|svg|txt)$/.test(name) && /sourceMappingURL\s*=|sourcesContent\s*"?\s*:|-----BEGIN [^\n]*PRIVATE KEY-----|\b(?:ghp_|github_pat_|wai_|sk-proj-)[\w.-]{16,}/.test(content.toString())) throw new Error('Forbidden IM payload.');
    output.set(name,content);
  }
  if (!output.has('index.html') || !output.has('NOTICE.txt') || !files.some(f=>f.name.endsWith('.js'))) throw new Error('Incomplete IM payload.');
  return output;
}

export async function readComponent(root, lock, fetcher=fetch) {
  validateLock(lock);
  const cache = path.join(root,'.studio/downloads/im'), file = path.join(cache,lock.sha256);
  for (const dir of ['.studio','.studio/downloads','.studio/downloads/im']) {
    const target = path.join(root,dir);
    try { await mkdir(target); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!(await lstat(target)).isDirectory()) throw new Error('Invalid IM cache directory.');
  }
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size !== lock.size) throw new Error('Invalid cached IM component.');
    return decodeComponent(lock, await readFile(file));
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const result = await fetcher(lock.url,{credentials:'omit',signal:AbortSignal.timeout(120000)});
  if (!result.ok || !result.body || !result.url.startsWith('https://')) throw new Error('Cannot download the signed IM component.');
  let length = 0;
  const chunks = [];
  for await (const chunk of result.body) {
    length += chunk.length;
    if (length > lock.size) throw new Error('Oversized IM component.');
    chunks.push(chunk);
  }
  const bytes=Buffer.concat(chunks), verified=decodeComponent(lock,bytes);
  const temp = `${file}.${randomUUID()}`;
  try { await writeFile(temp,bytes,{flag:'wx'}); await rename(temp,file); }
  finally { await rm(temp,{force:true}); }
  return verified;
}

// Load the same TypeScript seal/verification implementation as CLI. Signature
// preflight runs before npm ci, so only load esbuild during project packaging.
let compiler;
export async function releaseCompiler() {
  return compiler ??= (async () => {
    const { build } = await import('esbuild');
    const scratch = await mkdtemp(path.join(tmpdir(), 'studio-im-seal-'));
    try {
      const outfile = path.join(scratch, 'release.cjs');
      await build({ entryPoints: [path.resolve(import.meta.dirname, '../../shared/project-manifest/release-node.ts')],
        outfile, platform: 'node', bundle: true, format: 'cjs', target: 'node22' });
      return createRequire(import.meta.url)(outfile);
    } finally { await rm(scratch, { recursive: true, force: true }); }
  })();
}

export async function stageIm(root, destination, runtime, packaged) {
  if (packaged && process.env.STEAMHARNESS_STUDIO_DEV_IM_DIRECTORY !== undefined) throw new Error('Local IM override is forbidden for packaged builds.');
  if (!packaged && process.env.STEAMHARNESS_STUDIO_DEV_IM_DIRECTORY !== undefined) return;
  const lock = JSON.parse(await readFile(path.join(root,'config/im-component.json'),'utf8'));
  if (!lock.version && !packaged) {
    await rm(destination,{recursive:true,force:true});
    console.warn('Studio: no signed IM component has been published. Local IM development requires a workspace build.');
    return;
  }
  const verified=await readComponent(root,lock);
  const work=await mkdtemp(path.join(tmpdir(),'studio-im-'));
  try {
    const web=path.join(work,'web');
    // CLI minifies JS and CSS. Compile just the Kanban shell, then seal the
    // authenticated bytes unchanged, including the third-party notices.
    await mkdir(web);
    await writeFile(path.join(web,'index.html'),verified.get('index.html'));
    await writeFile(path.join(work,'configuration.json'),JSON.stringify({version:2,fields:[]}));
    await writeFile(path.join(work,'steamharness.json'),JSON.stringify({id:project,name:'SteamHarness IM',version:lock.version,projectCard:IM_PROJECT_CARD,defaultEntry:'im',
      entries:[{entryId:'im',name:'IM',type:'kanban',root:'.',configuration:'configuration.json',webApp:{service:'im.steamharness',permissions:['microphone']}}]}));
    const shell = path.join(work, 'release');
    await buildBuiltinProjectRelease(shell,runtime,stage=>stageBuiltinKanban(stage,work,web,'im'));
    const { readProjectReleaseSync, sealProjectRelease } = await releaseCompiler();
    const manifest = readProjectReleaseSync(shell);
    for (const [name,data] of verified) {
      if (name === 'index.html') continue;
      const target=path.join(shell,'entries/im',name);
      await mkdir(path.dirname(target),{recursive:true}); await writeFile(target,data,{flag:'wx'});
    }
    const inputHash = digest(manifest.inputHash + lock.sha256);
    sealProjectRelease(shell,{ ...manifest,inputHash,buildId:digest(inputHash+JSON.stringify(manifest.entries)) });
    await verifyInstalledIm(shell,verified,lock.version);
    await copyBuiltinProjectRelease(shell,destination);
    await verifyInstalledIm(destination,verified,lock.version);
  } finally { await rm(work,{recursive:true,force:true}); }
}

export async function verifyInstalledIm(directory, verified, version) {
  if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid built-in IM directory.');
  const release=JSON.parse(await readFile(path.join(directory,'steamharness.release.json')));
  if (release.kind!=='steamharness.project.release'||release.projectId!==project || (version && release.projectVersion!==version) ||
      release.entries?.length !== 1 || release.entries[0].entryId !== 'im' || release.entries[0].entry !== 'entries/im/index.html') {
    throw new Error('Invalid built-in IM identity.');
  }
  const expected = new Set(['steamharness.release.json','steamharness.json','package.json','entries/im/steamharness.json',
    'entries/im/configuration.json','entries/im/structure.json', ...Array.from(verified.keys(),name=>`entries/im/${name}`)]);
  for (const file of await readdir(directory,{recursive:true,withFileTypes:true})) {
    if (file.isDirectory()) continue;
    const name=path.relative(directory,path.join(file.parentPath,file.name)).split(path.sep).join('/');
    if (!file.isFile() || !expected.delete(name)) throw new Error('Unexpected installed IM file.');
  }
  if (expected.size) throw new Error('Incomplete installed IM component.');
  for(const [name,content] of verified) {
    const file=path.join(directory,'entries/im',name);
    if (!(await lstat(file)).isFile() || !(await readFile(file)).equals(content)) throw new Error('Installed IM component mismatch.');
  }
  (await releaseCompiler()).readProjectReleaseSync(directory);
}
