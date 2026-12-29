import { createHash } from 'node:crypto';
import path from 'node:path';
import { localDataHome, prepareLocalDirectory } from '@steamharness/project-manifest/node';
import { startWebServer } from '../web/server';
import { parseBotCredentialUseResult, type BotCredentialUseOperation } from 'steamharness';
import { credentialUnavailable, type BotCredentialHost } from '../web/bot-credential-host';

export interface RelayRequest {
  method: string;
  path: string;
  contentType?: string;
  body?: string;
  sandboxOrigin?: boolean;
  privateTurn?: true;
  privateWorkbench?: true;
}

export interface RemoteActor {
  userId: string;
  serverUrl: string;
  remoteId: string;
  modelGrant: string;
}

export const hexDigest = (value: string) => createHash('sha256').update(value).digest('hex');
export const remoteDataRoot = () => path.join(localDataHome(), 'remote-projects');
const entry = '/entries/[a-z][a-z0-9_-]{0,63}';
const page = new RegExp(`^${entry}/?$`, 'u');
const content = new RegExp(`^${entry}/(?:assets|resource|resource-assets|api/file|kanban)/`, 'u');
const readEndpoint = new RegExp(`^${entry}/api/(?:session|events|resource-state|conversation-page|workflow-draft|bot-artifacts(?:/[a-zA-Z0-9_-]+)?)$`, 'u');
const hostWorkbench = new RegExp(`^${entry}/api/host-remote-workbench$`, 'u');
const hostBotTurn = new RegExp(`^${entry}/api/host-remote-turn$`, 'u');
const messageEndpoint = new RegExp(`^${entry}/api/(?:message|workflow-draft|conversation-page|retry)$`, 'u');
const enabledMessages = new Set([
  'bot-credential-input', 'ready', 'new', 'select', 'navigate', 'conversation-draft', 'send', 'draft', 'stop', 'resolve', 'retry', 'resume', 'command', 'verify', 'usage',
  'project-ai-catalog', 'project-configuration', 'project-reload', 'trace', 'logs', 'export-message', 'conversation-takeover', 'conversation-fork',
  'agent-open', 'agent-command', 'queue-edit', 'queue-remove', 'queue-promote', 'queue-cancel-edit', 'queue-run', 'queue-reorder',
  'resource', 'resource-data', 'resource-refresh', 'resource-select', 'resource-bridge', 'resource-method-state', 'resource-method-reply', 'resource-method-close',
  'kanban-refresh', 'kanban-bridge', 'kanban-method-state', 'kanban-method-reply', 'kanban-method-close', 'kanban-page-close', 'kanban-methods', 'kanban-diagnostics',
  'workflow-history', 'workflow-select', 'workflow-output-page', 'workflow-trace', 'workflow-export', 'workflow-run', 'workflow-start', 'workflow-stop',
  'workflow-rename', 'workflow-pin', 'workflow-draft', 'workflow-resume', 'workflow-params', 'workflow-resolve', 'workflow-delete', 'workflow-history-delete', 'workflow-rerun', 'workflow-fork',
  'parameters', 'param-options', 'upload', 'session-action',
]);

/** The relay speaks the project page API. Host controls and filesystem imports stay local. */
export function relayPath(input: RelayRequest): string {
  if (!input.path.startsWith('/') || input.path.startsWith('//') || /[\\\x00-\x20\x7f]/u.test(input.path)) throw new Error('Invalid remote path.');
  const pathname = input.path.split('?', 1)[0]!;
  const decoded = decodeURIComponent(pathname);
  if (/%(?:2f|5c|00)/iu.test(pathname) || decoded.includes('\\') || decoded.split('/').some(part => part === '..' || part === '.')) {
    throw new Error('Invalid remote path.');
  }
  if (['GET', 'HEAD'].includes(input.method) && (pathname === '/' || page.test(pathname) || content.test(pathname) || readEndpoint.test(pathname))) return input.path;
  if (input.privateWorkbench === true && input.method === 'GET' && hostWorkbench.test(input.path)) return input.path;
  if (input.privateTurn === true && input.method === 'POST' && hostBotTurn.test(pathname)) return input.path;
  if (input.method === 'POST' && messageEndpoint.test(pathname)) {
    if (pathname.endsWith('/api/message')) {
      const message = JSON.parse(Buffer.from(input.body ?? '', 'base64').toString('utf8'));
      if (!message || !enabledMessages.has(message.type)) throw new Error('This action is unavailable for a remote project.');
      if (message.type === 'session-action' && !['rename', 'delete', 'export', 'duplicate', 'pin', 'unpin', 'archive', 'restore'].includes(message.action)) {
        throw new Error('This conversation action is unavailable for a remote project.');
      }
    }
    return input.path;
  }
  throw new Error('This route is unavailable for a remote project.');
}

const credentialOperations: readonly BotCredentialUseOperation[] = [
  { id: 'https.get-json', description: 'Read JSON over HTTPS using a credential alias and {url,auth} on the acting user’s linked device.' },
  { id: 'ssh.authenticate', description: 'Check SSH key authentication with {host,username,fingerprint} on the acting user’s linked device.' },
  { id: 'ssh.list-directory', description: 'List an SFTP directory with {host,username,fingerprint,path} on the acting user’s linked device.' },
];

function createCredentialProxy(actor: RemoteActor): BotCredentialHost {
  return async (entryId, action, signal) => {
    if (action.action !== 'use') throw credentialUnavailable();
    if (!credentialOperations.some(operation => operation.id === action.use.operation)) return { status: 'failed', reason: 'invalid-operation' };
    const timeout = AbortSignal.timeout(90_000);
    const response = await fetch(`${actor.serverUrl}/api/remote-projects/${actor.remoteId}/credentials/${entryId}/request`, {
      method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${actor.modelGrant}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(action.use), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }).catch(() => undefined);
    const result = response?.ok ? await response.json().catch(() => undefined) : undefined;
    return parseBotCredentialUseResult(result?.data, action.use) ?? { status: 'failed', reason: 'storage-unavailable' };
  };
}

export async function createRemoteRuntime(directory: string, actor: RemoteActor) {
  const accountKey = hexDigest(JSON.stringify(['remote', actor.serverUrl, actor.remoteId, actor.userId]));
  const dataDir = prepareLocalDirectory(path.join(remoteDataRoot(), 'accounts', accountKey));
  const app = await startWebServer({ projectDir: directory, dataDir, accountKey,
    remoteViewer: { userId: actor.userId, serverUrl: actor.serverUrl, credentialOperations },
    botCredentialHost: createCredentialProxy(actor),
    initialPlatform: { ai: { serverUrl: actor.serverUrl, accessToken: actor.modelGrant } },
  });
  const localUrl = new URL(app.url);
  const capability = new URLSearchParams(localUrl.hash.slice(1)).get('session');
  if (!capability) { await app.close(); throw new Error('Remote runtime could not authenticate.'); }
  return { url: localUrl.origin, capability, close: () => app.close(), turn: app.hostTurn };
}
