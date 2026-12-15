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
