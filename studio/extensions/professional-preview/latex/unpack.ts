import { untar } from 'glyphtex-engine';
import xz from 'xz-decompress';

export async function decompress(data: Uint8Array): Promise<Uint8Array> {
  const input = new Blob([data as Uint8Array<ArrayBuffer>]).stream();
  return new Uint8Array(await new Response(new xz.XzReadableStream(input)).arrayBuffer());
}

// Only called for archives from the pinned index. TeX sees flat in-memory files, never a host path.
export async function unpack(data: Uint8Array): Promise<Map<string, Uint8Array>> {
  return untar(await decompress(data));
}
