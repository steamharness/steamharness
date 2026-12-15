import { parsePackIndex, resolveMissing, TexEngine, unpackTarGz, type PackDefinition } from 'glyphtex-engine';
import { DOCUMENT_PREVIEW_LIMIT } from '../../studio-workstation/src/document-preview-types';

export type LatexResult = { pdf: Uint8Array; missingGlyph?: string } | { error: string; line?: number } | { tooLarge: true };

/** The virtual filesystem contains only the bundled TeX distribution and this document. */
export async function compileLatex(source: string, asset: (name: string) => Promise<ArrayBuffer>): Promise<LatexResult> {
  const [engine, files, indexBytes] = await Promise.all([
    asset('tectonic_wasm.wasm').then(bytes => TexEngine.load(bytes)),
    asset('tectonic-bundle.tar.gz').then(bytes => unpackTarGz(new Uint8Array(bytes))),
    asset('packs/packs-index.json'),
  ]);
  const index = parsePackIndex(JSON.parse(new TextDecoder().decode(indexBytes)));
  engine.addFiles(files);
  engine.addFile('main.tex', source);
  const installed: PackDefinition[] = [];
  for (;;) {
    const result = engine.compile({ entry: 'main.tex', shellEscape: false, haltOnError: true, maxPasses: 5 });
    if (result.status === 'failed' || result.status === 'errors') {
      // Only the local manifest may choose asset URLs. Never fetch a document-supplied filename.
      const { packs } = resolveMissing(index, result.missingFiles, installed);
      if (packs.length) {
        for (const pack of packs) {
          engine.addFiles(await unpackTarGz(new Uint8Array(await asset(`packs/pack-${pack.id}.tar.gz`))));
          installed.push(pack);
        }
        engine.clearOutputs(); continue;
      }
      const diagnostic = result.diagnostics.find(item => item.severity === 'error');
      return { error: (diagnostic?.message || result.message || '').slice(0, 1000), line: diagnostic?.line ?? undefined };
    }
    if (result.outputs.some(output => output.kind === 'pdf' && output.size > DOCUMENT_PREVIEW_LIMIT)) return { tooLarge: true };
    const pdf = engine.pdf();
    if (!pdf?.length) return { error: '' };
    // XeTeX can report success even if a selected font silently dropped characters.
    const missingGlyph = engine.log()?.match(/Missing character: There is no .+? \((U\+[A-Fa-f\d]+)\)/u)?.[1];
    return { pdf, missingGlyph };
  }
}
