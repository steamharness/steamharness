import { createServer, request, type OutgoingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { localEntryDirectory } from '@steamharness/project-manifest/node';
import { createLocalActivityWriter } from '../../../../cli/src/web/local-activity';
import type { Project } from './workflow-types';

// Keep the pinned project runtime and its checks. Adapt only the legacy entry page.
const appearanceAsset = '/studio-project-appearance.js';
interface EntryPage {
  script: Buffer;
  style: Buffer;
  workflow?: boolean;
  kanban?: { project: Pick<Project, 'id' | 'entryId' | 'folderPath'>; storage: string; signal: AbortSignal };
}

export async function startLegacyLocalFrame(origin: URL, hideAccount = true, appearanceScript?: Buffer, page?: EntryPage) {
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || !origin.port) throw new Error('Invalid local CLI address.');
  // The caller remaps its frame URL to this listener after startup.
  const { hostname, port } = origin;
  const entryAsset = `${origin.pathname}assets/${page?.kanban ? 'kanban-workspace' : page?.workflow ? 'workflow-workspace' : 'workflow-ui'}`;
  const board = page?.kanban;
  const directory = board && localEntryDirectory(board.storage, board.project.id, board.project.entryId);
  let activity: ReturnType<typeof createLocalActivityWriter> | undefined;
  let disposed = false;
  // Pre-launch CLIs do not publish board activity. Keep one account-scoped lease
  // for this specific view, separate from all the CLI's task leases.
  const setBoardRunning = (running: boolean) => {
    if (!running) {
      void activity?.close().catch(() => undefined);
      activity = undefined;
    } else if (!disposed && board && directory && !activity && !board.signal.aborted) {
      const { id, entryId, folderPath } = board.project;
      activity = createLocalActivityWriter(directory, { id, entryId, projectType: 'kanban', projectDirectory: folderPath },
        () => ({ runs: [], queued: 0, kanbanRunning: true }), message => console.warn(message));
      activity.changed();
    }
  };
  const server = createServer((incoming, outgoing) => {
    const pathname = incoming.url?.split('?', 1)[0] ?? '';
    if (page && incoming.method === 'GET' && (pathname === `${entryAsset}.js` || pathname === `${entryAsset}.css`)) {
      const script = pathname.endsWith('.js');
      outgoing.writeHead(200, { 'content-type': script ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8',
        'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
      outgoing.end(script ? page.script : page.style);
      return;
    }
    if (appearanceScript && pathname === appearanceAsset && incoming.method === 'GET') {
      outgoing.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
      outgoing.end(appearanceScript);
      return;
    }
    const entryPage = (hideAccount || !!appearanceScript) && incoming.method === 'GET' && /^\/entries\/[a-zA-Z0-9_-]+\/$/u.test(pathname);
    const upstream = request({ hostname, port, path: incoming.url, method: incoming.method,
      headers: { ...incoming.headers, ...(entryPage ? { 'accept-encoding': 'identity' } : {}) } }, response => {
      response.on('error', () => outgoing.destroy());
      if (!entryPage || response.statusCode !== 200 || !response.headers['content-type']?.startsWith('text/html') || response.headers['content-encoding']) {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 256_000) response.destroy(new Error('CLI entry page is too large.'));
        else chunks.push(chunk);
      });
      response.once('end', () => {
        const html = Buffer.concat(chunks).toString('utf8').replace('</head>',
          (hideAccount ? '<style>#web-account,#account-dialog,#parameter-login{display:none!important}</style>' : '')
          + (appearanceScript ? `<script src="${appearanceAsset}" defer></script>` : '') + '</head>');
        const headers: OutgoingHttpHeaders = { ...response.headers, 'content-length': Buffer.byteLength(html) };
        delete headers.etag;
        delete headers['transfer-encoding'];
        outgoing.writeHead(200, headers);
        outgoing.end(html);
      });
    });
    upstream.on('error', () => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end(); });
    outgoing.once('close', () => upstream.destroy());
    incoming.pipe(upstream);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    board?.signal.removeEventListener('abort', dispose);
    setBoardRunning(false);
    server.close();
    server.closeAllConnections();
  };
  if (board?.signal.aborted) { dispose(); board.signal.throwIfAborted(); }
  board?.signal.addEventListener('abort', dispose, { once: true });
  return { port: (server.address() as AddressInfo).port, setBoardRunning, dispose };
}
