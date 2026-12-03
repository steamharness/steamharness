import * as vscode from 'vscode';
import { constants, createDecipheriv, createHash, generateKeyPair, privateDecrypt, randomUUID, type KeyObject } from 'node:crypto';
import { localAccountDirectory } from '@steamharness/project-manifest/node';
import { parseBotCredentialCaptureReceipt } from '../../../../harness/src/types/bot-credential';
import type { WebBotCredentialAccess, WebBotCredentialRequest } from '../../../upstream/vscode/src/vs/workbench/common/studioBotCredentialShape';
import { t } from './localization';
import type { BotCredentialTarget } from './bot-credential-list';
import { botCredentialKinds, MAX_BOT_CREDENTIAL_BYTES, parseStoredBotCredential, resolveBotCredentialNamespaces, validBotCredentialName,
  type BotCredentialResult, type BotCredentialSlot, type BotCredentialSummary } from './bot-credential-vault';

const unavailable = () => new Error('Browser Bot credential storage is unavailable.');
export const credentialKeyPair = () => new Promise<{ publicKey: KeyObject; privateKey: KeyObject }>((resolve, reject) => {
  generateKeyPair('rsa', { modulusLength: 2048 }, (error, publicKey, privateKey) => error ? reject(error) : resolve({ publicKey, privateKey }));
});

