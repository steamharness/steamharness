import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

for (const entry of ['main', 'atlas']) {
  const dest = path.join(import.meta.dirname, 'dist/steamharness/build', entry);
  await mkdir(dest, { recursive: true });
  const scripts = entry === 'main' ? ['calls.js', 'labels.js'] : ['planet.js'];
  for (const file of [`${entry}.html`, `${entry}.js`, `${entry}.css`, 'ports.js', ...scripts]) {
    await copyFile(path.join(import.meta.dirname, file), path.join(dest, file.endsWith('.html') ? 'index.html' : file));
  }
}
