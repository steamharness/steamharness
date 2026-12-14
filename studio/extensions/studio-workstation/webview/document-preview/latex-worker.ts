import { compileLatex, type LatexResult } from './latex-compiler';

export type LatexWorkerMessage = LatexResult | { unavailable: true } | { asset: string; port: MessagePort };

const scope = self as unknown as {
  onmessage: (event: MessageEvent<{ source: string }>) => void;
  postMessage(message: LatexWorkerMessage, transfer?: Transferable[]): void;
};

function requestAsset(asset: string): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => { port1.close(); resolve(data); };
    port1.onmessageerror = error => { port1.close(); reject(error); };
    scope.postMessage({ asset, port: port2 }, [port2]);
  });
}

scope.onmessage = async ({ data: { source } }) => {
  try {
    const result = await compileLatex(source, requestAsset);
    scope.postMessage(result, 'pdf' in result ? [result.pdf.buffer] : []);
  } catch { scope.postMessage({ unavailable: true }); }
};
