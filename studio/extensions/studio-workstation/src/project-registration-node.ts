import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyEdits, modify } from 'jsonc-parser/lib/esm/main.js';
import { readProjectCardMetadata } from '@steamharness/project-card-metadata';
import { readProjectInfo } from '@steamharness/project-info';
import { readProjectDeclarationFromDirectory } from '@steamharness/project-manifest/node';
import { sqliteFilename } from '@steamharness/project-manifest/filesystem';
import { PROJECT_UUID_PATTERN } from '@steamharness/project-manifest';
import { ProjectServerClient } from './steamharness-server-projects';
import { allocateServerProjectId, projectIdNotWritten } from './steamharness-server-projects-node';
import type { Connection } from './workflow-auth-client';
import { t } from './localization';

/** Only an explicitly confirmed request reaches here. Serialize allocation as well as the local edit across windows. */
export async function registerSourceProjectId(directory: string, source: string, groupId: string | undefined, connection: Connection,
  signal: AbortSignal, assertCurrent: () => void, mode: 'register' | 'independent' = 'register'): Promise<string> {
  const root = await realpath(directory), file = path.join(root, 'steamharness.json');
  const current = async () => {
    signal.throwIfAborted(); assertCurrent();
    const stat = await lstat(file);
    if (!stat.isFile() || await readFile(file, 'utf8') !== source) throw new Error(t('The project manifest changed. Check the project ID again.'));
    return stat;
  };
  const manifest = JSON.parse(source);
  if (manifest.distribution || manifest.builtinRelease || await lstat(path.join(root, 'steamharness.release.json')).then(() => true, error => {
    if (error.code === 'ENOENT') return false; throw error;
  })) throw new Error(t('Request the project ID in the source project, not in a release.'));
  const lockDir = path.join(tmpdir(), 'steamharness-project-identity');
  await mkdir(lockDir, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex');
  const lock = new DatabaseSync(sqliteFilename(path.join(lockDir, `${key}.sqlite`)), { timeout: 0 });
  try {
    try { lock.exec('BEGIN EXCLUSIVE'); } catch (error) {
      if ([5, 6].includes((error as { errcode: number }).errcode)) throw new Error(t('Another window is updating this project ID. Check again when it finishes.'));
      throw error;
    }
    await current();
    const declaration = await readProjectDeclarationFromDirectory(root);
    // An independent copy creates a new record from local metadata. It never reads or modifies the original server project.
    if (mode === 'register' && typeof manifest.id === 'string' && PROJECT_UUID_PATTERN.test(manifest.id)) {
      const existing = await new ProjectServerClient(connection).registration(manifest.id, signal);
      if (existing.state !== 'unregistered') throw new Error(t('This project ID is already registered on this server.'));
    }
    const entry = declaration.entries.find(entry => entry.entryId === declaration.defaultEntry)!;
    await current();
    const id = await allocateServerProjectId({ connection, signal, assertCurrent, groupId, project: { name: declaration.name,
      entries: declaration.entries, defaultEntry: declaration.defaultEntry, projectCard: readProjectCardMetadata(manifest, entry.type), projectInfo: readProjectInfo(manifest) } });
    if (id.toLowerCase() === String(manifest.id).toLowerCase()) throw new Error(t('The server returned an invalid response.'));
    const temporary = path.join(root, `.steamharness-identity-${randomUUID()}.tmp`);
    try {
      const stat = await current();
      const indent = /\n([\t ]+)\S/.exec(source)?.[1] ?? '  ';
      const content = applyEdits(source, modify(source, ['id'], id, { formattingOptions: {
        insertSpaces: !indent.includes('\t'), tabSize: indent.length, eol: source.includes('\r\n') ? '\r\n' : '\n',
      } }));
      await writeFile(temporary, content, { flag: 'wx', mode: stat.mode & 0o777 });
      await current(); signal.throwIfAborted(); assertCurrent();
      await rename(temporary, file);
      return id;
    } catch {
      throw projectIdNotWritten(connection.serverUrl, id);
    } finally { await rm(temporary, { force: true }); }
  } finally { lock.close(); }
}
