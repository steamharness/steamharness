import {appendFile,readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {compareStableVersions,sdkVersion,setSdkVersion,stableVersionParts,writeVersionFile} from './dev-versions.mjs';

/** npm 上两个公开包与它们的 registry 元数据地址。 */
const PUBLIC_PACKAGES = ['steamharness', '@steamharness/cli'];
const REGISTRY_BASE = process.env.STEAMHARNESS_NPM_REGISTRY_URL?.replace(/\/+$/u, '') || 'https://registry.npmjs.org';
const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const DEV_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-dev\.(\d{8})(\d{3})$/u;

/** dev 版本校验真实日期与 001-999 的日内序号。 */
export function parseDevVersion(version) {
  const match = DEV_VERSION.exec(String(version).trim());
  if (!match) return undefined;
  const [, , , , datePart, sequencePart] = match;
  const month = Number(datePart.slice(4, 6));
  const day = Number(datePart.slice(6, 8));
  const year = Number(datePart.slice(0, 4));
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 2000 || month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1]) return undefined;
  const sequence = Number(sequencePart);
  if (sequence < 1 || sequence > 999) return undefined;
  return { date: datePart, month, day, year, sequence };
}

/** plan 的 dist-tag 对应构建时烘入的服务通道。 */
export function serviceChannelForPlan(plan) {
  if (plan.distTag === 'latest') return 'main';
  if (plan.distTag === 'dev') return 'dev';
  throw new Error(`Unknown npm dist-tag: ${plan.distTag}`);
}

/**
 * 纯计划函数：只判断"这次运行该发什么"，不碰 registry。
 * CLI 的 devDependency 与 peerDependency 都必须精确等于本次 Core 版本。
 */
export function npmReleasePlan({eventName,ref,coreVersion,cliVersion,cliCoreVersion,cliPeerVersion}) {
  if(eventName!=='workflow_dispatch')throw new Error('npm publication requires a manual workflow dispatch.');
  if(coreVersion!==cliVersion)throw new Error('Core and CLI versions must match.');
  if(cliCoreVersion!==coreVersion)throw new Error('CLI must pin the exact SDK version being published.');
  if(cliPeerVersion!==coreVersion)throw new Error('CLI peerDependency must equal the exact SDK version being published.');
  if(ref==='refs/heads/dev') {
    if(parseDevVersion(coreVersion)===undefined)
      throw new Error('Manual dev publication requires the dev branch and a dated dev prerelease (X.Y.Z-dev.YYYYMMDDNNN).');
    return {version:coreVersion,distTag:'dev'};
  }
  if(ref!==`refs/tags/steamharness/v${coreVersion}`)
    throw new Error('Select dev or the steamharness/v* tag that matches the package version.');
  if(!STABLE_VERSION.test(coreVersion))throw new Error('Release tags require a stable X.Y.Z version, not a prerelease.');
  return {version:coreVersion,distTag:'latest'};
}

/**
 * 匿名 registry 读回。网络错误一律向上抛出（拒绝放行）；404 视为"还没有发布"。
 * 返回按包名索引的 {versions, latest}。
 */
export async function fetchRegistryState({fetchImpl=globalThis.fetch,registryBase=REGISTRY_BASE,packages=PUBLIC_PACKAGES}={}) {
  const state={};
  for(const name of packages) {
    const url=`${registryBase}/${encodeURIComponent(name).replace(/^%40/u,'@')}`;
    const response=await fetchImpl(url,{headers:{accept:'application/json'}});
    if(response.status===404){state[name]={versions:[],latest:undefined};continue;}
    if(!response.ok)throw new Error(`registry read for ${name} failed with HTTP ${response.status}.`);
    const body=await response.json();
    const versions=Object.keys(body?.versions??{});
    const tags=body?.['dist-tags'];
    state[name]={versions,latest:tags?.latest,...(tags?.dev===undefined?{}:{dev:tags.dev})};
  }
  return state;
}

