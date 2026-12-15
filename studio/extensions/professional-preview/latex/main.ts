import { t } from '../../studio-workstation/webview/localization';
import { startPreview } from '../../studio-workstation/webview/document-preview/preview';
import { element, previewWorker, rememberScroll, type PreviewRenderer } from '../../studio-workstation/webview/document-preview/view';
import { isLatexDocument } from './source';
import type { LatexResult } from './latex-compiler';
import type { LatexWorkerMessage } from './latex-worker';
import 'katex/dist/katex.min.css';

// Only the Webview frame has the id the VS Code service worker needs to route resource requests.
async function sendAsset(asset: string, port: MessagePort, signal: AbortSignal): Promise<void> {
  try {
    if (!/^(?:tectonic_wasm\.wasm|tectonic-bundle\.tar\.gz|packs\/(?:packs-index\.json|pack-[\w-]+\.tar\.gz))$/.test(asset)) {
      throw new Error('Invalid TeX asset');
    }
    const response = await fetch(new URL(`./tex/${asset}`, import.meta.url), { signal });
    if (!response.ok) throw new Error('Missing TeX asset');
    const bytes = await response.arrayBuffer();
    port.postMessage(bytes, [bytes]);
  } finally { port.close(); }
}

async function compile(source: string, signal: AbortSignal): Promise<Extract<LatexResult, { pdf: Uint8Array }>> {
  const resource = await previewWorker('./parser.js', signal);
  const lifetime = new AbortController();
  try {
    signal.throwIfAborted();
    const result = await new Promise<LatexResult | { unavailable: true }>((resolve, reject) => {
      const unavailable = () => resolve({ unavailable: true });
      signal.addEventListener('abort', () => reject(signal.reason), { once: true, signal: lifetime.signal });
      resource.worker.onmessage = ({ data }: MessageEvent<LatexWorkerMessage>) => {
        if ('asset' in data) { void sendAsset(data.asset, data.port, lifetime.signal).catch(unavailable); }
        else { resolve(data); }
      };
      resource.worker.onerror = resource.worker.onmessageerror = unavailable;
      resource.worker.postMessage({ source });
    });
    if ('unavailable' in result) throw new Error(t('Unable to load preview resources.'));
    if ('tooLarge' in result) throw new Error(t('Preview is limited to {0}.', '50 MB'));
    if ('error' in result) throw new Error(result.line ? t('LaTeX error on line {0}: {1}', result.line, result.error) : t('LaTeX compilation failed: {0}', result.error));
    return result;
  } finally { lifetime.abort(); resource.dispose(); }
}

const render: PreviewRenderer = async (bytes, context, signal, name) => {
  signal.throwIfAborted();
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (isLatexDocument(source)) {
    const [{ pdf, missingGlyph }, renderer] = await Promise.all([
      compile(source, signal), import('../../studio-workstation/webview/document-preview/pdf'),
    ]);
    signal.throwIfAborted();
    const view = await renderer.default(pdf, context, signal, name);
    if (missingGlyph) view.tools?.append(element('span', 'preview-format', t('Missing font glyph: {0}', missingGlyph)));
    return view;
  }
  const { default: katex } = await import('katex');
  const { default: renderMathInElement } = await import('katex/contrib/auto-render');
  signal.throwIfAborted();
  const root = element('div'); root.textContent = source;
  const errors: string[] = [];
  renderMathInElement(root, {
    delimiters: [{ left: '$$', right: '$$', display: true }, { left: '\\[', right: '\\]', display: true }, { left: '\\(', right: '\\)', display: false },
      ...['equation', 'equation*', 'align', 'align*', 'gather', 'gather*', 'alignat', 'alignat*'].map(environment => ({ left: `\\begin{${environment}}`, right: `\\end{${environment}}`, display: true })),
      { left: '$', right: '$', display: false }], trust: false, maxExpand: 1000, strict: 'ignore', throwOnError: true,
    errorCallback: (_message, error) => errors.push(error.message),
  });
  const formulas = Array.from(root.querySelectorAll<HTMLElement>('.katex-display, .katex')).filter(node => !node.parentElement?.closest('.katex-display, .katex'));
  if (!formulas.length && !errors.length && source.trim()) {
    const formula = element('div');
    try { katex.render(source, formula, { displayMode: true, trust: false, maxExpand: 1000, strict: 'ignore' }); formulas.push(formula); }
    catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
  }
  const viewport = element('div', 'preview-scroll preview-formulas');
  for (const formula of formulas) { const block = element('div', 'formula'); block.append(formula); viewport.append(block); }
  if (!formulas.length && !errors.length) { viewport.append(element('p', '', t('No formulas found.'))); }
  for (const error of errors) { viewport.append(element('pre', 'formula-error', t('Formula error: {0}', error))); }
  let forgetScroll = (): void => {};
  return { element: viewport, activate: () => { forgetScroll = rememberScroll(viewport, context); }, dispose: () => forgetScroll() };
};
startPreview({ latex: async () => ({ default: render }) });
