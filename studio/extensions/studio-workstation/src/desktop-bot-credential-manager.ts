import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { credentialKeyPair, openCredentialEnvelope } from './bot-credential-management';
import { botCredentialKinds, validBotCredentialName, type BotCredentialKind, type createBotCredentialVault } from './bot-credential-vault';

type Vault = Pick<ReturnType<typeof createBotCredentialVault>, 'list' | 'snapshot' | 'write' | 'remove'>;
export type DesktopCredentialManager = (vault: Vault, name: string, signal: AbortSignal, allowed: () => Promise<boolean>, outlet?: string) => Promise<'managed' | 'busy' | 'unavailable'>;

/** A native dialog can list metadata and submit new values. It can never read a stored value. */
export function registerDesktopCredentialManager(context: vscode.ExtensionContext): DesktopCredentialManager {
  let session: { id: string; handle(input: unknown): Promise<unknown>; abort(): void } | undefined;
  context.subscriptions.push(vscode.commands.registerCommand('studio.internalDesktopBotCredentialAction', (id: unknown, input: unknown) =>
    session && session.id === id ? session.handle(input) : undefined), { dispose: () => session?.abort() });
  return async (vault, name, parent, allowed, outlet) => {
    if (session) return 'busy';
    const id = randomUUID(), controller = new AbortController(), signal = AbortSignal.any([parent, controller.signal]);
    const active = async () => !signal.aborted && session?.id === id && await allowed() && !signal.aborted && session?.id === id;
    const keys = credentialKeyPair();
    let editing: { name: string; kind: BotCredentialKind; revision: string } | undefined, busy = false;
    async function handle(input: unknown) {
      if (busy || !input || typeof input !== 'object' || signal.aborted) return;
      busy = true;
      try {
        if (!await active()) return;
        const { action, name: alias, kind, envelope } = input as Record<string, unknown>;
        if (action === 'open') { const { publicKey } = await keys; return await active() ? { name, outlet, publicKey: publicKey.export({ format: 'jwk' }) } : undefined; }
        if (action === 'list') { editing = undefined; }
        else {
          if (!validBotCredentialName(alias) || typeof kind !== 'string' || !(kind === 'access-key-pair' || botCredentialKinds.some(value => value === kind))) return { status: 'invalid' };
          const slot = { name: alias, kind: kind as BotCredentialKind };
          if (action === 'prepare') {
            editing = undefined;
            const before = await vault.snapshot(slot, signal);
            if (!before || !await active()) return { status: 'missing' };
            editing = { ...slot, revision: before.revision }; return { status: 'ready' };
          }
          if (action !== 'delete' && action !== 'add' && action !== 'replace' || action === 'add' && kind === 'access-key-pair') return { status: 'invalid' };
          const revision = editing?.name === alias && editing.kind === kind ? editing.revision : undefined;
          if (action !== 'add' && !revision) return { status: 'changed' };
          if (action === 'delete') await vault.remove(slot, signal, revision);
          else {
            const value = openCredentialEnvelope(envelope, (await keys).privateKey, JSON.stringify([id, action, kind, alias]));
            if (typeof value !== 'string' || !await active()) return { status: 'invalid' };
            const saved = await vault.write(slot, value, action === 'replace' ? revision : undefined, signal);
            if (saved.status === 'existing') return { status: 'existing' };
          }
          editing = undefined;
        }
        const rows = await vault.list(signal);
        return await active() ? { status: 'ok', rows } : undefined;
      } catch (error) {
        const code = (error as { code?: string })?.code;
        return { status: code === 'BOT_CREDENTIAL_CHANGED' ? 'changed' : code === 'BOT_CREDENTIAL_TOO_LARGE' ? 'too-large' : 'unavailable' };
      } finally { busy = false; }
    }
    session = { id, handle, abort: () => controller.abort() };
    const dismiss = () => { void Promise.resolve(vscode.commands.executeCommand('studio.internalDismissDesktopBotCredentials', id)).catch(() => undefined); };
    signal.addEventListener('abort', dismiss, { once: true });
    try {
      await keys;
      if (!await active()) return 'unavailable';
      return await vscode.commands.executeCommand<boolean>('studio.internalShowDesktopBotCredentials', id) ? 'managed' : 'unavailable';
    } finally {
      signal.removeEventListener('abort', dismiss); controller.abort(); editing = undefined;
      if (session?.id === id) session = undefined;
    }
  };
}
