import * as vscode from 'vscode';
import { t } from '../../studio-workstation/src/localization';
import { fetchArchive, maxPackageBytes, maxPackages, packageId, verified, type TexPackage } from './texlive';

// The webview only supplies an ID. Resolve both the URL and digest independently
// in the extension host, outside the document and worker trust boundary.
export function packageResources(context: vscode.ExtensionContext) {
  let catalog: Promise<Map<string, TexPackage>> | undefined;
  const readCatalog = async () => {
    const file = vscode.Uri.joinPath(context.extensionUri, 'dist/document-preview/tex/texlive/index.json');
    const packages: TexPackage[] = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(file)));
    return new Map(packages.filter(pkg => !pkg.bundled).map(pkg => [pkg.id, pkg]));
  };
  return (signal: AbortSignal) => {
    const requested = new Set<string>();
    let total = 0;
    return async (id: string): Promise<Uint8Array> => {
      signal.throwIfAborted();
      const unavailable = () => new Error(t('Unable to load preview resources.'));
      if (!packageId.test(id) || requested.has(id) || requested.size >= maxPackages) throw unavailable();
      requested.add(id);
      const packages = await (catalog ??= readCatalog().catch(() => { catalog = undefined; throw unavailable(); }));
      const pkg = packages.get(id);
      if (!pkg || (total += pkg.size) > maxPackageBytes) throw unavailable();
      const cache = vscode.Uri.joinPath(context.globalStorageUri, 'texlive');
      const file = vscode.Uri.joinPath(cache, pkg.sha512 + '.tar.xz');
      const fs = vscode.workspace.fs;
      try {
        if ((await fs.stat(file)).size === pkg.size) {
          const bytes = await fs.readFile(file);
          if (await verified(pkg, bytes)) return bytes;
        }
      } catch { /* No usable cache entry yet. */ }
      signal.throwIfAborted();
      if (!vscode.workspace.isTrusted) throw new Error(t('TeX Live package {0} is not cached. Downloads are disabled in Restricted Mode.', id));
      if (!vscode.workspace.getConfiguration('steamharness.latexPreview').get('downloadPackages', true)) {
        throw new Error(t('TeX Live package {0} is not cached. Enable package downloads in LaTeX Preview settings and refresh.', id));
      }
      const bytes = await fetchArchive('archive/' + pkg.id + '.tar.xz', pkg, signal).catch(() => {
        throw new Error(t('Could not download or verify TeX Live package {0}. Check your connection and refresh the preview.', id));
      });
      signal.throwIfAborted();
      try {
        await fs.createDirectory(cache);
        await fs.writeFile(file, bytes);
      } catch { /* A read-only cache should not prevent this preview. */ }
      return bytes;
    };
  };
}
