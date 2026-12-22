import { constants } from 'node:fs';
import { platform } from 'node:os';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isProjectEntryId, PROJECT_RELEASE_FILE, PROJECT_UUID_PATTERN } from '@steamharness/project-manifest';
import { localEntryDirectory, localProjectDirectory, readProjectDeclarationFromDirectory } from '@steamharness/project-manifest/node';
import type { BotStorageScope } from '../../../../cli/src/web/bot-management-storage';
import type { ManagedUsageTarget } from './project-usage-types';
import type { ProjectKind } from './workflow-types';

export interface BotStorageTarget {
  storage: BotStorageScope;
  name: string;
  instance: boolean;
  supportsSettings(): Promise<boolean>;
  recheck(): Promise<boolean>;
}

export interface TargetInput { uri: string; projectId?: string; entryId?: string }
export interface TargetOptions {
  assistantId: string;
  isBuiltinProjectDirectory(directory: string): boolean;
  localAssistantDirectory(): Promise<string>;
  resolveManaged?(uri: string): PromiseLike<ManagedUsageTarget | undefined>;
  trusted(directory: string): PromiseLike<boolean>;
}

async function releaseStamp(directory: string): Promise<string | undefined> {
  try {
    const file = await lstat(path.join(directory, PROJECT_RELEASE_FILE), { bigint: true });
    if (!file.isFile()) throw new Error('Invalid project release manifest.');
    return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function readBinding(input: TargetInput, options: TargetOptions, kind: ProjectKind = 'bot') {
  const { uri, projectId, entryId } = input;
  // An unregistered source has an empty declared ID. The filesystem reader supplies its local identity.
  if (uri.length > 16_384 || entryId !== undefined && !isProjectEntryId(entryId)
    || projectId !== undefined && projectId !== '' && !PROJECT_UUID_PATTERN.test(projectId)) return;
  const resource = new URL(uri);
  if (resource.protocol !== 'file:' || resource.host || resource.search || resource.hash) return;
  const filename = fileURLToPath(resource);
  // A board folder can itself be named *.code-workspace. Managed Bots use the workspace registry.
  const workspaceFile = filename.toLowerCase().endsWith('.code-workspace') && (kind !== 'kanban' || !(await lstat(filename)).isDirectory());
  if (workspaceFile && kind !== 'bot') return;
  const managed = workspaceFile ? await options.resolveManaged?.(uri) : undefined;
  if ((workspaceFile && !managed) || (managed && entryId !== undefined && entryId !== managed.entryId)) return;
  const directory = managed && await realpath(managed.directory);
  if (directory && managed && path.relative(directory, managed.directory)) return;
  if (directory && !await options.trusted(directory)) return 'untrusted' as const;
  const source = managed ? managed.projectDirectory ?? await options.localAssistantDirectory() : filename;
  const canonical = await realpath(source);
  const builtin = options.isBuiltinProjectDirectory(source) && options.isBuiltinProjectDirectory(canonical);
  if (!builtin && !await options.trusted(canonical)) return 'untrusted' as const;
  const manifest = await readProjectDeclarationFromDirectory(canonical);
  const entry = manifest.entries.find(item => item.entryId === (managed?.entryId ?? entryId ?? manifest.defaultEntry));
  if (!entry || entry.type !== kind || (entry.webApp && kind !== 'kanban') || (projectId && manifest.projectId !== projectId.toLowerCase())
    || (managed && (managed.projectId !== manifest.projectId || manifest.defaultEntry !== entry.entryId || entry.folderContext !== true))) return;

  return { canonical, directory, instanceId: managed?.instanceId, name: managed?.name ?? entry.name,
    bot: { projectId: manifest.projectId, entryId: entry.entryId }, assistant: !managed && builtin && manifest.projectId === options.assistantId,
    release: await releaseStamp(canonical) };
}

async function supportsBotSettings(directory: string): Promise<boolean> {
  const results = await Promise.allSettled(['steamharness', '@steamharness/cli'].map(async name => {
    const file = await open(path.join(directory, 'node_modules', name, 'package.json'), constants.O_RDONLY | (platform() === 'win32' ? 0 : constants.O_NONBLOCK));
    try {
      const info = await file.stat();
      if (!info.isFile() || !info.size || info.size > 256 * 1024) return false;
      const buffer = Buffer.alloc(info.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== info.size) return false;
      const manifest = JSON.parse(buffer.toString('utf8', 0, length));
      return manifest.name === name && manifest.steamharnessBotSettingsVersion === 1;
    } finally { await file.close(); }
  }));
  return results.every(result => result.status === 'fulfilled' && result.value);
}

export async function resolveBotStorageTarget(input: TargetInput, options: TargetOptions & { storage: string; signal?: AbortSignal }): Promise<BotStorageTarget | 'untrusted' | undefined> {
  const binding = await readBinding(input, options);
  if (!binding || binding === 'untrusted') return binding;
  const { canonical, directory, instanceId, bot, assistant, release, name } = binding;
  const root = options.storage;
  const location = localEntryDirectory(root, bot.projectId, bot.entryId, instanceId ? { instanceId } : undefined);
  const workdir = localProjectDirectory(root, bot.projectId);
  const directories = directory ? { kind: 'folder-context' as const, primary: directory, roots: [directory] }
    : assistant ? { kind: 'workspace-roots' as const, primary: workdir, roots: [workdir] } : undefined;
  return { storage: { root, runtimeDirectory: path.join(location, 'runtime'), bot, directories }, name, instance: instanceId !== undefined,
    supportsSettings: () => supportsBotSettings(canonical),
    async recheck() {
      const current = await readBinding(input, options).catch(() => undefined);
      // Recheck identity and trust without hashing every release file for each operation.
      return !!current && current !== 'untrusted' && current.canonical === canonical && current.directory === directory
        && current.instanceId === instanceId && current.bot.projectId === bot.projectId && current.bot.entryId === bot.entryId
        && current.assistant === assistant && current.release === release;
    },
  };
}
