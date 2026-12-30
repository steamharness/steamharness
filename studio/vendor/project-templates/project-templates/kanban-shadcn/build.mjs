import { pathToFileURL } from 'node:url';
import { build } from 'vite';

export function buildBoard({ write = true } = {}) {
  return build({ root: import.meta.dirname, build: { write }, logLevel: write ? 'info' : 'warn' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildBoard();
}
