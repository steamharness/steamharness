import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { deflateSync } from 'node:zlib';
import { strToU8, zipSync } from 'fflate';
import { register } from 'tsx/esm/api';
import { createVsdx } from 'ooxml-core/visio';
register();
const { readVisio } = await import('../visio/parser.ts');
const { readDrawing } = await import('../cad/parser.ts');
const { readMat } = await import('../matlab/parser.ts');
const { readSlx } = await import('../matlab/slx.ts');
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

test('MATLAB run delegates only an explicitly requested, trusted, active local script to MathWorks', async () => {
  const { outputFiles } = await build({ entryPoints: ['matlab/extension.ts'], bundle: true, platform: 'node',
    format: 'cjs', write: false, external: ['vscode'] });
  const module = { exports: {} }, require = createRequire(import.meta.url);
  const editor = { document: { languageId: 'matlab', uri: { path: '/workspace/sample.m', scheme: 'file' } } };
  const calls = [];
  let run, official, prompts = 0;
  const vscode = {
    env: { uiKind: 1, language: 'en' }, UIKind: { Desktop: 1 },
    workspace: { isTrusted: true, textDocuments: [], onDidOpenTextDocument() {} },
    extensions: { getExtension(id) { assert.equal(id, 'MathWorks.language-matlab'); return official; }, onDidChange() {} },
    window: { activeTextEditor: editor, registerCustomEditorProvider() {}, showInformationMessage() { prompts++; } },
    commands: { registerCommand(_id, handler) { run = handler; }, executeCommand(id) { if (id !== 'setContext') calls.push(id); } },
  };
  new Function('module', 'exports', 'require', outputFiles[0].text)(module, module.exports, id => id === 'vscode' ? vscode : require(id));
  module.exports.activate({ subscriptions: [], extension: { packageJSON: { contributes: { customEditors: [{ selector: [{filenamePattern: '*.mat'}] }] } } } });
  assert.deepEqual(calls, []);
  await run(); assert.equal(prompts, 1);
  official = { activate() {} };
  vscode.workspace.isTrusted = false; await run(); vscode.workspace.isTrusted = true;
  vscode.env.uiKind = 2; await run(); vscode.env.uiKind = 1;
  editor.document.languageId = 'objective-c'; await run(); editor.document.languageId = 'matlab';
  official.activate = () => { vscode.window.activeTextEditor = undefined; }; await run();
  assert.deepEqual(calls, []);
  vscode.window.activeTextEditor = editor; official.activate = () => {}; await run();
  assert.deepEqual(calls, ['matlab.runFile']);
});

test('SLX reads split systems and wire branches without evaluating model callbacks', () => {
  const source = '<System><Block SID="1" Name="Input" BlockType="Constant"><P Name="Position">[0 0 20 20]</P><P Name="Value">a + b</P></Block>'
    + '<Block SID="2" Name="Child" BlockType="SubSystem"><P Name="Position">[100, 0, 150, 40]</P><System Ref="system_2"/></Block>'
    + '<Line><P Name="Src">1#out:1</P><P Name="Points">[25, 0]</P><Branch><P Name="Dst">2#in:1</P></Branch><Branch><P Name="Dst">2#in:2</P></Branch></Line></System>';
  const pages = readSlx(zipSync({ 'simulink/blockdiagram.xml': strToU8('<Model><P Name="LoadFcn">throw</P><System Ref="system_root"/></Model>'),
    'simulink/systems/system_root.xml': strToU8(source), 'simulink/systems/system_2.xml': strToU8('<System/>') }));
  assert.equal(pages.length, 2); assert.equal(pages[1].name, 'Child'); assert.equal(pages[0].blocks[1].child, 1);
  assert.equal(pages[0].blocks[0].parameters.Value, 'a + b'); assert.equal(pages[0].wires.length, 3);
  assert.deepEqual(pages[0].wires[0].points, [[20,10],[45,10]]);
  assert.ok(pages[0].wires[0].junction);
});

test('SLX supports inline diagrams but rejects unknown archives and XML declarations with entities', () => {
  const pack = text => zipSync({ 'simulink/blockdiagram.xml': strToU8(text) });
  assert.equal(readSlx(pack('<Model><System/></Model>')).length, 1);
  assert.throws(() => readSlx(pack('<!DOCTYPE x><Model><System/></Model>')));
  assert.throws(() => readSlx(pack('<Model><System Ref="missing"/></Model>')));
  assert.throws(() => readSlx(zipSync({ 'other.xml': strToU8('<System/>') })));
});

test('SLX physical connections may start at an absolute junction and carry plain annotation text', () => {
  const model = '<Model><System><Annotation><P Name="Position">[0,0,60,20]</P><P Name="Name">&lt;body&gt;&lt;b&gt;PI&lt;/b&gt;&lt;/body&gt;</P></Annotation>'
    + '<Line LineType="Connection"><P Name="Points">[100,200;10,0]</P><Branch ConnectType="SRC_DEST"><P Name="Points">[100,250;0,-50]</P></Branch></Line></System></Model>';
  const [page] = readSlx(zipSync({ 'simulink/blockdiagram.xml': strToU8(model) }));
  assert.equal(page.notes[0].text, 'PI');
  assert.deepEqual(page.wires[0].points, [[100,200],[110,200]]);
  assert.deepEqual(page.wires[1].points[0], [100,250]);
  assert.deepEqual(page.wires[1].points.at(-1), [100,200]);
});
