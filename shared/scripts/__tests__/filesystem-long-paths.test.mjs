import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createTempDirectory, defaultProjectParentDirectory, sqliteFilename, userHomeDirectory } from '../../project-manifest/filesystem.mjs';

test('a long Windows user profile selects the same home even if uv_os_homedir runs out of space', { skip: process.platform !== 'win32' }, () => {
  const original = process.env.USERPROFILE;
  const profile = path.join(os.tmpdir(), ...Array(15).fill('profile-'.repeat(10)));
  try {
    process.env.USERPROFILE = profile;
    assert.equal(userHomeDirectory(), profile);
    assert.equal(defaultProjectParentDirectory(), path.join(profile, 'Documents', 'steamharness-projects'));
  }
  finally { if (original === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = original; }
});

test('deep assistant scopes and SQLite files stay at their original paths', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sh-path-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const entry = path.join(root, '.steamharness', 'accounts', 'a'.repeat(64), 'projects', 'a3aca697-b086-459b-84e4-d357ad2d9fb2', 'workspaces', 'b'.repeat(64), 'entries', 'main');
  let parent = entry;
  for (const minLength of process.platform === 'win32' ? [260, 1_024] : [260]) {
    while (parent.length <= minLength) parent = path.join(parent, 'long-directory-'.repeat(4));
    await mkdir(parent, { recursive: true });
    const [a, b] = await Promise.all([createTempDirectory(parent, 'scope-'), createTempDirectory(parent, 'scope-')]);
    assert.equal(path.dirname(a), parent);
    assert.equal(path.dirname(b), parent);
    assert.notEqual(a, b);
    for (const dir of [a, b]) await writeFile(path.join(dir, 'workspace.json'), JSON.stringify({ dir }));
    await rm(a, { recursive: true });
    assert.deepEqual(JSON.parse(await readFile(path.join(b, 'workspace.json'), 'utf8')), { dir: b });
    await rm(b, { recursive: true });
    await assert.rejects(createTempDirectory(path.join(parent, 'missing'), 'scope-'), { code: 'ENOENT' });

    const file = path.join(parent, 'history %23 # 项目.sqlite');
    const writer = new DatabaseSync(sqliteFilename(file));
    try {
      writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE messages(body); INSERT INTO messages VALUES (42); BEGIN IMMEDIATE');
      const other = new DatabaseSync(sqliteFilename(file));
      try {
        assert.equal(other.prepare('SELECT body FROM messages').get().body, 42);
        assert.throws(() => other.exec('BEGIN IMMEDIATE'), /locked/);
      } finally { other.close(); }
      writer.exec('ROLLBACK');
    } finally { writer.close(); }
    assert.ok((await stat(file)).isFile());
    const reader = new DatabaseSync(sqliteFilename(file, { immutable: true }), { readOnly: true });
    try { assert.equal(reader.prepare('SELECT body FROM messages').get().body, 42); }
    finally { reader.close(); }
    assert.deepEqual(await readdir(parent), [path.basename(file)]);
  }
});

test('the previous SQLite opener and the new one share records and ownership', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sh-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(dir, 'old #%.sqlite');
  const old = new DatabaseSync(path.toNamespacedPath(file));
  try {
    old.exec('PRAGMA journal_mode=WAL; CREATE TABLE receipts(n); INSERT INTO receipts VALUES (1); BEGIN IMMEDIATE');
    const current = new DatabaseSync(sqliteFilename(file));
    try {
      assert.throws(() => current.exec('BEGIN IMMEDIATE'), /locked/);
      old.exec('ROLLBACK');
      current.exec('INSERT INTO receipts VALUES (2)');
      assert.deepEqual(old.prepare('SELECT n FROM receipts ORDER BY n').all().map(r => r.n), [1, 2]);
    } finally { current.close(); }
  } finally { old.close(); }
});

test('an existing Windows namespace and a UNC share retain their physical filename', { skip: process.platform !== 'win32' }, () => {
  const share = String.raw`\\server\share\folder #1\history%20.sqlite`;
  const native = path.toNamespacedPath(share);
  const uri = sqliteFilename(share, { immutable: true });
  assert.equal(uri, sqliteFilename(native, { immutable: true }));
  const [filename, query] = uri.slice('file:'.length).split('?');
  assert.equal(decodeURIComponent(filename), native);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(query)), { vfs: 'win32-longpath', immutable: '1' });
  assert.equal(sqliteFilename(':memory:'), ':memory:');
});
