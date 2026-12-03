import * as vscode from 'vscode';
import { createHmac, randomBytes } from 'node:crypto';
import { parseBotCredentialUseResult } from '../../../../harness/src/types/bot-credential-use';
import { t } from './localization';
import { resolveBotCredentialNamespaces, createBotCredentialVault, readPickedSshKey, structuredCredentialFields,
  type BotCredentialAction, type BotCredentialResult, type BotCredentialSlot } from './bot-credential-vault';
import type { Project } from './workflow-types';
import { botCredentialTransports, prepareBotCredentialOperation } from './bot-credential-operations';
import { containsCredentialValue } from './bot-credential-network';
import { botCredentialKindLabel, canAccessBotCredentialStorage } from './bot-credential-metadata';
import { readUserSettings } from './user-settings';
import type { BrowserBotCredentialVault } from './bot-credential-management';
import type { DesktopCredentialManager } from './desktop-bot-credential-manager';

type CredentialInputOptions = Pick<vscode.InputBoxOptions, 'title' | 'prompt' | 'placeHolder' | 'password' | 'ignoreFocusOut'> & {
  validateInput?(value: string): string | undefined;
};
type CredentialProject = Pick<Project, 'id' | 'folderPath'> & {
  assistant?: Pick<NonNullable<Project['assistant']>, 'workdir'>;
  folderBot?: Pick<NonNullable<Project['folderBot']>, 'id' | 'directory' | 'permissionCeiling'>;
};

function showCredentialInput(options: CredentialInputOptions, token: vscode.CancellationToken): Promise<string | undefined> {
  if (token.isCancellationRequested) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const input = vscode.window.createInputBox();
    input.title = options.title;
    input.prompt = options.prompt;
    input.placeholder = options.placeHolder;
    input.password = options.password ?? false;
    input.ignoreFocusOut = options.ignoreFocusOut ?? false;
    const listeners = [
      ...(options.validateInput ? [input.onDidChangeValue(value => { input.validationMessage = value ? options.validateInput?.(value) : undefined; })] : []),
      input.onDidAccept(() => {
        if (token.isCancellationRequested) { finish(); return; }
        const value = input.value;
        const message = options.validateInput?.(value);
        if (message) input.validationMessage = message;
        else finish(value);
      }),
      input.onDidHide(() => finish()),
      token.onCancellationRequested(() => finish()),
    ];
    function finish(value?: string) {
      for (const listener of listeners) listener.dispose();
      input.value = '';
      input.dispose();
      resolve(value);
    }
    input.show();
  });
}

