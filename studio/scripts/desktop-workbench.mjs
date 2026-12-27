import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as esbuild from 'esbuild';

const digest = content => createHash('sha256').update(content).digest('hex');

async function validBundle(directory) {
  try {
    const files = JSON.parse(await readFile(path.join(directory, 'files.json'), 'utf8'));
    if (!files['workbench.js'] || !files['workbench.css']) return false;
    for (const [name, hash] of Object.entries(files)) {
      if (!/^[\w.-]+\.(?:js|css|map|svg|ttf|png|sh|woff2?)$/.test(name) ||
          digest(await readFile(path.join(directory, name))) !== hash) return false;
    }
    return true;
  } catch { return false; }
}

// build-fast records the kernel revision, local edits and compiler recipe. Never
// reuse an older bundle if it could not establish the current input snapshot.
export async function prepareDesktopWorkbench(kernel) {
  const stateFile = path.join(kernel, '.build/build-fast/state.json');
  const state = await readFile(stateFile, 'utf8');
  const { schema, recipe, environment, client } = JSON.parse(state);
  if (!client?.head || !client.dirty) throw new Error('Missing desktop build snapshot.');
  const key = digest(JSON.stringify([schema, recipe, environment, client, esbuild.version, digest(await readFile(new URL(import.meta.url)))]));
  const root = path.join(kernel, 'out/studio-desktop');
  const target = path.join(root, key);
  if (await stat(target).then(() => true, error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  })) {
    if (await validBundle(target)) return key;
    await rm(target, { recursive: true, force: true });
  }

  await mkdir(root, { recursive: true });
  const staging = await mkdtemp(path.join(root, 'build-'));
  try {
    const result = await esbuild.build({
      absWorkingDir: kernel, entryPoints: [{ in: 'out/vs/workbench/workbench.desktop.main.js', out: 'workbench' }],
      outdir: staging, assetNames: '[name]-[hash]', bundle: true, format: 'esm', platform: 'neutral', target: 'es2024',
      packages: 'external', minify: true, sourcemap: 'linked', sourcesContent: false, metafile: true, write: false,
      loader: { '.ttf': 'file', '.svg': 'file', '.png': 'file', '.sh': 'file', '.woff': 'file', '.woff2': 'file' },
    });
    const entry = Object.values(result.metafile.outputs).find(output => output.entryPoint);
    if (!entry?.exports.includes('main') || entry.imports.some(item => item.external && item.kind === 'import-statement')) {
      throw new Error('The desktop bundle has no standalone main entry.');
    }
    const files = {};
    for (const { path: file, contents } of result.outputFiles) {
      const name = path.basename(file);
      files[name] = digest(contents);
      await writeFile(path.join(staging, name), contents);
    }
    if (!files['workbench.js'] || !files['workbench.css']) throw new Error('Incomplete desktop workbench.');
    await writeFile(path.join(staging, 'files.json'), JSON.stringify(files));
    if (state !== await readFile(stateFile, 'utf8')) throw new Error('Desktop build changed while bundling.');
    try {
      await rename(staging, target);
    } catch (error) {
      // Another launcher may have won the rename (EPERM on Windows).
      if (await validBundle(target)) return key;
      throw error;
    }
    console.log(`Prepared desktop workbench from ${Object.keys(result.metafile.inputs).length} inputs.`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  // Keep one previous generation for an already running desktop. Older windows
  // can still use the original modules when they reload.
  const previous = (await readdir(root)).filter(name => name !== key && /^[a-f0-9]{64}$/.test(name));
  const entries = await Promise.all(previous.map(async name => {
    const directory = path.join(root, name);
    return { directory, time: await stat(directory).then(info => info.mtimeMs, () => 0) };
  }));
  for (const { directory } of entries.sort((a, b) => b.time - a.time).slice(1)) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
  return key;
}
