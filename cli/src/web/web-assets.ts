import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const webAssets = new Map<string, string>([
  ['/assets/theme.css', 'text/css'],
  ['/assets/codicons/codicon.css', 'text/css'],
  ['/assets/codicons/codicon.ttf', 'font/ttf'],
]);
for (const app of ['workflow-ui', 'workflow-workspace', 'kanban-workspace', 'resource-preview']) {
  webAssets.set(`/assets/${app}.js`, 'application/javascript');
  webAssets.set(`/assets/${app}.css`, 'text/css');
}

function preferredEncodings(header: string | undefined): ('br' | 'gzip' | 'identity')[] {
  const weights = new Map<string, number>();
  for (const entry of header?.split(',') ?? []) {
    const match = /^\s*(br|gzip|identity|\*)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/iu.exec(entry);
    if (match) weights.set(match[1]!.toLowerCase(), Number(match[2] ?? 1));
  }
  const wildcard = weights.get('*');
  const quality = (encoding: string) => weights.get(encoding) ?? (encoding === 'identity' ? (wildcard === 0 ? 0 : 1) : wildcard ?? 0);
  return (['br', 'gzip', 'identity'] as const).filter(encoding => quality(encoding) > 0)
    .sort((a, b) => quality(b) - quality(a));
}

export async function serveWebAsset(root: string, pathname: string, request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  const type = webAssets.get(pathname);
  if (!type) return false;
  const file = path.join(root, pathname.slice('/assets/'.length));
  const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' };
  for (const encoding of preferredEncodings(request.headers['accept-encoding'])) {
    const variant = encoding === 'identity' ? file : `${file}.${encoding === 'br' ? 'br' : 'gz'}`;
    const content = await readFile(variant).catch(error => {
      if (encoding === 'identity' || error.code !== 'ENOENT') throw error;
    });
    if (content) {
      response.writeHead(200, { ...headers, 'Content-Length': content.length, ...(encoding !== 'identity' && { 'Content-Encoding': encoding }) });
      response.end(request.method === 'HEAD' ? undefined : content);
      return true;
    }
  }
  response.writeHead(406, { Vary: headers.Vary, 'Cache-Control': 'no-store' }).end();
  return true;
}
