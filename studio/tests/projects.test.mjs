import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readImportedProjects, readRecentProjects, rememberImportedProjects, rememberProjects, setProjectPinned, wasImportedFromStore } from '../extensions/studio-workstation/src/projects.ts';

const project = (uri, lastOpened = 1, kind = 'folder') => ({ uri, label: 'Project', kind, lastOpened });

test('recent projects tolerate corrupt data and reject command URLs', () => {
  const valid = [project('file:///work/project'), project('vscode-remote://localhost/work/project', 2)];
  assert.deepEqual(readRecentProjects([
    ...valid, null, 'invalid', {}, project('command:deleteEverything'),
    project('https://example.com'), project('file:///bad', NaN),
    { ...project('file:///blank'), label: '' },
  ]), valid);
  assert.deepEqual(readRecentProjects({ projects: valid }), []);
});

test('reopening a project updates its position without duplicating it', () => {
  const a = project('file:///a', 1);
  const b = project('file:///b', 2);
  const reopened = { ...a, label: 'Renamed project', lastOpened: 3 };
  assert.deepEqual(rememberProjects([b, a], [reopened], 12), [reopened, b]);
});

test('a saved workspace keeps priority over folders with the same timestamp', () => {
  const workspace = project('file:///work.code-workspace', 3, 'workspace');
  const folder = project('file:///work', 3);
  assert.deepEqual(rememberProjects([], [workspace, folder], 1), [workspace]);
});

test('pins survive recency eviction and reopening without changing the order of ordinary projects', () => {
  const a = project('file:///first/demo', 2), b = project('file:///second/demo', 1);
  const pinned = setProjectPinned([a, b], b, true, 12);
  assert.deepEqual(pinned, [a, { ...b, pinnedAt: 12 }]);
  assert.equal(setProjectPinned(pinned, b, true, 34), pinned);
  const newer = project('file:///new', 3);
  const kept = rememberProjects(pinned, [newer], 1);
  assert.deepEqual(kept, [newer, { ...b, pinnedAt: 12 }]);
  assert.deepEqual(setProjectPinned(kept, b, false), [newer, b]);
  assert.deepEqual(setProjectPinned(kept, b, false, 34, 1), [b], 'an old pin gets an ordinary slot when the history is full');
  assert.deepEqual(rememberProjects(pinned, [{ ...b, lastOpened: 5 }], 1), [{ ...b, lastOpened: 5, pinnedAt: 12 }, a]);
  assert.deepEqual(readRecentProjects([{ ...a, pinnedAt: 'corrupt' }]), [a]);
});

test('limits retain newest projects and cap the saved history', () => {
  const projects = Array.from({ length: 60 }, (_, i) => project(`file:///work/${i}`, i));
  assert.deepEqual(rememberProjects(projects, [], 2), [projects[59], projects[58]]);
  assert.equal(rememberProjects(projects, [], 100).length, 50);
});

test('imported projects retain their identity independently of the recent history limit', () => {
  const id = '294b1eec-23fa-42cf-9fd3-2417f71c0570';
  const imported = Array.from({ length: 70 }, (_, i) => ({ id, uri: `file:///projects/${i}`, name: `Project ${i}` }));
  const replacement = { ...imported[0], id: '615e6cf6-b40a-456a-8d19-b71c63454c7a', name: 'Replaced' };
  const next = rememberImportedProjects(imported, [replacement]);
  assert.deepEqual([next.length, next[0], next.filter(project => project.uri === replacement.uri).length], [70, replacement, 1]);
  assert.deepEqual(readImportedProjects([null, {}, { ...replacement, uri: 'command:deleteEverything' }, { ...replacement, id: 'invalid' },
    { ...replacement, uri: 'https://example.com' }, { ...replacement, name: '' }, { ...replacement, id: replacement.id.toUpperCase() }]), [replacement]);
});

test('remembering an opened download preserves its version and aggregate identity', () => {
  const source = { id: '294b1eec-23fa-42cf-9fd3-2417f71c0570', name: 'Board', uri: 'file:///board-1.0.0', version: '1.0.0' };
  const next = rememberImportedProjects([source], [{ id: source.id, uri: source.uri, name: 'Board renamed' }]);
  assert.deepEqual(next, [{ ...source, name: 'Board renamed' }]);
});


test('only the matching local installation and version have Store provenance', () => {
  const id = '5735a410-9806-46a2-b042-48d9712680cf', uri = 'file:///downloads/demo';
  const record = { id, name: 'Demo', uri, version: '0.1.3', storeRelease: { entryId: '3f68617b-776c-4738-94d8-87ebfef79b4d', releaseId: 'e23695cd-3b2f-4387-9309-27d23ec8cb5d' } };
  const metadata = { projectId: id, version: record.version, distribution: 'download' };
  const history = readImportedProjects(JSON.parse(JSON.stringify([record])));
  assert.deepEqual(history, [record]);
  assert.equal(wasImportedFromStore(history, uri, metadata), true);
  assert.equal(wasImportedFromStore(history, uri, { ...metadata, distribution: 'release' }), true);
  assert.equal(wasImportedFromStore(history, 'file:///source/demo', metadata), false);
  assert.equal(wasImportedFromStore([], uri, metadata), false);
  assert.equal(wasImportedFromStore(readImportedProjects([{ ...record, storeRelease: {} }]), uri, metadata), false);
  assert.equal(wasImportedFromStore(history, uri, { ...metadata, distribution: 'source' }), false);
  const replaced = rememberImportedProjects(history, [{ ...record, storeRelease: undefined, version: '0.1.4' }]);
  assert.equal(wasImportedFromStore(replaced, uri, { ...metadata, version: '0.1.4' }), false);
});
