import { parsePackIndex, resolveMissing, TexEngine, unpackTarGz, type CompileResult, type PackDefinition } from 'glyphtex-engine';
import { DOCUMENT_PREVIEW_LIMIT } from '../../studio-workstation/src/document-preview-types';
import { maxPackageBytes, maxPackages, verified, type TexPackage } from './texlive';
import { bundledHints } from './source';
import { unpack } from './unpack';

export type LatexResult = { pdf: Uint8Array; missingGlyph?: string } | { error: string; line?: number; file?: string }
  | { tooLarge: true } | { packageLimit: true };
type Asset = (name: string) => Promise<ArrayBuffer>;

function diagnostic(result: CompileResult, log: string) {
  const first = result.diagnostics.find(item => item.severity === 'error');
  const message = first?.message || result.message || '';
  // TeX hard-wraps at 79 columns, sometimes in the middle of a word. The diagnostic
  // parser also leaves out the continuation in e.g. a fontspec error.
  const block = log.match(/^! ([^\n]*(?:\n(?!\n|<|l\.\d|! |See |Type |\s)[^\n]+)*)/m)?.[1];
  const detail = block?.startsWith(message) ? block.replace(/\n\(\w+\)\s*/g, ' ').replace(/\n/g, '') : message;
  const file = first?.file?.replace(/^\.\//, '');
  return { error: detail.slice(0, 1000), line: first?.line ?? undefined, file: file && file !== 'main.tex' && file !== 'main' ? file : undefined };
}

export function texProviders(packages: TexPackage[]) {
  const providers = new Map<string, TexPackage>();
  for (const pkg of packages) {
    for (const name of pkg.files) providers.set(name, pkg);
  }
  // EC/TC metrics and their CM-Super Type 1 outlines live in different packages.
  // xdvipdfmx looks for ecrm1000.pfb until the map for sfrm1000.pfb is installed.
  for (const name of packages.find(pkg => pkg.id === 'cm-super')?.files ?? []) {
    if (/^sf\w+\.pfb$/.test(name)) {
      for (const prefix of ['ec', 'tc']) providers.set(prefix + name.slice(2), providers.get(name)!);
    }
  }
  return providers;
}

export function missingPackages(providers: Map<string, TexPackage>, missing: string[], error: string, installed: Set<string>) {
  // missingFiles also contains optional probes. A specific error takes precedence and
  // unrelated syntax errors should never cause a remote package request.
  const file = error.match(/File [`'"]([^`'"]+)['"] not found/i)?.[1];
  const candidates = new Set<TexPackage>();
  for (const name of missing) {
    const pkg = providers.get(name);
    if (!pkg || installed.has(pkg.id) || /[/\\]/.test(name)) continue;
    if (file && name !== file && name !== file + '.tex') continue;
    if (!file && !error.includes(name)) {
      if (/\.(?:tfm|otf|ttf|pfb|pfa|vf|enc|fd|map|tec|cmap)$/i.test(name)) {
        if (!/font|xdvipdfmx|metric|encoding/i.test(error)) continue;
      } else if (!/not found|cannot find|could not find|did not find|can't find|cannot open|failed to open/i.test(error)) continue;
    }
    candidates.add(pkg);
  }
  const local = [...candidates].filter(pkg => pkg.bundled);
  return local.length ? local : [...candidates];
}

// A halted XeTeX pass leaves native allocations behind even after clearOutputs().
// Reuse the compiled module and input files, but release each failed WASM instance.
async function typeset(module: WebAssembly.Module, files: Map<string, Uint8Array>): Promise<LatexResult & { missing?: string[] }> {
  const engine = await TexEngine.load(module);
  engine.addFiles(files);
  const result = engine.compile({ entry: 'main.tex', shellEscape: false, haltOnError: true, maxPasses: 5 });
  const log = engine.log() ?? '';
  if (result.status === 'failed' || result.status === 'errors') {
    return { ...diagnostic(result, log), missing: result.missingFiles };
  }
  if (result.outputs.some(output => output.kind === 'pdf' && output.size > DOCUMENT_PREVIEW_LIMIT)) return { tooLarge: true };
  const pdf = engine.pdf();
  if (!pdf?.length) return { error: '' };
  const missingGlyph = log.match(/Missing character: There is no .+? \((U\+[A-Fa-f\d]+)\)/u)?.[1];
  return { pdf, missingGlyph };
}

/** The virtual filesystem contains only verified distribution files and this document. */
export async function compileLatex(source: string, asset: Asset, download?: Asset): Promise<LatexResult> {
  const [module, files, indexBytes] = await Promise.all([
    asset('tectonic_wasm.wasm').then(bytes => WebAssembly.compile(bytes)),
    asset('tectonic-bundle.tar.gz').then(bytes => unpackTarGz(new Uint8Array(bytes))),
    asset('packs/packs-index.json'),
  ]);
  const decoder = new TextDecoder(), encoder = new TextEncoder();
  const index = parsePackIndex(JSON.parse(decoder.decode(indexBytes)));
  // The format includes Latin Modern metrics. Its Type 1 outlines are only requested
  // by the PDF backend after all XeTeX passes, which would repeat the entire build.
  if (index.packs.some(pack => pack.id === 'fonts-latinmodern')) index.provides['fontenc.sty'] = 'fonts-latinmodern';
  files.set('main.tex', encoder.encode(source));
  const installed: PackDefinition[] = [];
  const loadPacks = async (missing: string[]) => {
    const { packs } = resolveMissing(index, missing, installed);
    for (const pack of packs) {
      const extra = await unpackTarGz(new Uint8Array(await asset(`packs/pack-${pack.id}.tar.gz`)));
      for (const [name, data] of extra) if (!files.has(name)) files.set(name, data);
      installed.push(pack);
    }
    return packs.length > 0;
  };
  const hints = new Set(bundledHints(source));
  await loadPacks([...hints]);
  const loaded = new Set<string>();
  let providers: Map<string, TexPackage> | undefined;
  let bytes = 0;
  for (;;) {
    const result = await typeset(module, files);
    if (!('error' in result) || !result.missing?.length) return result;
    const { missing, ...failure } = result;
    if (await loadPacks(missing)) continue;
    if (!providers) providers = texProviders(JSON.parse(decoder.decode(await asset('texlive/index.json'))));
    const packages = missingPackages(providers, missing, failure.error, loaded);
    if (!packages.length) return failure;
    const wanted = new Set(packages);
    if (!loaded.size && packages[0].bundled) {
      // Load the small offline support files together to avoid retrying for each macro.
      for (const pkg of new Set(providers.values())) {
        if (pkg.bundled && (pkg.size < 600 * 1024 || pkg.files.some(file => hints.has(file)))) wanted.add(pkg);
      }
    }
    for (const pkg of wanted) {
      if (loaded.size >= maxPackages || (bytes += pkg.size) > maxPackageBytes) return { packageLimit: true };
      const archive = pkg.bundled ? await asset(`texlive/${pkg.id}.tar.xz`) : await download?.(pkg.id);
      if (!archive) return failure;
      const data = new Uint8Array(archive);
      if (!await verified(pkg, data)) throw new Error('Invalid TeX Live archive');
      const extra = await unpack(data);
      // Never replace the document, the engine format or a previously loaded package.
      for (const name of pkg.files) {
        const data = extra.get(name);
        if (data && !files.has(name)) files.set(name, data);
      }
      if (pkg.maps?.length) {
        let map = decoder.decode(files.get('pdftex.map'));
        for (const name of pkg.maps) if (extra.has(name)) map += '\n' + decoder.decode(extra.get(name));
        files.set('pdftex.map', encoder.encode(map));
      }
      loaded.add(pkg.id);
    }
  }
}
