import { cp, mkdir, readdir, rm, copyFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

// The development assistant serves its conversation from the linked CLI.
// A new Studio renderer can otherwise talk to yesterday's build of the same version.
export async function linkedAssistantCliNeedsBuild(monorepo, assistant) {
  const linked = await realpath(path.join(assistant, 'node_modules/@steamharness/cli')).catch(() => undefined);
  if (!linked || linked !== await realpath(path.join(monorepo, 'cli'))) return false;
  const modified = async file => (await stat(path.join(linked, file))).mtimeMs;
  const built = Math.min(...await Promise.all(['dist/index.js', 'dist/web/workflow-ui.js', 'dist/web/workflow-ui.css']
    .map(file => modified(file).catch(() => 0))));
  if (!built || await modified('src/web.ts') > built) return true;
  const entries = await readdir(path.join(linked, 'src/web'), { withFileTypes: true, recursive: true });
  for (const entry of entries) {
    if (entry.isFile() && (await stat(path.join(entry.parentPath, entry.name))).mtimeMs > built) return true;
  }
  return false;
}

/** Both Studio runtime bundles need the complete registered assistant project. */
export async function copyAssistantTemplate(source, destination, { includeSkills = true } = {}) {
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.isFile() && (['package.json', 'steamharness.json', 'configuration.json'].includes(entry.name)
      || entry.name.endsWith('.ts') && !entry.name.endsWith('.config.ts'))) {
      await copyFile(path.join(source, entry.name), path.join(destination, entry.name));
    }
  }
  if (includeSkills) await cp(path.join(source, 'skills'), path.join(destination, 'skills'), { recursive: true });
  const control = path.join(destination, 'studio-control');
  await mkdir(control, { recursive: true });
  for (const entry of await readdir(path.join(source, 'studio-control'), { withFileTypes: true })) {
    if (entry.isFile() && (['steamharness.json', 'configuration.json'].includes(entry.name) || entry.name.endsWith('.ts'))) {
      await copyFile(path.join(source, 'studio-control', entry.name), path.join(control, entry.name));
    }
  }
}
