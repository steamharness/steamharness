import * as vscode from 'vscode';
import { gt, valid } from 'semver';
import { accountRequest } from './service-request.mts';
import type { AccountController } from './workflow-auth';
import { locale, t } from './localization';
import { normalizeProjectServerUrl } from './workflow-auth-client';
import { developmentExtensionSource } from './store-source.mts';
import { registerFilePreviewOffers } from './file-preview-offers';
import { PreviewTransferError, PreviewTransfers, type PreviewDownload } from './preview-transfers';
import { compatible, fetchStoreBytes, readStoreBytes, installVerified, isBoundPreview, isStorePackage, isTrustedPackage, officialId, packageId, type StorePackage } from './store-extension-package';
import type { PreviewExtension, PreviewExtensionState } from './settings-types';

declare const __STEAMHARNESS_STORE_VERIFY_KEY__: string;
const pinnedKey = (typeof __STEAMHARNESS_STORE_VERIFY_KEY__ !== 'undefined' && __STEAMHARNESS_STORE_VERIFY_KEY__) || process.env.STEAMHARNESS_STORE_VERIFY_KEY || '';

export function registerStoreExtensions(context: vscode.ExtensionContext, getServer: () => string,
  account: Pick<AccountController, 'getConnection' | 'getStoreScopeKey' | 'onDidChange'>): void {
  const source = () => {
    const server = normalizeProjectServerUrl(getServer());
    const local = developmentExtensionSource(server);
    return { server, base: `${local?.server ?? server}/api/store/extensions`, key: local?.key ?? pinnedKey };
  };
  const loaded = (id: string): string | undefined => vscode.extensions.getExtension(id)?.packageJSON.version;
  // The extension host can still be using a previous version after a VSIX update.
  const versions = (ids: string[]) => vscode.commands.executeCommand<Record<string, string>>('studio.internalInstalledPreviewVersions', ids)
    .then(result => result, () => undefined);
  const previewVersion = async (id: string) => (await versions([id]))?.[id] ?? loaded(id);
  const active = new Set<string>();
  const transfers = new PreviewTransfers();
  const json = async (url: string, signal?: AbortSignal) => {
    const timeout = AbortSignal.timeout(12_000);
    return JSON.parse((await fetchStoreBytes(url, 2 * 1024 * 1024, signal ? AbortSignal.any([signal, timeout]) : timeout)).toString()).data;
  };
  function blocked(p: StorePackage, key: string): string | undefined {
    if (!isTrustedPackage(p,key)) return t('The extension signature is not trusted.');
    if (!compatible(p, vscode.version, vscode.env.uiKind === vscode.UIKind.Web)) return t('Not compatible with this Studio version or platform.');
  }
  async function list(): Promise<PreviewExtensionState> {
    const items = new Map<string, PreviewExtension>();
    let error: string | undefined;
    try {
      const { server, base, key } = source(), result = await json(base + '/bindings');
      const current = source();
      if (server !== current.server || base !== current.base || key !== current.key || !Array.isArray(result.items)) throw new Error();
      for (const p of result.items) {
        if (!isStorePackage(p) || !isBoundPreview(p)) {
          error = t('Unable to refresh Store previews. Installed extensions are still available.');
          continue;
        }
        const reason = blocked(p, key);
        items.set(p.extensionId, { extensionId: p.extensionId, entryId: p.entryId, releaseId: p.releaseId,
          title: locale() === 'zh-CN' && p.titleZh || p.title, formats: p.formats, size: p.size,
          version: p.version, capability: p.capability, blocked: reason });
      }
    } catch { error = t('Unable to refresh Store previews. Installed extensions are still available.'); }
    for (const extension of vscode.extensions.all) {
      if (!officialId.test(extension.id) || items.has(extension.id) || !extension.id.endsWith('-preview')) continue;
      const manifest = extension.packageJSON;
      const editors = manifest.contributes?.customEditors;
      const formats: string[] = [];
      for (const editor of Array.isArray(editors) ? editors : []) {
        for (const selector of Array.isArray(editor?.selector) ? editor.selector : []) {
          const pattern = selector?.filenamePattern;
          if (typeof pattern === 'string' && /^\*\.[a-z0-9_-]{1,20}$/i.test(pattern)) formats.push(pattern.slice(1));
        }
      }
      items.set(extension.id,{ extensionId: extension.id, title: manifest.displayName || extension.id, formats, installed: manifest.version });
    }
    const installed = items.size ? await versions([...items.keys()]) : undefined;
    for (const item of items.values()) {
      const runtime = loaded(item.extensionId);
      item.installed = installed?.[item.extensionId] ?? runtime ?? item.installed;
      if (runtime && runtime !== item.installed) item.loadedVersion = runtime;
      if (item.installed && valid(item.installed) && item.version) item.updateAvailable = gt(item.version, item.installed);
    }
    return { items: [...items.values()], error };
  }
  async function run(input: { action: string; entryId?: string; releaseId?: string; extensionId?: string; capability?: string; format?: string },
    label?: (message: string) => void, retryId?: string): Promise<boolean> {
    if (input.action === 'uninstall') {
      const id = input.extensionId;
      if (typeof id !== 'string' || !officialId.test(id) || !await previewVersion(id)) throw new Error();
      if (!id.endsWith('-preview')) {
        if (typeof input.entryId !== 'string' || !packageId.test(input.entryId) || typeof input.releaseId !== 'string' || !packageId.test(input.releaseId)) throw new Error();
        const { base, key } = source();
        const p = await json(`${base}/${input.entryId}/releases/${input.releaseId}`);
        if (!isStorePackage(p) || p.extensionId !== id || !isBoundPreview(p) || !isTrustedPackage(p,key)) throw new Error();
      }
      const confirm = t('Uninstall');
      if (await vscode.window.showWarningMessage(t('Uninstall {0}?', id), { modal: true }, confirm) !== confirm) return false;
      await vscode.commands.executeCommand('workbench.extensions.uninstallExtension',id); return true;
    }
    const { entryId, releaseId } = input;
    if (typeof entryId !== 'string' || typeof releaseId !== 'string' || !packageId.test(entryId) || !packageId.test(releaseId)) throw new Error();
    const { server, base: origin, key } = source(), url = `${origin}/${entryId}/releases/${releaseId}`;
    const scope = account.getStoreScopeKey();
    const changed = () => {
      const next = source();
      return server !== next.server || origin !== next.base || key !== next.key;
    };
    const p: StorePackage = await json(url);
    if (changed() || !isStorePackage(p) || p.entryId !== entryId || p.releaseId !== releaseId) throw new Error();
    const current = () => !changed() && (p.category !== 'preview' || scope === account.getStoreScopeKey());
    if (!current() || retryId && p.category !== 'preview') return false;
    if (input.action === 'preview' && (!isBoundPreview(p) || p.capability !== input.capability || input.extensionId !== p.extensionId
      || input.format !== undefined && !p.formats.includes(input.format))) throw new Error();
    const reason = blocked(p, key);
    if (reason) throw new Error(reason);
    // Only send the session to the selected account Server, after signature
    // verification. Built-in previews and alternate dev feeds remain anonymous.
    const auth = p.priceCents ? accountRequest(account) : undefined;
    if (auth && (auth.origin !== server || new URL(url).origin !== auth.origin)) throw new Error();
    const installed = p.category === 'preview' ? await previewVersion(p.extensionId) : undefined;
    if (!current()) return false;
    if (installed === p.version && (input.action === 'preview' || retryId)) {
      if (loaded(p.extensionId) !== installed) void vscode.window.showInformationMessage(t('Preview installed. Reload Studio to open the preview.'));
      return false;
    }
    const previousVersion = installed !== p.version ? installed : undefined;
    const upgrade = previousVersion && valid(previousVersion) && gt(p.version, previousVersion);
    const confirm = upgrade ? t('Update') : previousVersion ? t('Switch to {0}', p.version) : t('Install');
    const prompt = upgrade ? t('Update {0} from v{1} to v{2}?', p.extensionId, previousVersion, p.version)
      : previousVersion ? t('Switch {0} from v{1} to v{2}?', p.extensionId, previousVersion, p.version)
      : t('Install {0} v{1}?', p.extensionId, p.version);
    if (await vscode.window.showWarningMessage(prompt, {
      modal: true, detail: t('Source: {0}. Extensions can access local files and run code.',origin),
    },confirm) !== confirm || !current()) return false;
    const download = async (progress?: PreviewDownload) => {
      const timeout = AbortSignal.timeout(120_000);
      const signal = progress ? AbortSignal.any([progress.signal, timeout]) : timeout;
      const bytes = auth
        ? await readStoreBytes(await auth.fetch(new URL(url).pathname + '/download', { signal }), p.size, progress?.received)
        : await fetchStoreBytes(url + '/download', p.size, signal, progress?.received);
      auth?.check();
      progress?.verifying();
      const latest: StorePackage = await json(url, progress?.signal);
      auth?.check();
      if (!current() || !isTrustedPackage(latest,key) || latest.signature !== p.signature
        || input.action === 'preview' && (!isBoundPreview(latest) || latest.capability !== p.capability)) throw new Error();
      await installVerified(p,key,bytes, file => {
        auth?.check();
        if (!current()) throw new Error();
        progress?.installing();
        return vscode.commands.executeCommand('workbench.extensions.installExtension',vscode.Uri.file(file));
      });
      if (previousVersion && await previewVersion(p.extensionId) !== p.version) {
        throw new PreviewTransferError(t('Could not confirm the update to v{0}. Refresh File Previews to check the installed version.', p.version));
      }
    };
    if (p.category === 'preview') {
      return transfers.download(p, { id: retryId, scope, previousVersion, current, install: download, retry: id => change(input, undefined, id), label });
    }
    await download();
    return true;
  }
  async function change(input: Parameters<typeof run>[0], label?: (message: string) => void, retryId?: string): Promise<boolean> {
    if (!['install','preview','uninstall'].includes(input?.action)) return false;
    const id = input.entryId ?? input.extensionId;
    if (typeof id !== 'string' || active.has(id)) return false;
    active.add(id);
    try { return await run(input, label, retryId); }
    catch (error) {
      const reason = error instanceof PreviewTransferError || error instanceof Error && [t('The extension signature is not trusted.'), t('Not compatible with this Studio version or platform.')].includes(error.message)
        ? error.message : t('Cannot change the extension. Refresh and try again.');
      void vscode.window.showErrorMessage(reason);
      throw new Error(reason);
    }
    finally { active.delete(id); }
  }
  context.subscriptions.push(vscode.commands.registerCommand('studio.internalStoreExtension', (input, label) =>
    input?.action === 'list' ? list() : change(input, typeof label === 'function' ? label : undefined)),
    transfers, account.onDidChange(() => transfers.refresh()),
    vscode.commands.registerCommand('studio.internalControlPreviewTransfer', transfers.control));
  registerFilePreviewOffers(context, () => {
    const { base, key } = source();
    return key ? `${base}\n${key}` : '';
  }, list, (item, label) => change({ ...item, action: 'preview' }, label));
}
