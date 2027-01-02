import { copyFile, cp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { ROOT } from './distribution.mjs';
import { copyPdfAssets } from './document-preview.mjs';
import { packagePreview } from './package-preview.mjs';
import catalog from '../extensions/professional-preview/catalog.json' with { type: 'json' };
import metadata from '../extensions/professional-preview/package.json' with { type: 'json' };

const source = path.join(ROOT, 'extensions/professional-preview');
const dependencies = path.join(source, 'node_modules');
const require = createRequire(path.join(source, 'package.json'));
const licenses = {
  latex: ['glyphtex-engine', 'katex'],
  visio: ['ooxml-core', 'ooxml-ui', '@xmldom/xmldom', 'fflate', 'jpeg-js', 'xpath', '@lit/reactive-element', 'lit-html', 'lit-element', 'lit'],
  matlab: ['mat-for-js', 'pako', '@shikijs/langs', 'fflate', '@xmldom/xmldom'],
  cad: ['dxf-parser', 'three'],
};
const requested = process.argv[2];
if (requested && !Object.hasOwn(catalog, requested)) throw new Error(`Unknown preview: ${requested}`);
for (const [id, entry] of Object.entries(catalog)) {
  if (requested && requested !== id) continue;
  const matlab = id === 'matlab', latex = id === 'latex';
  const manifest = {
    name: `${id}-preview`, publisher: 'steamharness', version: entry.version ?? metadata.version,
    displayName: '%displayName%', description: '%description%',
    license: matlab ? 'GPL-3.0-or-later' : 'MIT', files: ['dist/**', 'package.nls*.json', 'LICENSE'],
    repository: { type: 'git', url: 'https://github.com/steamharness/steamharness.git' },
    engines: { vscode: '^1.100.0' }, categories: ['Other'], main: './dist/extension.js', browser: './dist/extension.js',
    extensionKind: ['workspace'], capabilities: { untrustedWorkspaces: { supported: true }, virtualWorkspaces: { supported: true } },
    contributes: { customEditors: [{ viewType: `steamharness.${id}Preview`, displayName: '%editor%', priority: 'default',
      selector: entry.formats.map(format => ({ filenamePattern: `*.${format}` })) }] },
  };
  if (latex) {
    manifest.contributes.configuration = {
      title: '%editor%', properties: {
        'steamharness.latexPreview.downloadPackages': { type: 'boolean', default: true, scope: 'application', description: '%downloadPackages%' },
      },
    };
    const [editor] = manifest.contributes.customEditors;
    const open = `${editor.viewType}.open`, refresh = `${editor.viewType}.refresh`;
    const tex = 'resourceExtname =~ /\\.(tex|latex)$/i';
    const active = `activeCustomEditorId == ${editor.viewType}`;
    const source = `${tex} && activeCustomEditorId != ${editor.viewType}`;
    manifest.contributes.commands = [
      { command: open, title: '%open%', icon: '$(open-preview)' },
      { command: refresh, title: '%refresh%', icon: '$(refresh)' },
    ];
    manifest.contributes.menus = {
      'explorer/context': [{ command: open, when: `!explorerResourceIsFolder && ${tex}`, group: 'navigation@2' }],
      'editor/title': [{ command: open, when: source, group: 'navigation@1' }, { command: refresh, when: active, group: 'navigation@1' }],
      commandPalette: [{ command: open, when: source }, { command: refresh, when: active }],
    };
  } else if (matlab) {
    manifest.activationEvents = ['onLanguage:objective-c', 'onLanguage:matlab'];
    const command = 'steamharness.matlabPreview.runFile';
    const when = 'editorLangId == matlab && resourceExtname =~ /\\.m$/i && !isWeb && isWorkspaceTrusted';
    manifest.contributes.commands = [{ command, title: '%runFile%', icon: '$(play)', enablement: when }];
    manifest.contributes.menus = {
      'editor/title': [{ command, when: `${when} && !steamharness.matlabPreview.official`, group: 'navigation' }],
      commandPalette: [{ command, when }],
    };
    manifest.contributes.languages = [{ id: 'matlab', aliases: ['MATLAB', 'matlab'] }];
    manifest.contributes.grammars = [{ language: 'matlab', scopeName: 'source.matlab', path: './dist/matlab.tmLanguage.json' }];
  }
  const labels = {
    '': { displayName: `SteamHarness ${entry.label}`, description: entry.description, editor: entry.label },
    '.zh-cn': { displayName: `SteamHarness ${entry.zh}`, description: entry.descriptionZh, editor: entry.zh },
  };
  if (latex) {
    labels[''].downloadPackages = 'In trusted workspaces, download and cache missing packages from TeX Live mirrors. Requests contain only the package name, never document text or paths.';
    labels['.zh-cn'].downloadPackages = '在受信任的工作区，从 TeX Live 镜像下载并缓存缺少的宏包。请求只包含包名，不发送文档内容或路径。';
    Object.assign(labels[''], { open: 'Open LaTeX Preview', refresh: 'Refresh LaTeX Preview' });
    Object.assign(labels['.zh-cn'], { open: '打开 LaTeX 预览', refresh: '刷新 LaTeX 预览' });
  } else if (matlab) {
    labels[''].runFile = 'MATLAB: Run Current File with MathWorks';
    labels['.zh-cn'].runFile = 'MATLAB: 使用 MathWorks 运行当前文件';
  }
  await packagePreview({ source, manifest, labels, main: `${id}/main.ts`, worker: latex ? 'latex/latex-worker.ts' : `${id}/parser.ts`,
    host: matlab || latex ? `${id}/extension.ts` : 'extension.ts', prepare: async ({ cwd, dist, licenses: directory, notice }) => {
      for (const dep of licenses[id]) await notice(path.join(dependencies, dep, 'LICENSE'), `${dep.replace('/', '-')}.txt`);
      if (latex) {
        const output = path.join(dist, 'document-preview');
        const { buildTexLive } = await import('../extensions/professional-preview/latex/build-texlive.mjs');
        await copyPdfAssets(output);
        await cp(path.dirname(require.resolve('glyphtex-engine/wasm')), path.join(output, 'tex'), { recursive: true });
        await buildTexLive(path.join(output, 'tex/texlive'), path.join(directory, 'texlive'));
        const mit = await readFile(path.join(ROOT, '../LICENSE'), 'utf8');
        await writeFile(path.join(directory, 'xz-decompress.txt'), mit.replace('2026 SteamHarness', 'Tim Perry, Steven Sanderson and Igalia, S.L.'));
        await notice('node_modules/pdfjs-dist/LICENSE', 'pdfjs-dist.txt');
        await notice('docs/document-preview-licenses.md', 'README.md');
      } else if (id === 'visio') {
        for (const dep of ['ooxml-core', 'ooxml-ui']) await notice(path.join(dependencies, dep, 'NOTICE'), `${dep}-NOTICE.txt`);
        await notice(path.join(dependencies, 'ooxml-core/THIRD-PARTY-LICENSES'), 'ooxml-dependencies.txt');
        await notice(path.join(dependencies, 'jszip/LICENSE.markdown'), 'jszip.txt');
      } else if (id === 'cad') {
        await notice(path.join(dependencies, 'loglevel/LICENSE-MIT'), 'loglevel.txt');
        // @aspicio/core's npm package omits its upstream MIT notice.
        const mit = await readFile(path.join(ROOT, '../LICENSE'), 'utf8');
        await writeFile(path.join(directory, 'aspicio.txt'), mit.replace('2026 SteamHarness', '2026 Dmitri Kochelorov'));
      } else {
        const [grammar] = (await import(pathToFileURL(require.resolve('@shikijs/langs/matlab')))).default;
        await writeFile(path.join(dist, 'matlab.tmLanguage.json'), JSON.stringify(grammar));
        await notice('node_modules/chart.js/LICENSE.md', 'chart-js.txt');
        await notice('node_modules/@kurkle/color/LICENSE.md', 'kurkle-color.txt');
        await notice('../LICENSE', 'steamharness.txt');
        await copyFile(path.join(dependencies, 'mat-for-js/LICENSE'), path.join(cwd, 'LICENSE'));
      }
    } });
}
