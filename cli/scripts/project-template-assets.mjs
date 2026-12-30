import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

export async function readProjectTemplateAssets(source) {
  const directory = await realpath(path.join(source, 'project-templates'));
  const templates = JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8'));
  const assets = {};

  for (const template of templates) {
    for (const filename of template.files) {
      const asset = template.sources?.[filename] ?? `${template.id}/${filename}`;
      if (Object.hasOwn(assets, asset)) continue;
      try {
        const filename = await realpath(path.resolve(directory, asset));
        if (!filename.startsWith(directory + path.sep)) throw new Error(`Invalid project template asset: ${asset}`);
        assets[asset] = await readFile(filename, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        throw new Error(`Missing project template asset: ${asset}`, { cause: error });
      }
    }
    if (template.id === 'kanban-shadcn') {
      // Build with the workspace's pinned frontend dependencies, then ship the
      // result with the template so creation itself stays offline.
      const { buildBoard } = await import('../src/project-templates/kanban-shadcn/build.mjs');
      const { output } = await buildBoard({ write: false });
      const artifactDirectory = path.posix.dirname(template.entryFile);
      for (const file of output) {
        const filename = `${artifactDirectory}/${file.fileName}`;
        const content = file.type === 'chunk' ? file.code : file.source;
        if (typeof content !== 'string') throw new Error(`Non-text Kanban template asset: ${filename}`);
        assets[`${template.id}/${filename}`] = content;
        template.files.push(filename);
      }
      if (!template.files.includes(template.entryFile)) throw new Error(`Missing built template entry: ${template.entryFile}`);
    }
  }

  return { ...assets, 'catalog.json': JSON.stringify(templates) };
}
