import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

export function electronAssetResolver(archive, checksums, filename) {
  return async ({ fileName }) => {
    const file = fileName === filename ? archive : fileName === 'SHASUMS256.txt' ? checksums : undefined;
    if (!file) return new Response(null, { status: 404 });
    return new Response(Readable.toWeb(createReadStream(file)), {
      headers: { 'Content-Length': String((await stat(file)).size) },
    });
  };
}

async function runGulp(task) {
  const platform = /^vscode-(?:reh-web-)?(win32-x64|darwin-arm64)-/u.exec(task ?? '')?.[1];
  const windowsTask = /^vscode-win32-x64-(?:inno-updater|user-setup)$/u.test(task ?? '');
  const packageTask = /^vscode-(?:reh-web-)?(?:win32-x64|darwin-arm64)-min(?:-ci)?$/u.test(task ?? '');
  if (!windowsTask && !packageTask) throw new Error('Unsupported desktop release packaging task.');
  const kernel = process.cwd(), studio = path.resolve(kernel, '../..');
  const { electronEnvironment, ensureElectronAsset } = await import(pathToFileURL(path.join(studio, 'scripts/downloads.mjs')));
  const { config } = await import(pathToFileURL(path.join(kernel, 'build/lib/electron.ts')));
  const filename = `electron-v${config.version.replace(/^v/, '')}-${platform}.zip`;
  const upstream = { directory: kernel };
  const archive = await ensureElectronAsset(upstream, await electronEnvironment(upstream), filename);
  // The normal Studio preparation and production packager share the same
  // verified asset. Upstream checksum validation remains enabled as well.
  config.repo = electronAssetResolver(archive, config.checksumFile, filename);
  const cli = path.join(kernel, 'node_modules/gulp/bin/gulp.js');
  process.argv = [process.execPath, cli, task];
  await import(pathToFileURL(cli));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await runGulp(process.argv[2]); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
