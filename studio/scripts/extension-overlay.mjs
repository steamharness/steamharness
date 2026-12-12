import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';

const entrypoints = ['extension.js', 'extension-web.js'];
const ignoreMissing = error => { if (error.code !== 'ENOENT') throw error; };
const stat = file => fs.lstat(file).catch(ignoreMissing);

async function replaceFile(source, target, write) {
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await write(source, temporary);
    await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function link(source, target, directory) {
  if (process.platform === 'win32' && !directory) {
    // Relative file symlinks can resolve against the registered junction's alias
    // instead of its target. Hard links also work without symlink privileges.
    const [original, current] = await Promise.all([
      fs.stat(source, { bigint: true }), fs.lstat(target, { bigint: true }).catch(ignoreMissing),
    ]);
    if (current?.dev === original.dev && current.ino === original.ino) return;
    await replaceFile(source, target, fs.link);
    return;
  }
  const type = directory ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file';
  const reference = type === 'junction' ? path.resolve(source) : path.relative(path.dirname(target), source);
  const current = await stat(target);
  if (current) {
    // Compare the link itself: a previous checkout can be missing or still readable.
    if (!current.isSymbolicLink() || await fs.readlink(target).catch(ignoreMissing) === reference) return;
    await fs.unlink(target).catch(ignoreMissing);
  }
  try { await fs.symlink(reference, target, type); }
  catch (error) {
    // Desktop and web watchers may stage the same asset concurrently.
    if (error.code !== 'EEXIST' || await fs.readlink(target) !== reference) throw error;
  }
}

/** Keep executable entrypoints inside the extension's registered real path. */
export async function stageOverlayExtension(sourcePath, destinationPath, updated = entrypoints) {
  await fs.mkdir(destinationPath, { recursive: true });
  // Relative links are interpreted from the physical parent, including under macOS /var or a directory junction.
  const [source, destination] = await Promise.all([fs.realpath(sourcePath), fs.realpath(destinationPath)]);
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    if (['package.json', 'dist'].includes(entry.name)) continue;
    await link(path.join(source, entry.name), path.join(destination, entry.name), entry.isDirectory());
  }
  const output = path.join(source, 'dist'), staged = path.join(destination, 'dist');
  if ((await stat(staged))?.isSymbolicLink()) {
    if (await fs.realpath(staged) !== await fs.realpath(output)) throw new Error('The staged extension output is not the managed Studio link.');
    await fs.unlink(staged);
  }
  await fs.mkdir(staged, { recursive: true });
  for (const entry of await fs.readdir(output, { withFileTypes: true })) {
    const original = path.join(output, entry.name), target = path.join(staged, entry.name);
    if (!entrypoints.includes(entry.name)) {
      await link(original, target, entry.isDirectory());
    } else if (updated.includes(entry.name)) {
      // A symlink here would make Node select the anonymous vscode API. Assets
      // remain linked, while successful rebuilds replace these small bundles.
      await replaceFile(original, target, fs.copyFile);
    }
  }
}

export function overlayExtensionBuildPlugin(source, destination, entrypoint) {
  return { name: 'studio-overlay-entrypoint', setup(build) {
    build.onEnd(async result => {
      if (!result.errors.length && await stat(path.join(destination, 'package.json'))) {
        await stageOverlayExtension(source, destination, [entrypoint]);
      }
    });
  } };
}
