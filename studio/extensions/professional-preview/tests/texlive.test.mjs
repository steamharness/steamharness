import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { register } from 'tsx/esm/api';

register();
const { packageIndex } = await import('../latex/build-texlive.mjs');
const { missingPackages, texProviders } = await import('../latex/latex-compiler.ts');
const { bundledHints } = await import('../latex/source.ts');
const { fetchArchive, maxArchiveBytes, mirrors } = await import('../latex/texlive.ts');

const bytes = new Uint8Array([11, 22, 33]);
const archive = { size: bytes.length, sha512: createHash('sha512').update(bytes).digest('hex') };

test('indexes XeTeX runtime files and registered font maps, excluding docs, source, installers and development formats', () => {
  const block = `category Package
containersize ${archive.size}
containerchecksum ${archive.sha512}
execute addMap example.map
execute addMixedMap mixed.map
execute AddFormat name=arbitrary
docfiles size=2
 RELOC/doc/latex/example/demo.tex
runfiles size=7
 RELOC/tex/latex/example/other-name.sty
 RELOC/tex/latex-dev/example/older.sty
 RELOC/scripts/example/do-not-run.sh
 texmf-dist/fonts/tfm/public/example/example.tfm
 RELOC/fonts/map/dvips/example/example.map
 RELOC/fonts/map/dvips/example/mixed.map
 RELOC/fonts/opentype/public/example/Example-Regular.otf
 RELOC/tex/generic/example/tikzlibraryexample.code.tex
 RELOC/tex/xelatex/example/Example.cls`;
  const entries = packageIndex(new Map([['example', block], ['../other', block], ['bundle', block.replace('Package', 'Collection')]]));
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].maps, ['example.map', 'mixed.map']);
  assert.deepEqual(entries[0].files, ['other-name.sty', 'example.tfm', 'example.map', 'mixed.map', 'Example-Regular.otf',
    'tikzlibraryexample.code.tex', 'Example.cls']);
  assert.throws(() => packageIndex(new Map([['broken', block.replace(archive.sha512, 'bad')]])), /metadata/);
});

test('resolves actual dependencies before probes and never looks up supplied paths or installed packages again', () => {
  const pkg = { id: 'tools', files: ['demo.sty', 'demo.cls'] };
  const fonts = { id: 'fonts', files: ['test.tfm', 'test.fd'] };
  const extra = { id: 'cm-super', files: ['sfrm1000.pfb'] };
  const providers = texProviders([pkg, fonts, extra]);
  const resolve = (missing, error, installed = []) => missingPackages(providers, missing, error, new Set(installed));
  assert.deepEqual(resolve(['demo.sty', 'test.fd'], "LaTeX Error: File \`demo.sty' not found."), [pkg]);
  assert.deepEqual(resolve(['demo.sty', 'test.fd'], "LaTeX Error: File \`private.sty' not found."), []);
  assert.deepEqual(resolve(['demo.sty', 'test.fd'], 'Undefined control sequence.'), []);
  assert.deepEqual(resolve(['test.tfm', 'test.fd'], 'Font shape not loadable'), [fonts]);
  assert.deepEqual(resolve(['ecrm1000.pfb'], 'xdvipdfmx failed: font missing'), [extra]);
  assert.deepEqual(resolve(['../demo.sty', '/demo.cls', 'https://example.org/demo.sty'], 'File not found'), []);
  assert.deepEqual(resolve(['demo.sty'], 'File not found', [pkg.id]), []);
  assert.deepEqual(bundledHints(String.raw`% \usepackage{ignore}
\documentclass[11pt]{article}
\RequirePackage[T1]{fontenc}
\usepackage{one, two}
\begin{document}\usepackage{not-a-hint}`), ['article.cls', 'fontenc.sty', 'one.sty', 'two.sty']);
});

test('rejects corrupt, truncated and oversized responses, falls back to the next pinned mirror, and respects cancellation', async t => {
  const urls = [], signal = new AbortController().signal;
  const responses = [[11, 22, 34], bytes, [11, 22], [11, 22, 33, 44]];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url);
    return new Response(Uint8Array.from(responses.shift()));
  });
  const name = 'archive/example.tar.xz';
  assert.deepEqual(await fetchArchive(name, archive, signal), bytes);
  assert.deepEqual(urls, mirrors.map(url => url + name));
  await assert.rejects(fetchArchive(name, archive, signal), /verified archive/);
  await assert.rejects(fetchArchive('archive/../../foo.tar.xz', archive, signal), RangeError);
  await assert.rejects(fetchArchive(name, { ...archive, size: maxArchiveBytes + 1 }, signal), RangeError);
  await assert.rejects(fetchArchive(name, archive, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(urls.length, 4);
});