export function allocateDevVersion(base,registry,now) {
  stableVersionParts(base);
  const date=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'})
    .format(now).replaceAll('-','');
  let last=0;
  for(const name of PUBLIC_PACKAGES) {
    for(const version of registry[name].versions) {
      if(!version.startsWith(`${base}-dev.`))continue;
      const published=parseDevVersion(version);
      if(!published)continue;
      if(published.date>date)throw new Error(`Registry contains a later ${base} dev date. Check the publisher clock.`);
      if(published.date===date)last=Math.max(last,published.sequence);
    }
  }
  if(last>=999)throw new Error(`No more ${base} dev sequence numbers for ${date}.`);
  return `${base}-dev.${date}${String(last+1).padStart(3,'0')}`;
}

/**
 * 发布前门禁（在 SDK/CLI 任何 publish 之前执行）：
 * - 任一包已经存在同版本：拒绝（npm 的 --tag 不能绕过这一条）。
 * - 正式版以及 dev 的目标基线都必须高于 latest；dev tag 也不能倒退。
 */
export function verifyPublishState({plan,registry}) {
  const base=plan.version.split('-')[0];
  for(const name of PUBLIC_PACKAGES) {
    const entry=registry?.[name];
    if(!entry)throw new Error(`registry state for ${name} is missing.`);
    if(entry.versions.includes(plan.version))
      throw new Error(`${name}@${plan.version} is already published; allocate a new version instead of republishing.`);
    if(entry.latest&&compareStableVersions(base,entry.latest)<=0)
      throw new Error(`${name} ${base} must be higher than the npm latest ${entry.latest}.`);
    if(plan.distTag==='dev'&&entry.dev) {
      const order=compareStableVersions(base,entry.dev.split('-')[0]);
      // For the same base, the validated, fixed-width date/sequence suffix sorts lexically.
      if(order<0||(order===0&&(!parseDevVersion(entry.dev)||plan.version<=entry.dev)))
        throw new Error(`${name} ${plan.version} must be higher than the npm dev ${entry.dev}.`);
    }
  }
  return {version:plan.version,distTag:plan.distTag,checkedPackages:PUBLIC_PACKAGES.filter((name)=>registry[name])};
}

/**
 * 实际的入口逻辑：读取清单与事件，算 plan，跑 registry 门禁，然后把
 * NPM_DIST_TAG 与 STEAMHARNESS_SERVICE_CHANNEL 写进 GITHUB_ENV。
 * 测试直接调用这个函数并注入 fetchImpl 与临时 env 文件，验证写出的内容。
 */
export async function runNpmRelease({root,env=process.env,fetchImpl=globalThis.fetch,append=appendFile,now=new Date()}={}) {
  const resolvedRoot=path.resolve(root??path.join(path.dirname(fileURLToPath(import.meta.url)),'..'));
  const core=JSON.parse(await readFile(path.join(resolvedRoot,'harness/package.json'),'utf8'));
  const cli=JSON.parse(await readFile(path.join(resolvedRoot,'cli/package.json'),'utf8'));
  if(!env.GITHUB_ENV)throw new Error('GITHUB_ENV is required to export the release environment.');
  const planForManifests=()=>npmReleasePlan({eventName:env.GITHUB_EVENT_NAME,ref:env.GITHUB_REF,
    coreVersion:core.version,cliVersion:cli.version,cliCoreVersion:cli.devDependencies?.steamharness,
    cliPeerVersion:cli.peerDependencies?.steamharness});
  const dev=env.GITHUB_REF==='refs/heads/dev';
  if(env.GITHUB_EVENT_NAME!=='workflow_dispatch')throw new Error('npm publication requires a manual workflow dispatch.');
  const base=dev?sdkVersion(core,cli):undefined;
  let plan=dev?undefined:planForManifests();
  const registry=await fetchRegistryState({fetchImpl});
  if(dev) {
    const version=allocateDevVersion(base,registry,now);
    setSdkVersion(core,cli,version);
    plan=planForManifests();
  }
  const gate=verifyPublishState({plan,registry});
  const serviceChannel=serviceChannelForPlan(plan);
  if(dev) {
    await writeVersionFile(resolvedRoot,'harness/package.json',core);
    await writeVersionFile(resolvedRoot,'cli/package.json',cli);
  }
  await append(env.GITHUB_ENV,`NPM_DIST_TAG=${plan.distTag}\nSTEAMHARNESS_SERVICE_CHANNEL=${serviceChannel}\n`);
  const result={...plan,serviceChannel,gate};
  console.log(JSON.stringify(result));
  return result;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
  await runNpmRelease({});
}
