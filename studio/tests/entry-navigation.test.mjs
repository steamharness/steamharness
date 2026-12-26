import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'tsx/esm/api';
register();
const { entryNavigation, revealEntry } = await import('../extensions/studio-workstation/src/entry-navigation.ts');

function fixture() {
  const callbacks = new Set(),
    sent = [];
  const changes = new Set();
  const panel = {
    visible: false,
    onDidDispose: () => ({ dispose() {} }),
    onDidChangeViewState(fn) {
      changes.add(fn);
      return { dispose:()=>changes.delete(fn) };
    },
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
    changes,
    setVisible(value) {
      panel.visible = value;
      for (const fn of changes) fn();
    },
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
  f.setVisible(true);
  assert.equal(f.sent.at(-1).checkEntryVisibility,true);
  assert.equal(f.sent.at(-1).revealConversation,undefined);
  for (const field of ['projectId', 'entryId', 'requestId', 'conversationId', 'turnId']) {
    f.send({ ...receipt, [field]: crypto.randomUUID() });
    assert.equal(f.callbacks.size, 1);
  }
  f.send(receipt);
  await opened;
  assert.equal(f.callbacks.size, 0);
  assert.equal(f.changes.size, 0);
  assert.throws(() => entryNavigation(selection, 'workflow'));
  assert.throws(() => entryNavigation({ ...selection, runId: crypto.randomUUID() }, 'bot'));
});

test('a parked target waits for a fresh visibility acknowledgement without replaying selection',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture();
  f.setVisible(true);
  const target={projectId:crypto.randomUUID(),entryId:'planner',requestId:crypto.randomUUID(),runId:crypto.randomUUID()};
  const opened=revealEntry(f.panel,target,true);
  const receipt={type:'workflow-entry-ready',version:1,...target};
  f.setVisible(false);
  f.send(receipt);
  t.mock.timers.tick(60000);
  assert.equal(f.callbacks.size,1);
  f.setVisible(true);
  assert.equal(f.sent.length,2);
  assert.equal(f.sent[0].showScheduledRun,target.runId);
  assert.deepEqual(f.sent[1],{type:'workflow-host',entryNavigation:target,checkEntryVisibility:true});
  f.send(receipt);
  await opened;
  assert.equal(f.callbacks.size,0);
});

test('a visible target without a matching receipt still fails and releases its listeners', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  f.setVisible(true);
  const opened = revealEntry(f.panel, { projectId: crypto.randomUUID(), entryId: 'atlas', requestId: crypto.randomUUID() }, true);
  t.mock.timers.tick(30000);
  await assert.rejects(opened, /Unable to open the resource/);
  assert.equal(f.callbacks.size + f.changes.size, 0);
});
