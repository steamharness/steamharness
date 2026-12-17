import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { git, run } from '../distribution.mjs';

const studioName = 'SteamHarness Studio';
const upstreamName = 'Visual Studio Code';
const upstreamDescription = 'VSCode Inno Updater';
const rustVersion = '1.95.0';
const target = 'i686-pc-windows-msvc';

// Same source as the v0.23 binary shipped with 0.1.15. Newer upstream
// releases removed the "_" directory replacement our installer uses.
export const WINDOWS_UPDATER_SOURCE = Object.freeze({
  version: '0.23.0',
  commit: '37acda8ead9741d4ed3223df7c9fb40f5c8d3372',
  repository: 'https://github.com/microsoft/inno-updater.git',
});

export async function applyWindowsUpdaterBranding(source) {
  const replacements = [
    ['resources/resources.rc.template', upstreamName, studioName, 3],
    ['resources/resources.rc.template', upstreamDescription, `${studioName} Updater`, 1],
    ['src/gui.rs', upstreamName, studioName, 1],
    ['src/main.rs', upstreamName, studioName, 2],
    ['src/util.rs', upstreamName, studioName, 2],
  ];
  for (const [relative, before, after, expected] of replacements) {
    const file = path.join(source, relative);
    const sections = (await readFile(file, 'utf8')).split(before);
    if (sections.length !== expected + 1) {
      throw new Error(`Unexpected Windows updater branding in ${relative}. Review the pinned source.`);
    }
    await writeFile(file, sections.join(after));
  }
}

export async function buildWindowsInnoUpdater(destination) {
  const { commit, repository } = WINDOWS_UPDATER_SOURCE;
  const source = await mkdtemp(path.join(tmpdir(), 'studio-inno-updater-'));
  try {
    await run('git', ['init', '--quiet'], source);
    await run('git', ['fetch', '--quiet', '--depth=1', repository, commit], source);
    if (git(['rev-parse', 'FETCH_HEAD'], source) !== commit) {
      throw new Error('Windows updater source does not match its pinned commit.');
    }
    await run('git', ['-c', 'core.autocrlf=false', 'checkout', '--quiet', '--detach', commit], source);
    await applyWindowsUpdaterBranding(source);
    await run('rustup', ['toolchain', 'install', rustVersion, '--profile', 'minimal', '--target', target, '--no-self-update'], source);
    await run('rustup', ['run', rustVersion, 'cargo', 'build', '--release', '--locked', '--target', target, '--bin', 'inno_updater', '--target-dir', 'target'], source);
    await mkdir(destination, { recursive: true });
    const file = path.join(destination, 'inno_updater.exe');
    const license = path.join(destination, 'inno_updater.LICENSE.txt');
    await cp(path.join(source, 'target', target, 'release', 'inno_updater.exe'), file);
    await cp(path.join(source, 'LICENSE'), license);
    return { file, license };
  } finally {
    await rm(source, { recursive: true, force: true });
  }
}

export async function verifyPackagedWindowsInnoUpdater(file) {
  const bytes = await readFile(file);
  if (bytes.toString('ascii', 0, 2) !== 'MZ'
      || !bytes.includes(Buffer.from(`${studioName}\0`, 'utf16le'))
      || !bytes.includes(Buffer.from(`Updating ${studioName}...\0`, 'utf16le'))
      || ['utf8', 'utf16le'].some(encoding => bytes.includes(Buffer.from(upstreamName, encoding)))) {
    throw new Error('The packaged Windows updater does not have SteamHarness Studio branding.');
  }
  return {
    version: WINDOWS_UPDATER_SOURCE.version,
    sourceCommit: WINDOWS_UPDATER_SOURCE.commit,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}
