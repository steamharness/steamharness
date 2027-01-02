import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { register } from 'tsx/esm/api';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

register();
const { compileLatex } = await import('../latex/latex-compiler.ts');
const { isLatexDocument } = await import('../latex/source.ts');
const assets = new URL('./', import.meta.resolve('glyphtex-engine/wasm'));
const asset = async name => {
  // Deliberately exercise the base distribution without the VSIX's TeX Live archives.
  if (name === 'texlive/index.json') return new TextEncoder().encode('[]').buffer;
  assert.match(name, /^(?:tectonic_wasm\.wasm|tectonic-bundle\.tar\.gz|packs\/(?:packs-index\.json|pack-[\w-]+\.tar\.gz))$/);
  return new Uint8Array(await readFile(new URL(name, assets))).buffer;
};

test('LaTeX documents use the compiler even without formulas; comments and math fragments do not', () => {
  assert.ok(isLatexDocument(String.raw`\documentclass[11pt]{article}`));
  assert.ok(isLatexDocument('\\begin {document}\nText only\\end{document}'));
  for (const input of ['% \\documentclass{article}\n$$x$$', String.raw`\begin{align}a&=b\end{align}`,
    String.raw`\frac{a}{b}`, String.raw`\\documentclass{article}`]) assert.equal(isLatexDocument(input), false);
});

test('offline XeTeX compiles real pages, macros, tables, TikZ, references and a locally resolved package', async () => {
  const fetched = [];
  const result = await compileLatex(String.raw`\documentclass{article}
\usepackage{amsmath,booktabs,tikz,fancyhdr}
\newcommand{\subject}{Cooling}
\begin{document}
\section{\subject}\label{model}Text outside mathematics.
\begin{equation}a^2+b^2=c^2\end{equation}
\begin{tikzpicture}\draw (0,0)--(1,1);\end{tikzpicture}
\newpage See section~\ref{model}.
\begin{tabular}{lr}\toprule Time & Value \\ \midrule Five & 70 \\ \bottomrule\end{tabular}
\end{document}`, name => { fetched.push(name); return asset(name); });
  assert.ok(result.pdf, JSON.stringify(result.error));
  assert.ok(fetched.includes('packs/pack-writing.tar.gz'));
  const loading = getDocument({ data: result.pdf });
  try {
    const pdf = await loading.promise;
    assert.equal(pdf.numPages, 2);
    const text = async n => (await (await pdf.getPage(n)).getTextContent()).items.map(item => item.str).join(' ');
    assert.match(await text(1), /Cooling.*Text outside mathematics/);
    assert.match(await text(2), /See section\s+1\..*Time.*Value.*Five.*70/);
  } finally { await loading.destroy(); }
});

test('reports TeX errors without replacing the preview with a partial PDF or reading host files', async () => {
  const broken = await compileLatex('\\documentclass{article}\n\\begin{document}\n\\badcommand\n\\end{document}', asset);
  assert.equal(broken.line, 3); assert.match(broken.error, /Undefined control sequence/); assert.equal(broken.pdf, undefined);
  const missing = await compileLatex(String.raw`\documentclass{article}\usepackage{not-a-real-package}\begin{document}Hello\end{document}`, asset);
  assert.match(missing.error, /not-a-real-package/);
  const external = await compileLatex(String.raw`\documentclass{article}\begin{document}\input{../private.tex}\end{document}`, asset);
  assert.ok(external.error); assert.equal(external.pdf, undefined);
});

test('TeX diagnostics retain the package location and the end of wrapped font errors', async () => {
  const result = await compileLatex(String.raw`\RequirePackage[T1]{fontenc}
\documentclass{IEEEtran}
\begin{document}Example\end{document}`, asset);
  assert.equal(result.file, 'IEEEtran.cls');
  assert.equal(result.line, 503);
  assert.match(result.error, /ecrm1000.*Metric \(TFM\) file or installed font not found\./);
  const font = await compileLatex(String.raw`\documentclass{article}
\usepackage{fontspec}\setmainfont{UnknownExampleFont.otf}
\begin{document}Example\end{document}`, asset);
  assert.match(font.error, /UnknownExampleFont.*cannot be found/);
});

test('XeTeX discovers an indirect dependency and uses only its indexed archive ID', async () => {
  // Minimal tar.xz fixtures. extra.sty requires indirect.sty, which defines the text of \hello.
  const archives = {
    'example-tools': '/Td6WFoAAATm1rRGAgAhARYAAAB0L+Wj4Cf/AKhdADoZS3MfrcwsLN179yRpUUhD+5cvNDx89s64L1/N3MKq5ZC4YXJ+zfEeMYunBdnrC1VybiNFuzMJp/0zgRWFL1vnMZ3jNgUfkIWyjoIE5WbMNHEuE1akNxzSleBK9mFkP+qkGxpPtCSKuHAmGwPHm0fNKm70W1ib0oh8YS3icKo29oUN34F2zDZl8oVEXGy4qdv1vRtHnVS5Z3YMpwlXx3QwSjqIso7pAADltA5iGXmQCgABxAGAUAAARDmp9bHEZ/sCAAAAAARZWg==',
    'example-other': '/Td6WFoAAATm1rRGAgAhARYAAAB0L+Wj4Cf/AJ1dADoZS3MfrcwsLN178baV3/OTbc/inIIZrtjoz6Ir7nu29ZqrlJ6O89K9dv4Nfjdz+soUyDTV4YTU1hgvYVzMqCrsQ3914OD1kw04hAqcRnOJokIRb3DYNEwJjcZeV/By1v4zo9BB08mKyZt5ZO7U6zlXSPxAfcizbERbrEU64CE8p/6gHMD5Bsyfw8izur6Xlq+s+aueakXps2Mk7AAAAAAA9FBVVxuHJhYAAbkBgFAAAFsnFUKxxGf7AgAAAAAEWVo=',
  };
  const { createHash } = await import('node:crypto');
  const packages = Object.entries(archives).map(([id, data], i) => {
    const bytes = Buffer.from(data, 'base64');
    return { id, files: [i ? 'indirect.sty' : 'extra.sty'], sha512: createHash('sha512').update(bytes).digest('hex'), size: bytes.length };
  });
  const requests = [];
  const local = async name => name === 'texlive/index.json' ? new TextEncoder().encode(JSON.stringify(packages)).buffer : asset(name);
  const result = await compileLatex(String.raw`\documentclass{article}
\usepackage{extra}
\begin{document}\hello\end{document}`, local, async id => {
    requests.push(id);
    return new Uint8Array(Buffer.from(archives[id], 'base64')).buffer;
  });
  assert.deepEqual(requests, ['example-tools', 'example-other']);
  assert.ok(result.pdf, result.error);
  const loading = getDocument({ data: result.pdf });
  try {
    const text = await (await (await loading.promise).getPage(1)).getTextContent();
    assert.match(text.items.map(item => item.str).join(' '), /Archive loaded/);
  } finally { await loading.destroy(); }
});
