import { parseDxfBytes } from '@aspicio/core/dxf';
import { tessellate, tessellationToSvg } from '@aspicio/core';
import { serve } from '../worker';

export function readDrawing(bytes: Uint8Array) {
  const document = parseDxfBytes(bytes);
  if (document.entities.length > 200_000) throw new RangeError();
  // DIMENSION group 10 is a definition point. Its anonymous block is already in drawing coordinates.
  for (const entity of document.entities) {
    if (entity.type === 'DIMENSION') entity.position = { x: 0, y: 0 };
  }
  const mesh = tessellate(document, { legibleOn: 0xffffff, ink: 0x173443 });
  if (!mesh.bounds || !mesh.layers.size) throw new Error('Empty drawing');
  if (mesh.segmentCount > 500_000 || mesh.layers.size > 512) throw new RangeError();
  const layers = Array.from(mesh.layers, ([name, geometry]) => ({
    name, visible: document.layers.get(name)?.visible !== false && !document.layers.get(name)?.frozen,
    svg: tessellationToSvg({ ...mesh, layers: new Map([[name, geometry]]) }),
  }));
  return { layers, units: document.units };
}
serve(readDrawing);
