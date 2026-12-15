import { previewWorker } from '../studio-workstation/webview/document-preview/view';
import { t } from '../studio-workstation/webview/localization';

type Failure = 'invalid' | 'large' | 'hdf5';
type Result<T> = { value: T } | { failure: Failure };

// Each VSIX provides its own self-contained worker. The host's preview deadline aborts outstanding parses.
export function serve<T>(parse: (bytes: Uint8Array, format: string) => T | Promise<T>): void {
  if (typeof self === 'undefined') return;
  self.onmessage = async ({ data }: MessageEvent<{ bytes: Uint8Array; format: string }>) => {
    try { self.postMessage({ value: await parse(data.bytes, data.format) }); }
    catch (error) {
      const failure: Failure = error instanceof RangeError ? 'large' : error instanceof Error && 'feature' in error && error.feature === 'HDF5' ? 'hdf5' : 'invalid';
      self.postMessage({ failure });
    }
  };
}

export async function parseFile<T>(bytes: Uint8Array, format: string, signal: AbortSignal): Promise<T> {
  const resource = await previewWorker('./parser.js', signal);
  try {
    signal.throwIfAborted();
    const result = await new Promise<Result<T>>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      const done = (value: Result<T>) => { signal.removeEventListener('abort', abort); resolve(value); };
      signal.addEventListener('abort', abort, { once: true });
      resource.worker.onmessage = event => done(event.data);
      resource.worker.onmessageerror = resource.worker.onerror = () => done({ failure: 'invalid' });
      const copy = bytes.slice(); resource.worker.postMessage({ bytes: copy, format }, [copy.buffer]);
    });
    if ('value' in result) return result.value;
    if (result.failure === 'hdf5') throw new Error(t('MAT v7.3 (HDF5) is not supported.'));
    if (result.failure === 'large') throw new Error(t('This file exceeds the preview limits.'));
    throw new Error(t('Invalid or unsupported {0} file.', format));
  } finally { resource.dispose(); }
}