export function createBotCredentialInteraction(context: vscode.ExtensionContext, transports = botCredentialTransports, accountDirectory = () => context.globalStorageUri.fsPath, manage?: DesktopCredentialManager) {
  let opening = false;
  // Memory only, fenced by the Studio CLI host lease and the current vault contents.
  const approvals = new WeakMap<AbortSignal, Map<string, string>>();
  const fingerprintKey = randomBytes(32);
  return async (project: CredentialProject, entryId: string, label: string, request: BotCredentialAction, signal: AbortSignal, lifetime?: AbortSignal,
    authorize?: () => Promise<boolean>, browserVault?: BrowserBotCredentialVault, outlet?: string): Promise<BotCredentialResult> => {
    const canPersist = async () => await (browserVault?.available() ?? canAccessBotCredentialStorage(context)) && (!authorize || await authorize());
    const publicCommand = request.action === 'use' && request.use.operation === 'command.run' && request.use.name === undefined;
    const canExecute = publicCommand ? async () => vscode.workspace.isTrusted && !signal.aborted && !lifetime?.aborted
      && (!authorize || await authorize()) && (!browserVault || await browserVault.authorized()) : canPersist;
    const reuse = request.action === 'use' && request.approval?.mode === 'reuse';
    const auto = request.action === 'use' && request.approval?.mode === 'auto';
    const metadata = request.action === 'use' && request.use.operation === 'vault.list';
    const silent = reuse || auto || metadata;
    const grants = lifetime && !lifetime.aborted ? approvals.get(lifetime) : undefined;
    if (reuse && !grants?.size) return 'approval-required';
    if (!silent && opening) return 'busy';
    if (!silent) opening = true;
    const cancellation = new vscode.CancellationTokenSource();
    const abort = () => cancellation.cancel();
    signal.addEventListener('abort', abort, { once: true });
    const queryBlock = (): BotCredentialResult | undefined => {
      if (request.action !== 'use') return;
      const policy = readUserSettings().agent.permissionPolicy;
      const ceiling = project.folderBot?.permissionCeiling;
      if (policy === 'read-only' || ceiling === 'read-only') return { status: 'failed', reason: 'blocked-policy' };
      if (auto && (policy !== 'auto' || ceiling === 'workspace')) return 'approval-required';
    };
    try {
      signal.throwIfAborted();
      const blocked = queryBlock();
      if (blocked) return blocked;
      if (!await canExecute()) {
        if (reuse) return 'approval-required';
        if (auto || metadata) return { status: 'failed', reason: 'storage-unavailable' };
        if (!outlet) void vscode.window.showWarningMessage(request.action === 'use' ? t('System-protected credential storage is unavailable. No query was sent.')
          : t('System-protected credential storage is unavailable. No credential was saved.'));
        return 'unavailable';
      }
      const profile = accountDirectory();
      const namespaces = await resolveBotCredentialNamespaces(profile, { projectId: project.id, entryId, projectDirectory: project.folderPath,
        instanceId: project.folderBot?.id, workdir: project.folderBot?.directory ?? project.assistant?.workdir });
      const vault = createBotCredentialVault(context.secrets, profile, namespaces, canPersist);
      if (request.action === 'manage') return manage && !browserVault ? await manage(vault, label, signal, canPersist, outlet) : 'unavailable';
      const reader = browserVault ?? vault;
      signal.throwIfAborted();
      const title = t('Bot credentials: {0}', label);
      if (request.action === 'use') {
        const { use, approval } = request;
        let hosted: ReturnType<typeof prepareBotCredentialOperation>;
        try { hosted = prepareBotCredentialOperation(use, transports); }
        catch { return { status: 'failed', reason: 'invalid-operation' }; }
        if ('list' in hosted) {
          const query = hosted.query;
          const matches = (await reader.list(signal)).filter(item => !query || item.name.includes(query));
          const blocked = queryBlock();
          return blocked ?? { status: 'ok', data: { credentials: matches.slice(0, 100), total: matches.length } };
        }
        const cwd = project.folderBot?.directory ?? project.assistant?.workdir ?? project.folderPath;
        let approvedCommit: string | undefined;
        try { approvedCommit = await hosted.verifyTarget?.(cwd, signal); }
        catch { return { status: 'failed', reason: 'target-blocked' }; }
        // Workspace command use is per call. Auto Approve is a separate host policy.
        if (reuse && hosted.delivery === 'command') return 'approval-required';
        const grantKey = approval && approval.mode !== 'auto' && lifetime && !lifetime.aborted && hosted.delivery !== 'command'
          ? JSON.stringify([approval.scopeId, namespaces[0], use.name, use.operation, hosted.binding]) : undefined;
        const approved = grantKey && grants?.get(grantKey);
        let allowConversation = false;
        if (reuse) {
          if (!approved) return 'approval-required';
        } else if (!auto) {
          const { target } = hosted;
          const detail = approvedCommit ? `${hosted.detail} · ${approvedCommit}` : hosted.detail;
          const choices = [{ label: t('Allow once'), description: target, detail, conversation: false }];
          if (grantKey) choices.push({ label: t('Allow for this conversation'), description: target, detail, conversation: true });
          const selected = await vscode.window.showQuickPick(choices, { title: t('Use {0} for {1}', use.name ?? use.operation, label), ignoreFocusOut: true }, cancellation.token);
          if (!selected) return { status: 'declined' };
          allowConversation = selected.conversation;
        }
        signal.throwIfAborted();
        const beforeRead = queryBlock();
        if (beforeRead) return beforeRead;
        const stored = await Promise.all(hosted.slots.map(slot => reader.readForUse(slot, signal)));
        const ready = stored.every(value => value !== null && value !== undefined);
        const fingerprint = grantKey && ready ? createHmac('sha256', fingerprintKey)
          .update(JSON.stringify(stored.map(value => typeof value === 'object' && value !== null ? Object.keys(value).sort().map(key => [key, value[key]]) : value))).digest('hex') : undefined;
        if (reuse && (lifetime?.aborted || fingerprint !== approved)) {
          if (grantKey && grants?.get(grantKey) === approved) grants?.delete(grantKey);
          return 'approval-required';
        }
        if (stored.includes(undefined)) return { status: 'missing' };
        if (!ready) return { status: 'failed', reason: 'invalid-credential' };
        if (!await canExecute()) return { status: 'denied', reason: 'blocked-policy' };
        signal.throwIfAborted();
        const beforeQuery = queryBlock();
        if (beforeQuery) return beforeQuery;
        const values = stored.filter(value => value != null);
        const raw = await hosted.run(values, signal, cwd, approvedCommit);
        if (!await canExecute()) return { status: 'denied', reason: 'blocked-policy' };
        signal.throwIfAborted();
        const afterQuery = queryBlock();
        // A policy change after execution must not trigger a second run through the approval fallback.
        if (afterQuery) return { status: 'denied', reason: 'blocked-policy' };
        let result = parseBotCredentialUseResult(raw, use) ?? { status: 'failed' as const };
        if (result.status === 'ok' && containsCredentialValue(result.data, values.flatMap(value => typeof value === 'string' ? [value] : Object.values(value)))) {
          result = { status: 'failed', reason: 'unsafe-response' };
        }
        if (allowConversation && grantKey && fingerprint && lifetime && !lifetime.aborted && !signal.aborted && result.status !== 'missing-fields') {
          const current = approvals.get(lifetime) ?? new Map<string, string>();
          current.delete(grantKey);
          current.set(grantKey, fingerprint);
          if (current.size > 128) current.delete(current.keys().next().value!);
          approvals.set(lifetime, current);
        }
        return result;
      }
      const valueFor = async (slot: BotCredentialSlot): Promise<string | undefined> => {
        const inputTitle = slot.replace ? t('Replace the saved credential {0}', slot.name) : title;
        if (slot.kind !== 'ssh-private-key') {
          const fields = structuredCredentialFields(slot);
          return showCredentialInput({ title: inputTitle, prompt: t('{0}: {1}', botCredentialKindLabel(slot.kind), slot.name), password: true, ignoreFocusOut: true,
            ...(fields ? { placeHolder: JSON.stringify(Object.fromEntries(fields.map(field => [field, '']))) }
              : slot.kind === 'structured' ? { placeHolder: '{"field":""}' } : {}) }, cancellation.token);
        }
        const files = await vscode.window.showOpenDialog({ title: slot.replace ? inputTitle : t('Choose the SSH private key for {0}', slot.name), canSelectFiles: true, canSelectFolders: false, canSelectMany: false });
        signal.throwIfAborted();
        if (!files?.length) return;
        try {
          if (files.length !== 1 || files[0].scheme !== 'file' || files[0].authority) throw new Error('Not a local file.');
          return await readPickedSshKey(files[0].fsPath);
        } catch { void vscode.window.showWarningMessage(t('Choose a readable local file (up to 64 KiB).')); return undefined; }
      };
      const { slot } = request;
      if (browserVault) return await browserVault.capture(slot, signal);
      const before = await vault.snapshot(slot, signal);
      if (before && !slot.replace) return { status: 'existing', structure: before.structure };
      if (!before && slot.replace) return 'declined';
      const value = await valueFor(slot);
      if (value === undefined) return 'declined';
      return await vault.write(slot, value, before?.revision, signal);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (!signal.aborted && (code === 'BOT_CREDENTIAL_TOO_LARGE' || code === 'BOT_CREDENTIAL_CHANGED')) {
        void vscode.window.showWarningMessage(code === 'BOT_CREDENTIAL_CHANGED' ? t('The credential changed or was removed. Reopen it before trying again.')
          : t('The credential is too large to save (maximum 64 KiB).'));
        return request.action === 'capture' ? 'declined' : 'managed';
      }
      return request.action === 'use' && !signal.aborted
        ? { status: 'failed', reason: 'storage-unavailable' } : 'unavailable';
    }
    finally { signal.removeEventListener('abort', abort); cancellation.dispose(); if (!silent) opening = false; }
  };
}
