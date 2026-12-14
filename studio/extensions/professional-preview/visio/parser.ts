import { parseVsdx } from 'ooxml-core/visio';
import { serve } from '../worker';

export const readVisio = (bytes: Uint8Array) => parseVsdx(bytes, {
  limits: { maxTotalBytes: 128 * 1024 * 1024, maxXmlHeapBytes: 256 * 1024 * 1024, maxRuntimeMs: 20_000 },
  maxShapes: 10_000, maxGeometryCommands: 500_000, maxTextCharacters: 2_000_000,
});
serve(readVisio);
