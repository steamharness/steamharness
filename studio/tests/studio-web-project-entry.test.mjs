import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const source = await readFile(new URL('../upstream/vscode/src/vs/code/browser/workbench/studioWebProjectEntry.ts', import.meta.url), 'utf8');
const exports = {};
runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports });
const { readStudioWebProjectEntry, writeStudioWebProjectEntry } = exports;
const target = 'http://127.0.0.1:3039/?folder=/projects/demo%20app';
const folder = 'file:///projects/demo%20app';

function storage() {
  const records = new Map();
  return { getItem: key => records.get(key) ?? null, setItem: (key, value) => records.set(key, value), removeItem: key => records.delete(key) };
}

test('refreshing a run tab restores its default or selected entry without sharing it with other tabs', () => {
  const launchpad = storage(), tab = storage();
  for (const entryId of [undefined, 'secondary']) {
    writeStudioWebProjectEntry(tab, target, entryId);
    assert.equal(readStudioWebProjectEntry({ sessionStorage: launchpad }, target, folder), undefined);
    const request = readStudioWebProjectEntry({ sessionStorage: tab }, target, folder);
    assert.deepEqual({ ...request }, { uri: folder, entryId });
    assert.deepEqual({ ...readStudioWebProjectEntry({ sessionStorage: tab }, target, folder) }, { uri: folder, entryId });
  }
});

test('a different page clears a stale launch request without running it', () => {
  const tab = { sessionStorage: storage() };
  writeStudioWebProjectEntry(tab.sessionStorage, target, 'secondary');
  assert.equal(readStudioWebProjectEntry(tab, 'http://127.0.0.1:3039/?folder=/projects/other', 'file:///projects/other'), undefined);
  assert.equal(readStudioWebProjectEntry(tab, target, folder), undefined);
});

test('blocking browser storage does not prevent the workbench from opening', () => {
  const tab = { get sessionStorage() { throw new Error('Storage unavailable'); } };
  assert.equal(readStudioWebProjectEntry(tab, target, folder), undefined);
});

test('Bot chat selection is a validated one-shot request, also for managed workspaces', () => {
  const tab = { sessionStorage: storage() };
  const id = '1c141100-cb4a-4a96-9a78-751acc47aa1a';
  for (const uri of [folder, 'file:///bots/reviewer.code-workspace']) {
    writeStudioWebProjectEntry(tab.sessionStorage, target, 'secondary', id);
    assert.deepEqual({ ...readStudioWebProjectEntry(tab, target, uri) }, { uri, entryId: 'secondary', conversationId: id });
    assert.equal(readStudioWebProjectEntry(tab, target, uri)?.conversationId, undefined);
    writeStudioWebProjectEntry(tab.sessionStorage, target, 'secondary', 'not-a-session');
    assert.equal(readStudioWebProjectEntry(tab, target, uri), undefined);
  }
});

test('assistant notification links are tab-local and consumed once without running the project on reload', () => {
  const tab = { sessionStorage: storage() };
  const conversationId = '1c141100-cb4a-4a96-9a78-751acc47aa1a', assistantNotice = 'local-' + conversationId;
  writeStudioWebProjectEntry(tab.sessionStorage, target, undefined, conversationId, assistantNotice);
  assert.deepEqual({ ...readStudioWebProjectEntry(tab, target, folder) }, { uri: folder, conversationId, assistantNotice });
  assert.equal(readStudioWebProjectEntry(tab, target, folder), undefined);
  writeStudioWebProjectEntry(tab.sessionStorage, target, undefined, conversationId, 'file:///bad');
  assert.equal(readStudioWebProjectEntry(tab, target, folder), undefined);
});
