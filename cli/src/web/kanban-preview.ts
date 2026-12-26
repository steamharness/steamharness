import { randomBytes } from 'node:crypto';
import { lstat, realpath, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { EmbeddedBoardChannel } from '@steamharness/kanban-project';
import type { ProjectImports } from '@steamharness/project-manifest';
import { createKanbanContentSecurityPolicy, encodeKanbanAssetUrlPath, injectKanbanBridge, isSafeKanbanPublicAssetPath, readKanbanAssetMimeType, type KanbanArtifactConfig, type KanbanInjectedConfiguration } from '@steamharness/kanban-project';

function injectTheme(html: string, nonce: string): string {
  // Editor themes can differ from the OS preference of nested Electron frames.
  const script = `<script nonce=${JSON.stringify(nonce)}>(() => {
    addEventListener('message', event => {
      const message = event.data;
      if (event.source !== parent || message?.nonce !== ${JSON.stringify(nonce)} || message.type !== 'steamharness:kanban-theme' || !['light', 'dark'].includes(message.theme)) return;
      document.documentElement.dataset.theme = message.theme;
      document.documentElement.style.colorScheme = message.theme;
      dispatchEvent(new CustomEvent('steamharness:kanban-theme-change', { detail: { theme: message.theme } }));
    });
  })();</script>`;
  const head = /<head(?:\s[^>]*)?>/i.exec(html);
  if (!head || head.index === undefined) { return `${html}${script}`; }
  const index = head.index + head[0].length;
  return `${html.slice(0, index)}${script}${html.slice(index)}`;
}

export class KanbanPreview {
  readonly nonce = randomBytes(24).toString('base64url');
  constructor(private readonly projectRoot: string, readonly artifact: KanbanArtifactConfig, private readonly configuration: () => KanbanInjectedConfiguration,
    private readonly embedded?: EmbeddedBoardChannel, private readonly imports?: ProjectImports, private readonly card = false) {}
  get url(): string { return `/kanban/${this.nonce}/${encodeKanbanAssetUrlPath(this.artifact.entry)}`; }
  private redeemed = false;
  async asset(url: URL, frameNavigation = false): Promise<{ content: Buffer | string; headers: Record<string, string> } | undefined> {
    const prefix = `/kanban/${this.nonce}/`;
    if (!url.pathname.startsWith(prefix)) { return; }
    try {
      const asset = decodeURIComponent(url.pathname.slice(prefix.length));
      if (asset.includes('\\') || !isSafeKanbanPublicAssetPath(asset, this.artifact.entry)) { return; }
      if (this.embedded && asset !== this.artifact.entry && asset.toLowerCase() === this.artifact.entry.toLowerCase()) return;
      if ((this.embedded || this.card) && asset === this.artifact.entry) {
        if (this.redeemed || !frameNavigation) return;
        this.redeemed = true;
      }
      const projectRoot = await realpath(this.projectRoot);
      let artifactRoot = projectRoot;
      if (this.artifact.artifactDir !== '.') {
        for (const segment of this.artifact.artifactDir.split('/')) { artifactRoot = path.join(artifactRoot, segment); if ((await lstat(artifactRoot)).isSymbolicLink()) { return; } }
      }
      let filename = artifactRoot;
      for (const segment of asset.split('/')) { filename = path.join(filename, segment); if ((await lstat(filename)).isSymbolicLink()) { return; } }
      const canonical = await realpath(filename), relative = path.relative(artifactRoot, canonical);
      if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) { return; }
      const info = await stat(canonical);
      if (!info.isFile() || info.size > 20 * 1024 * 1024) { return; }
      const headers = { 'Content-Type': readKanbanAssetMimeType(asset), 'Content-Security-Policy': `${createKanbanContentSecurityPolicy(this.nonce)}; form-action 'none'; frame-ancestors 'self' vscode-webview: vscode-file: https://*.vscode-cdn.net https://*.vscode-webview.net http://127.0.0.1:* http://localhost:*`, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
      if ((this.embedded || this.card) && asset === this.artifact.entry) {
        // Opaque ancestors cannot match 'self'. Only a one-use sandbox navigation may load this document.
        headers['Content-Security-Policy'] = `${createKanbanContentSecurityPolicy(this.nonce)}; sandbox allow-scripts; form-action 'none'`;
        return {headers, content: injectKanbanBridge(injectTheme(await readFile(canonical, 'utf8'),this.nonce), this.configuration(), this.nonce, this.embedded, this.imports, !this.card)};
      }
      return { headers, content: asset === this.artifact.entry ? injectKanbanBridge(injectTheme(await readFile(canonical, 'utf8'), this.nonce), this.configuration(), this.nonce, undefined, this.imports, true) : await readFile(canonical) };
    } catch { return; }
  }
}
