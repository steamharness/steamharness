import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const compiled = await build({ stdin: { contents: `
  export { resourceProjectDirectories } from './extensions/studio-workstation/src/project-catalog';
  export { bindProjectHistory } from './extensions/studio-workstation/src/project-history';
`, resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false });

const parseUri = value => {
  const url = new URL(value);
  return {
    scheme: url.protocol.slice(0, -1),
    authority: url.host,
    query: url.search.slice(1),
    fragment: url.hash.slice(1),
    fsPath: url.protocol === 'file:' ? fileURLToPath(url) : '',
    toString: () => value,
  };
};

test('resourceProjectDirectories includes recent folders and native history only when requested', async () => {
  const filesPath = path.resolve('/Users/demo/Desktop/files');
  const unicodePath = path.resolve('/Users/demo/Desktop/word 测试');
  const nativePath = path.resolve('/Users/demo/Desktop/plan');
  const filePath = path.resolve('/Users/demo/Desktop/readme.txt');
  const filesUri = pathToFileURL(filesPath).href;
  const unicodeUri = pathToFileURL(unicodePath).href;
  const nativeUri = pathToFileURL(nativePath).href;
  const fileUri = pathToFileURL(filePath).href;

  const directories = new Set([filesPath, unicodePath, nativePath]);
  const module = { exports: {} };
  const vscode = {
    FileType: { File: 1, Directory: 2 },
    Uri: { parse: parseUri, joinPath: (base, ...parts) => parseUri(pathToFileURL(path.join(base.fsPath, ...parts)).href) },
    commands: {
      executeCommand: async id => id === 'studio.internalSidebarHistory'
        ? [nativeUri, filesUri, fileUri, 'vscode-remote://remote/folder', `${nativeUri}?bad=1`]
        : undefined,
    },
    workspace: {
      fs: {
        stat: async uri => {
          if (directories.has(uri.fsPath)) return { type: 2 };
          if (uri.fsPath === filePath) return { type: 1 };
          throw new Error('ENOENT');
        },
        readFile: async () => { throw new Error('ENOENT'); },
      },
    },
  };
  runInNewContext(compiled.outputFiles[0].text, {
    exports: module.exports, module, require: name => name === 'vscode' ? vscode : require(name), TextDecoder, URL,
  });

  const { resourceProjectDirectories, bindProjectHistory } = module.exports;
  const context = { globalState: { get: () => undefined, update: async () => undefined } };
  bindProjectHistory(context, () => ({
    owner: 'local', runs: '', schedules: '',
    readHistory: () => ({
      recent: [
        { uri: filesUri, label: 'files', kind: 'folder', lastOpened: 2 },
        { uri: unicodeUri, label: 'word 测试', kind: 'folder', lastOpened: 1 },
        { uri: pathToFileURL(path.resolve('/Users/demo/missing')).href, label: 'missing', kind: 'folder', lastOpened: 1 },
        { uri: fileUri, label: 'readme.txt', kind: 'folder', lastOpened: 1 },
        { uri: pathToFileURL(path.resolve('/Users/demo/ws.code-workspace')).href, label: 'ws', kind: 'workspace', lastOpened: 1 },
      ],
      imported: [],
    }),
    updateHistory: () => false,
    readRemoteProjects: () => [],
    updateRemoteProjects: () => undefined,
    prepare: () => undefined,
    inbox: () => undefined,
  }));

  assert.deepEqual(Array.from(await resourceProjectDirectories(context, undefined, false)), [filesPath, unicodePath]);
  assert.deepEqual(Array.from(await resourceProjectDirectories(context, undefined, true)), [filesPath, unicodePath, nativePath]);
});
