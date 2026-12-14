import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { register } from 'tsx/esm/api';
import { createVsdx } from 'ooxml-core/visio';
register();
const { readVisio } = await import('../visio/parser.ts');
const { readDrawing } = await import('../cad/parser.ts');
const { readMat } = await import('../matlab/parser.ts');
const { looksLikeMatlab } = await import('../matlab/source.ts');

test('Visio opens native OPC documents and rejects non-drawings', async () => {
  const bytes = await createVsdx({ width: 11, height: 8 });
  const { pages } = await readVisio(bytes);
  assert.deepEqual(pages.map(p => [p.width, p.height]), [[11, 8]]);
  await assert.rejects(() => readVisio(new Uint8Array([0, 1, 2])));
});

test('DXF layers retain a shared coordinate system and drawing geometry', () => {
  const file = ['0','SECTION','2','ENTITIES','0','LINE','8','A','10','0','20','0','11','40','21','30',
    '0','CIRCLE','8','B','10','0','20','5','40','10','0','ENDSEC','0','EOF'].join('\n');
  const result = readDrawing(new TextEncoder().encode(file));
  assert.deepEqual(result.layers.map(l => l.name), ['A', 'B']);
  const bounds = new Set(result.layers.map(l => /viewBox="([^"]+)"/.exec(l.svg)[1]));
  assert.equal(bounds.size, 1);
  for (const layer of result.layers) assert.match(layer.svg, /<path/);
  assert.throws(() => readDrawing(new Uint8Array()));
});

// MAT Level 5 test data: a 2 x 2 double matrix in column-major order.
function mat(compressed) {
  const header = Buffer.alloc(128); header.write('MATLAB 5.0 MAT-file'); header.writeUInt16LE(256, 124); header.write('IM', 126);
  const tag = (type, data) => {
    const prefix = Buffer.alloc(8); prefix.writeUInt32LE(type); prefix.writeUInt32LE(data.length, 4);
    return Buffer.concat([prefix, data, Buffer.alloc(type === 15 ? 0 : (8 - data.length % 8) % 8)]);
  };
  const values = Buffer.alloc(32); [2, 3, 5, 7].forEach((n, i) => values.writeDoubleLE(n, 8 * i));
  const matrix = tag(14, Buffer.concat([tag(6, Buffer.of(6,0,0,0,0,0,0,0)), tag(5, Buffer.of(2,0,0,0,2,0,0,0)),
    tag(1, Buffer.from('data')), tag(9, values)]));
  return Buffer.concat([header, compressed ? tag(15, deflateSync(matrix)) : matrix]);
}

test('MAT reads both compressed and uncompressed Level 5 data without executing code', () => {
  for (const compressed of [false, true]) {
    const [v] = readMat(new Uint8Array(mat(compressed)));
    assert.deepEqual(v, { name: 'data', rows: 2, columns: 2, numeric: true, values: [[2, 5], [3, 7]] });
  }
  const hdf = mat(false); hdf.writeUInt16LE(512, 124);
  assert.throws(() => readMat(new Uint8Array(hdf)), e => e.feature === 'HDF5');
  assert.throws(() => readMat(new Uint8Array(10)));
});

test('MATLAB detection leaves Objective-C and ambiguous .m sources alone', () => {
  assert.ok(looksLikeMatlab('% signal\nx = 1:100;\nplot(x)'));
  assert.ok(looksLikeMatlab('function [a,b] = data(x)'));
  assert.equal(looksLikeMatlab('#import <Foundation/Foundation.h>\n@implementation Sample\n@end'), false);
  assert.equal(looksLikeMatlab('x = 2;'), false);
});
