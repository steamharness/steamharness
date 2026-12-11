import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const root = path.resolve(import.meta.dirname, '..');
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000,
  stdio: ['ignore', 'pipe', 'ignore'] });

export function stableVersionParts(value) {
  const match = typeof value === 'string' && VERSION.exec(value);
  const parts = match && match[0] === value ? match.slice(1).map(Number) : [];
  if (parts.length !== 3 || !parts.every(Number.isSafeInteger)) {
    throw new Error(`Expected a stable X.Y.Z version, got ${JSON.stringify(value)}.`);
  }
  return parts;
}

export function compareStableVersions(left, right) {
  const a = stableVersionParts(left), b = stableVersionParts(right);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  return 0;
}

export function plannedVersion(name, current, main, advance) {
  const order = compareStableVersions(current, main);
  if (order > 0) return current;
  if (order < 0) throw new Error(`${name}: dev ${current} is behind main ${main}. Sync main before reserving the next version.`);
  if (!advance) throw new Error(`${name}: dev ${current} must be higher than main ${main}. Run pnpm release:next on dev.`);
  const parts = stableVersionParts(main);
  if (parts[2] === Number.MAX_SAFE_INTEGER) throw new Error(`${name}: the patch component cannot be incremented.`);
  parts[2]++;
  return parts.join('.');
}

export function sdkVersion(core, cli) {
  if (core.version !== cli.version) throw new Error('Core and CLI versions must match.');
  if (cli.devDependencies?.steamharness !== core.version) throw new Error('CLI must pin the exact SDK version being published.');
  if (cli.peerDependencies?.steamharness !== core.version) throw new Error('CLI peerDependency must equal the exact SDK version being published.');
  return core.version;
}

export function setSdkVersion(core, cli, version) {
  core.version = cli.version = version;
  cli.devDependencies.steamharness = cli.peerDependencies.steamharness = version;
}

export async function readVersionFiles(directory, files, { baseRef = 'refs/remotes/origin/main', advance = false, previousPaths = {} } = {}) {
  if (advance) {
    let branch;
    try { branch = git(directory, ['symbolic-ref', '--short', 'HEAD']).trim(); } catch { /* A detached checkout cannot be advanced. */ }
    if (!branch || branch === 'main') throw new Error('Reserve versions on dev or its task branch, not main or a detached checkout.');
  }
  let baseline;
  try { baseline = git(directory, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]).trim(); }
  catch { throw new Error(`Cannot read ${baseRef}. Fetch origin main before checking dev versions.`); }
  const documents = await Promise.all(files.map(async file => {
    const current = JSON.parse(await readFile(path.join(directory, file), 'utf8'));
    // A stable release may still have the old layout. Always prefer its canonical file when present.
    const historicalPath = previousPaths[file] && !git(directory, ['ls-tree', '--name-only', baseline, '--', file]).trim()
      ? previousPaths[file] : file;
    const main = JSON.parse(git(directory, ['show', `${baseline}:${historicalPath}`]));
    return { file, current, main };
  }));
  return { baseline, documents };
}

export async function writeVersionFile(directory, file, value) {
  await writeFile(path.join(directory, file), `${JSON.stringify(value, null, 2)}\n`);
}

export async function prepareDevVersions({ directory = root, baseRef, advance = false } = {}) {
  const { baseline, documents: [core, cli, studio] } = await readVersionFiles(directory,
    ['core/package.json', 'cli/package.json', 'studio/config/product.json'], { baseRef, advance, previousPaths: { 'core/package.json': 'harness/package.json' } });
  const sdk = sdkVersion(core.current, cli.current);
  const mainSdk = sdkVersion(core.main, cli.main);
  const versions = {
    sdk: plannedVersion('Core and CLI', sdk, mainSdk, advance),
    studio: plannedVersion('Studio', studio.current.studioVersion, studio.main.studioVersion, advance),
  };
  if (advance && versions.sdk !== sdk) {
    setSdkVersion(core.current, cli.current, versions.sdk);
    await writeVersionFile(directory, core.file, core.current);
    await writeVersionFile(directory, cli.file, cli.current);
  }
  if (advance && versions.studio !== studio.current.studioVersion) {
    studio.current.studioVersion = versions.studio;
    await writeVersionFile(directory, studio.file, studio.current);
  }
  return { baseline, main: { sdk: mainSdk, studio: studio.main.studioVersion }, dev: versions };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [command = 'check', ...extra] = process.argv.slice(2);
  try {
    if (extra.length || !['check', 'advance'].includes(command)) throw new Error('Usage: node scripts/dev-versions.mjs check|advance');
    console.log(JSON.stringify(await prepareDevVersions({ advance: command === 'advance' }), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
