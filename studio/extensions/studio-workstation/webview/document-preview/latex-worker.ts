import { compileLatex, type LatexResult } from './latex-compiler';

const scope = self as unknown as {
  onmessage: (event: MessageEvent<{ source: string; base: string }>) => void;
  postMessage(result: LatexResult | { unavailable: true }, transfer?: Transferable[]): void;
};

scope.onmessage = async ({ data: { source, base } }) => {
  try {
    const result = await compileLatex(source, async name => {
      const response = await fetch(new URL(name, base));
      if (!response.ok) throw new Error('Missing TeX asset');
      return response.arrayBuffer();
    });
    scope.postMessage(result, 'pdf' in result ? [result.pdf.buffer] : []);
  } catch { scope.postMessage({ unavailable: true }); }
};
