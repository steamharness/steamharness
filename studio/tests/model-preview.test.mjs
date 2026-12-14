import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { register } from 'tsx/esm/api';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
register();
const { modelKind, validateModel } = await import('../extensions/model-preview/format.ts');
const { documentPreviewKind } = await import('../extensions/studio-workstation/src/document-preview-types.ts');

test('the optional model VSIX alone owns the default GLB and STL editors', async () => {
  const manifest = JSON.parse(await readFile(new URL('../extensions/model-preview/package.json', import.meta.url)));
  const [editor] = manifest.contributes.customEditors;
  assert.equal(editor.priority, 'default');
  assert.deepEqual(editor.selector.map(s => s.filenamePattern), ['*.glb', '*.stl']);
  for (const ext of ['glb', 'stl']) {
    const path = `/专业预览/示例.${ext.toUpperCase()}`;
    assert.equal(modelKind(path), ext); assert.equal(documentPreviewKind(path), undefined);
  }
  for (const file of ['stl', 'a.glb.txt', 'a.glb/b', 'a.gltf']) assert.equal(modelKind(file), undefined);
});

test('checks binary STL lengths before allocating and accepts ASCII and binary triangles', () => {
  const binary = Buffer.alloc(134); binary.writeUInt32LE(1, 80);
  const text = Buffer.from('solid sample\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid sample');
  for (const bytes of [text, binary]) {
    validateModel(bytes, 'stl');
    const geometry = new STLLoader().parse(new Uint8Array(bytes).buffer);
    assert.equal(geometry.getAttribute('position').count, 3); geometry.dispose();
  }
  binary.writeUInt32LE(0xffffffff, 80);
  assert.throws(() => validateModel(binary, 'stl'), /Invalid/);
  assert.throws(() => validateModel(text.subarray(0, 20), 'stl'), /Invalid/);
});

function glb(json) {
  const raw = JSON.stringify({ asset: { version: '2.0' }, ...json });
  const data = Buffer.from(raw.padEnd(Math.ceil(raw.length / 4) * 4));
  const header = Buffer.alloc(20);
  [0x46546c67, 2, 20 + data.length, data.length, 0x4e4f534a].forEach((v, i) => header.writeUInt32LE(v, i * 4));
  return Buffer.concat([header, data]);
}

test('GLB only accepts embedded resources and bounded geometry', () => {
  const valid = glb({ buffers: [{ byteLength: 32 }], images: [{ bufferView: 0 }] });
  validateModel(valid, 'glb');
  assert.throws(() => validateModel(valid.subarray(0, -1), 'glb'), /Invalid/);
  for (const uri of ['https://example.org/image.jpg', '../file.bin', 'file:///image.jpg']) {
    for (const key of ['buffers', 'images']) assert.throws(() => validateModel(glb({ [key]: [{ uri }] }), 'glb'), /embedded/);
  }
  assert.throws(() => validateModel(glb({ accessors: [{ count: 1e9 }] }), 'glb'), /complex/);
});
