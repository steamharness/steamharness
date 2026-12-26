import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'tsx/esm/api';
register();
const { entryNavigation, revealEntry } = await import('../extensions/studio-workstation/src/entry-navigation.ts');

function fixture() {
  const callbacks = new Set(),
    sent = [];
  const panel = {
    visible: false,
    onDidDispose: () => ({ dispose() {} }),
    webview: {
      postMessage(message) {
        sent.push(message);
        return true;
      },
      onDidReceiveMessage(fn) {
        callbacks.add(fn);
        return {
          dispose() {
            callbacks.delete(fn);
          },
        };
      },
    },
  };
  return {
    panel,
    callbacks,
    sent,
    send(message) {
      for (const fn of callbacks) fn(message);
    },
  };
}
test('opening a target waits for visibility, the exact record and its turn, not just an iframe load', async () => {
  const f = fixture();
  const selection = entryNavigation(
    {
      projectId: crypto.randomUUID(),
      entryId: 'pilot',
      requestId: crypto.randomUUID(),
      conversationId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      url: 'https://example.invalid',
    },
    'bot'
  );
  assert.equal('url' in selection, false);
  const opened = revealEntry(f.panel, selection, false);
  f.send({ type: 'workflow-frame-ready' });
  assert.deepEqual(f.sent[0].entryNavigation, selection);
  const receipt = { type: 'workflow-entry-ready', version: 1, ...selection };
  f.send(receipt);
  assert.equal(f.callbacks.size, 1);
  f.panel.visible = true;
  for (const field of ['projectId', 'entryId', 'requestId', 'conversationId', 'turnId']) {
    f.send({ ...receipt, [field]: crypto.randomUUID() });
    assert.equal(f.callbacks.size, 1);
  }
  f.send(receipt);
  await opened;
  assert.equal(f.callbacks.size, 0);
  assert.throws(() => entryNavigation(selection, 'workflow'));
  assert.throws(() => entryNavigation({ ...selection, runId: crypto.randomUUID() }, 'bot'));
});