export function openCredentialEnvelope(reply: unknown, privateKey: KeyObject, id: string): string | undefined | null {
  if (!reply || typeof reply !== 'object') throw unavailable();
  const { status, iv, key, data } = reply as Record<string, unknown>;
  if (status === 'missing') return;
  if (status === 'invalid') return null;
  if (status !== 'sealed' || typeof iv !== 'string' || iv.length !== 16 || typeof key !== 'string' || key.length !== 344
    || typeof data !== 'string' || data.length > 4 * Math.ceil((MAX_BOT_CREDENTIAL_BYTES + 16) / 3)) throw unavailable();
  const label = Buffer.from(id);
  const wrapped = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256', oaepLabel: label }, Buffer.from(key, 'base64'));
  try {
    const ciphertext = Buffer.from(data, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', wrapped, Buffer.from(iv, 'base64'), { authTagLength: 16 });
    decipher.setAAD(label); decipher.setAuthTag(ciphertext.subarray(-16));
    const plain = decipher.update(ciphertext.subarray(0, -16));
    try { decipher.final(); return plain.toString('utf8'); }
    finally { plain.fill(0); }
  } finally { wrapped.fill(0); }
}

export interface BrowserBotCredentialVault {
  authorized(): Promise<boolean>;
  available(): Promise<boolean>;
  list(signal: AbortSignal): Promise<BotCredentialSummary[]>;
  readForUse(slot: BotCredentialSlot, signal: AbortSignal): Promise<ReturnType<typeof parseStoredBotCredential>>;
  capture(slot: BotCredentialSlot, signal: AbortSignal): Promise<BotCredentialResult>;
}

/** The extension authorizes the scope. All credential input and storage stay in the browser. */
export function registerWebBotCredentialManagement(context: vscode.ExtensionContext, currentOwner: () => string | null) {
  let generation = 0;
  let session: { id: string; dispose(): void; authorized(): Promise<boolean>; prefix: string } | undefined;
  const requests = new Map<string, { authorized(): Promise<boolean>; access: WebBotCredentialAccess }>();
  const storageAvailable = async () => await vscode.commands.executeCommand<boolean>('studio.internalCanPersistWebBotCredentials') === true;
  const authorized = async (target: BotCredentialTarget, owner: string | null, signal: AbortSignal) => {
    const allowed = () => !signal.aborted && vscode.workspace.isTrusted && currentOwner() === owner;
    return allowed() && await target.recheck() && allowed();
  };
  async function prefixFor(target: BotCredentialTarget, owner: string | null) {
    const [primary] = await resolveBotCredentialNamespaces(localAccountDirectory(owner ?? 'local'), target.scope);
    return `web-bot-credentials:v1:${createHash('sha256').update(JSON.stringify([owner, primary])).digest('hex')}:`;
  }
  const close = (id?: unknown) => {
    if (!session || id !== undefined && session.id !== id) return;
    const active = session;
    session = undefined;
    active.dispose();
  };
  context.subscriptions.push({ dispose: () => close() }, vscode.commands.registerCommand('studio.internalWebBotCredentialScope', async (id: unknown) => {
    const active = session;
    if (active && active.id === id && await active.authorized() && session === active) return active.prefix;
  }), vscode.commands.registerCommand('studio.internalCloseWebBotCredentials', (id: unknown) => {
    if (typeof id === 'string') close(id);
  }), vscode.commands.registerCommand('studio.internalWebBotCredentialAccess', async (id: unknown) => {
    if (typeof id !== 'string') return;
    const active = requests.get(id);
    if (active && await active.authorized() && requests.get(id) === active) return active.access;
  }));

  async function open(target: BotCredentialTarget, owner: string | null, lifetime: AbortSignal, outlet?: string): Promise<void> {
    const opening = ++generation;
    const controller = new AbortController(), signal = AbortSignal.any([lifetime, controller.signal]);
    const authorize = () => authorized(target, owner, signal);
    if (!await authorize() || !await storageAvailable()) {
      throw new Error(t('System-protected credential storage is unavailable. No credential was saved.'));
    }
    const prefix = await prefixFor(target, owner);
    const id = randomUUID();
    if (!await authorize() || opening !== generation) return;
    // Only the dialog id and a display label enter the browser command, not a filesystem target.
    close();
    const revoke = () => {
      if (session?.id !== id) return;
      close(id);
      void Promise.resolve(vscode.commands.executeCommand('studio.internalDismissWebBotCredentials', id)).catch(() => undefined);
    };
    signal.addEventListener('abort', revoke, { once: true });
    session = { id, authorized: authorize, prefix, dispose() { signal.removeEventListener('abort', revoke); controller.abort(); } };
    try {
      if (await vscode.commands.executeCommand('studio.internalShowWebBotCredentials', id, target.name, ...(outlet ? [outlet] : [])) === false) throw unavailable();
    }
    catch (error) { close(id); throw error; }
  }

  function vault(target: BotCredentialTarget, owner: string | null, lifetime: AbortSignal): BrowserBotCredentialVault {
    const available = async () => await authorized(target, owner, lifetime) && await storageAvailable();
    async function invoke<T>(signal: AbortSignal, request: WebBotCredentialRequest, read: (value: unknown, id: string) => T): Promise<T> {
      const active = AbortSignal.any([signal, lifetime, AbortSignal.timeout(request.action === 'capture' ? 300_000 : 15_000)]);
      active.throwIfAborted();
      const prefix = await prefixFor(target, owner);
      const authorize = () => authorized(target, owner, active);
      if (requests.size >= 8 || !await authorize()) throw unavailable();
      const id = randomUUID();
      let reject!: (reason: unknown) => void;
      const cancelled = new Promise<never>((_resolve, abort) => { reject = abort; });
      const cancel = () => {
        requests.delete(id);
        reject(active.reason);
        void Promise.resolve(vscode.commands.executeCommand('studio.internalDismissWebBotCredentials', id)).catch(() => undefined);
      };
      requests.set(id, { authorized: authorize, access: { prefix, label: target.name, request } });
      active.addEventListener('abort', cancel, { once: true });
      try {
        const value = await Promise.race([cancelled, vscode.commands.executeCommand('studio.internalRunWebBotCredential', id)]);
        if (!await authorize()) throw unavailable();
        return read(value, id);
      } finally { requests.delete(id); active.removeEventListener('abort', cancel); }
    }
    return {
      authorized: () => authorized(target, owner, lifetime), available,
      list: signal => invoke(signal, { action: 'list' }, value => {
        const result = value as { status?: string; rows?: BotCredentialSummary[] } | undefined;
        if (result?.status !== 'ok' || !Array.isArray(result.rows)) throw unavailable();
        return result.rows.filter(row => row && validBotCredentialName(row.name) && botCredentialKinds.includes(row.kind as typeof botCredentialKinds[number]))
          .map(({ name, kind }) => ({ name, kind }));
      }),
      async readForUse(slot, signal) {
        signal.throwIfAborted();
        const { name, kind } = slot;
        const { publicKey, privateKey } = await credentialKeyPair();
        return invoke(signal, { action: 'read', slot: { name, kind }, publicKey: publicKey.export({ format: 'jwk' }) }, (value, id) => {
          const secret = openCredentialEnvelope(value, privateKey, id);
          return secret === null ? null : parseStoredBotCredential(slot, secret);
        });
      },
      capture: (slot, signal) => {
        if (slot.kind === 'access-key-pair') return Promise.resolve('unavailable');
        return invoke(signal, { action: 'capture', slot: { ...slot, kind: slot.kind } }, reply => {
          if (reply === 'changed') {
            void vscode.window.showWarningMessage(t('The credential changed or was removed. Reopen it before trying again.'));
            return 'declined';
          }
          if (reply === 'busy') return 'busy';
          return parseBotCredentialCaptureReceipt(reply) ?? 'unavailable';
        });
      },
    };
  }
  return { open, vault };
}
