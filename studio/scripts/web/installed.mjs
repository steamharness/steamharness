import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { desktopWebControl, runManagedWeb } from './launcher.mjs';
import { webConfig } from './config.mjs';

const entry = fileURLToPath(import.meta.url);
const app = path.resolve(path.dirname(entry), '..');
const home = path.join(homedir(), '.steamharness');
const directory = path.join(home, 'hosts', 'web');

// This control socket is loopback-only. The workbench and pairing gateway
// are created by the child only after the user chooses Start.
export function installedWebControl(executable) {
  return desktopWebControl({ directory, executable, entry, cwd: app });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url && process.argv[2] === 'web') {
  const upstream = path.join(app, 'vendor', 'studio-web');
  await runManagedWeb({ directory, config: await webConfig(process.env), prepare: async () => ({
    upstream, packaged: true,
    args: ['--server-data-dir', directory, '--extensions-dir', path.join(home, 'studio', 'extensions'),
      '--builtin-extensions-dir', path.join(upstream, 'extensions'), '--telemetry-level', 'off'],
  }) });
}
