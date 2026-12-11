import { StoreDownloadError, storeId } from './store-install.mts';
import { StudioHttpError } from './service-request.mts';

interface StoreImportHost {
  currentStore(): string;
  signedIn(): boolean;
  signIn(): PromiseLike<unknown>;
  importVersion(entryId: string, version?: string): Promise<boolean>;
  warn(message: string): unknown;
  language: string;
}

/** Shared by the desktop protocol and the Store's version links. */
export function storeVersionHandler({ currentStore, signedIn, signIn, importVersion, warn, language }: StoreImportHost) {
  const zh = language.toLowerCase().startsWith('zh');
  return async (entryId: unknown, version?: unknown, origin?: unknown) => {
    if (typeof entryId !== "string" || !storeId.test(entryId)) return;
    // An omitted version may arrive as null across the command transport.
    version ??= undefined;
    if (version !== undefined && (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version))) return;
    if (version === undefined && origin === undefined) return;
    const matchesStore = () => {
      if (origin === undefined || origin === currentStore()) return true;
      void warn(zh ? "该链接来自另一个商店。请先切换到对应的服务器。" : "This link belongs to another Store. Select its server first.");
      return false;
    };
    if (!matchesStore()) return;
    if (!signedIn()) await signIn();
    if (!signedIn() || !matchesStore()) return;
    try { await importVersion(entryId, version); }
    catch (error) {
      const message = error instanceof StoreDownloadError
        ? error.describe(zh)
        : error instanceof StudioHttpError && error.status === 404
          ? (zh ? "当前服务器没有这个商店版本。请在商店选择可用版本，或向分享者索取新链接。" : "This Store version is unavailable. Choose an available release in the Store or ask the sender for a new link.")
          : (zh ? "导入失败。请在启动台的仓库查看下载任务，或重新打开商店版本链接。" : "Import failed. Check the transfer in your Launchpad Library or reopen the Store version link.");
      void warn(message);
    }
  };
}
