import { expect, it } from 'vitest';
import { relayPath } from '../remote/runtime';

const message = (type: string, additional = {}) => ({
  path: '/entries/agent/api/message', method: 'POST',
  body: Buffer.from(JSON.stringify({ type, ...additional })).toString('base64'),
});

it('relays the project page, runtime events, Workflow actions, Bot requests, and Kanban bridge', () => {
  for (const path of ['/', '/entries/agent/', '/entries/workflow/api/events?client=123', '/entries/board/kanban/asset.png']) {
    expect(relayPath({ path, method: 'GET' })).toBe(path);
  }
  for (const type of ['workflow-run', 'send', 'stop', 'kanban-bridge', 'bot-credential-input']) {
    expect(relayPath(message(type))).toBe('/entries/agent/api/message');
  }
});

it('denies host controls, URL traversal, filesystem imports, and settings outside the actor session', () => {
  for (const path of ['//127.0.0.1/admin', '/entries/main/%2e%2e/api/host-workflow-schedule', '/entries/main/api/file/a%2fb']) {
    expect(() => relayPath({ path, method: 'GET' })).toThrow();
  }
  for (const type of ['login', 'logout', 'project-reload', 'resolve-paths', 'import-drop', 'bot-credentials-manage']) {
    expect(() => relayPath(message(type))).toThrow();
  }
  expect(() => relayPath(message('session-action', { action: 'import' }))).toThrow();
  const route = { path: '/entries/agent/api/host-remote-turn', method: 'POST' };
  expect(() => relayPath(route)).toThrow();
  expect(relayPath({ ...route, privateTurn: true })).toBe(route.path);
});
