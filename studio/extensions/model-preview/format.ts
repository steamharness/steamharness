import { t } from '../studio-workstation/src/localization';

export function modelKind(path: string): 'glb' | 'stl' | undefined {
  const extension = /\.(glb|stl)$/i.exec(path)?.[1].toLowerCase();
  return extension === 'glb' || extension === 'stl' ? extension : undefined;
}

export function validateModel(bytes: Uint8Array, kind: 'glb' | 'stl'): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = (offset: number) => view.getUint32(offset, true);
  const invalid = new Error(t('Invalid or unsupported 3D model.'));
  if (kind === 'stl') {
    // STLLoader allocates from the triangle count at byte 80. Validate it before parsing.
    if (bytes.length < 84) throw invalid;
    if (84 + word(80) * 50 === bytes.length && word(80) > 0) return;
    const header = String.fromCharCode(...bytes.subarray(0, 9));
    if (header.indexOf('solid') < 0 || bytes.includes(0)) throw invalid;
    return;
  }
  if (bytes.length < 20 || word(0) !== 0x46546c67 || word(4) !== 2 || word(8) !== bytes.length ||
      word(16) !== 0x4e4f534a || word(12) > bytes.length - 20) throw invalid;
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + word(12))));
  for (const entry of [...(json.buffers ?? []), ...(json.images ?? [])]) {
    if (entry.uri !== undefined && !entry.uri.startsWith('data:')) throw new Error(t('Only GLB files with embedded resources are supported.'));
  }
  // Sparse accessors can expand a small file into a very large allocation.
  let elements = 0;
  for (const accessor of json.accessors ?? []) {
    if (!Number.isSafeInteger(accessor.count) || accessor.count < 0) throw invalid;
    elements += accessor.count;
    if (elements > 20_000_000) throw new Error(t('The model is too complex to preview.'));
  }
}
