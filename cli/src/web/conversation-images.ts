import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { marked } from 'marked';
import { decodeHTMLStrict } from 'entities';
import { OPENAI_IMAGE_MAX_BYTES, validateOpenAIImage } from '@steamharness/openai-responses/node-images';
import type { BotFileWorkspace } from 'steamharness/runtime-storage';
import { localImagePath } from './conversation-paths';
import type { ConversationMessage } from './workflow-types';

function mentionsImage(message: ConversationMessage, target: string): boolean {
  const texts = message.items?.length ? message.items.flatMap(item => !item.collapsed && typeof item.content === 'string'
    && (item.contentType === 'markdown' || item.contentType === undefined) ? [item.content] : []) : [message.content];
  return texts.some(text => {
    if (text.length > 512 * 1024 || !text.includes('![')) return false;
    let found = false;
    marked.walkTokens(marked.lexer(text, { breaks: true }), token => {
      if (token.type === 'image' && localImagePath(decodeHTMLStrict(token.href)) === target) found = true;
    });
    return found;
  });
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function readWorkspaceImage(root: string, target: string): Promise<Buffer | undefined> {
  const canonicalRoot = await realpath(root);
  const relative = path.relative(root, target);
  const file = path.join(canonicalRoot, relative);
  const resolved = await realpath(file);
  if (resolved !== file) {
    if (process.platform !== 'win32' || resolved.toLowerCase() !== file.toLowerCase()) return;
    // Windows realpath restores the on-disk casing. Verify each component so
    // an alternate spelling cannot also hide a symbolic link or junction.
    let component = canonicalRoot;
    for (const name of relative.split(path.sep)) {
      component = path.join(component, name);
      if ((await lstat(component)).isSymbolicLink()) return;
    }
  }
  const before = await lstat(file);
  if (!before.isFile() || before.nlink !== 1 || before.size > OPENAI_IMAGE_MAX_BYTES) return;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== before.ino || opened.dev !== before.dev || opened.size !== before.size || await realpath(file) !== resolved) return;
    const bytes = Buffer.alloc(opened.size);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead === bytes.length) return bytes;
  } finally { await handle.close(); }
}

/** The browser selects an image in an existing answer, never an arbitrary host file. */
export async function readConversationImage(message: ConversationMessage, target: string, scope: {
  projectDir: string; workdir?: string; storageDir: string; projectData: string; files?: BotFileWorkspace;
}) {
  if (message.role !== 'assistant' || !path.isAbsolute(target) || !mentionsImage(message, target)) return;
  const file = path.resolve(target);
  let bytes: Buffer | undefined;
  if (inside(scope.storageDir, file)) {
    // The default working directory also contains other entries, instances and histories.
    const relative = path.relative(scope.projectData, file);
    if (!scope.workdir && inside(scope.projectData, file) && !/^(entries|instances|workspaces)(?:[\\/]|$)/i.test(relative)) {
      bytes = await readWorkspaceImage(scope.projectData, file);
    } else if (scope.files) {
      const { root } = await scope.files.list(undefined, 0, 1);
      if (inside(root, file)) bytes = await scope.files.readSnapshot(path.relative(root, file).split(path.sep).join('/'), OPENAI_IMAGE_MAX_BYTES);
    }
  } else {
    const root = scope.workdir ?? scope.projectDir;
    if (inside(root, file)) bytes = await readWorkspaceImage(root, file);
  }
  if (!bytes) return;
  return { bytes, mime: validateOpenAIImage(bytes) };
}
