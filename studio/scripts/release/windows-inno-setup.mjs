import { execFile } from 'node:child_process';
import { lstat, mkdtemp, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { downloadVerified } from './toolchain.mjs';

const compiler = Object.freeze({
  version: '7.1.1',
  url: 'https://github.com/jrsoftware/issrc/releases/download/is-7_1_1/innosetup-7.1.1-x64.exe',
  sha256: '8a5a6711c3766a6e5fb74f280ba0e3551e719ce94538d901fdbd1f8f9920b3f0',
});

export async function stageInnoCompiler(kernel, cacheDirectory, { asset = compiler, fetcher, install = promisify(execFile) } = {}) {
  const archive = await downloadVerified(asset, path.join(cacheDirectory, `innosetup-${asset.version}-x64.exe`), { fetcher });
  const packageDirectory = path.join(kernel, 'node_modules/innosetup');
  const bin = path.join(packageDirectory, 'bin');
  const temporary = await mkdtemp(path.join(packageDirectory, '.portable-'));
  try {
    await install(archive, ['/SP-', '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/NOCLOSEAPPLICATIONS',
      '/PORTABLE=1', '/CURRENTUSER', `/DIR=${temporary}`], { cwd: kernel, windowsHide: true, timeout: 180_000 });
    for (const file of ['ISCC.exe', 'ISCmplr.dll', 'Setup.e32', 'SetupLdr.e32']) {
      if (!await lstat(path.join(temporary, file)).then(info => info.isFile(), () => false)) {
        throw new Error(`Portable Inno Setup compiler is incomplete: ${file}`);
      }
    }
    // Upstream gulp resolves ISCC under the disposable kernel's npm package.
    // Keep its entry point, replacing only its compiler and setup templates.
    await rm(bin, { recursive: true, force: true });
    await rename(temporary, bin);
    return asset.version;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
