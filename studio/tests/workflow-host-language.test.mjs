import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildStudioNode as build } from '../scripts/node-extension-build.mjs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

const compiled = await build({ entryPoints: ['extensions/studio-workstation/src/workflow-runtime-node.ts'],
  bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false });
const require = createRequire(import.meta.url);

for (const [language, expected] of [['en', 'English project'], ['zh-cn', 'Chinese project'], ['fr', 'English project']]) {
  test(`${language} host inspection and startup agree despite a Chinese system locale`, async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'studio-host-language-'));
    let runtime, session;
    t.after(async () => {
      try {
        await session?.close();
        await session?.closed;
      } finally {
        runtime?.dispose();
        await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    });
    await writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify({ id: 'locale-project', name: 'Default project',
      version: "0.1.0",  projectInfo: { localizedNames: { en: 'English project', 'zh-CN': 'Chinese project' } }  }));
    const cli = path.join(directory, 'node_modules/@steamharness/cli');
    await mkdir(path.join(cli, 'dist'), { recursive: true });
    await writeProjectFixture(path.join(cli, 'package.json'), JSON.stringify({ name: '@steamharness/cli', version: '1.0.0',
      type: 'module', bin: { 'steamharness': 'dist/index.js' } }));
    await writeFile(path.join(cli, 'dist/index.js'), `
      import { readFileSync } from 'node:fs';
      import { createServer } from 'node:http';
      import { createInterface } from 'node:readline';
      const args = process.argv.slice(2), index = args.indexOf('--locale');
      const locale = index < 0 ? process.env.STEAMHARNESS_LOCALE : args[index + 1];
      const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
      const project = { id: manifest.id, name: manifest.projectInfo.localizedNames[locale] ?? manifest.name,
        folderPath: process.cwd(), projectType: 'bot',entryId:'main',defaultEntry:'main',entries:[{entryId:'main',name:'Main',type:'bot',root:'.',entry:'index.ts'}], fields: [], entrypoints: [] };
      if (args.includes('--inspect')) { console.log(JSON.stringify({ projects: [project], errors: [] })); }
      else {
        const input = createInterface({ input: process.stdin });
        const server = createServer();
        input.on('line', line => {
          if (JSON.parse(line).type === 'configure') {
            server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ type: 'ready', protocolVersion: 1,
              localStorageVersion:2,hostProtocolVersion: 1, accountProtocolVersion: 1, entriesProtocolVersion:1,
              url: 'http://127.0.0.1:' + server.address().port + '/entries/main/#session=' + 'a'.repeat(64), project,
              runtime: { harnessVersion: 'fixture', harnessPath: process.cwd() } })));
          }
        });
        input.on('close', () => { process.stdin.pause(); server.close(); });
      }
    `);
    const vscode = { env: { language }, workspace: { onDidChangeConfiguration: () => ({ dispose() {} }), isTrusted: true, getConfiguration: () => ({ get: () => '', inspect: () => ({ defaultValue: 'auto' }) }) },
      window: { activeColorTheme: { kind: 1 } }, ColorThemeKind: { Light: 1, HighContrastLight: 4 } };
    const module = { exports: {} };
    runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports,
      require: name => name === 'vscode' ? vscode : require(name),
      process: { ...process, env: { ...process.env, LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8', STEAMHARNESS_LOCALE: 'zh-CN' } },
      structuredClone, AbortController, AbortSignal, URL, setTimeout, clearTimeout, queueMicrotask,
    });
    runtime = module.exports.createProjectRuntime({ extensionUri: { fsPath: directory }, globalStorageUri: { fsPath: path.join(directory, 'storage') } },
      { getConnection: () => undefined, getUserAgentModelAttributes: () => undefined, onDidChange: () => ({ dispose() {} }) });
    const inspection = await runtime.inspect([directory]);
    assert.deepEqual(Array.from(inspection.errors), []);
    assert.equal(inspection.projects[0].name, expected);
    session = await runtime.start(inspection.projects[0], 'editor');
    assert.equal(session.ready.project.name, expected);
  });
}
