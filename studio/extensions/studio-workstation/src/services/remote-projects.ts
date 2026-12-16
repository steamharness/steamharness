import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { imRecord, openStudioImSession } from './im-web-app.ts';
import { requestRemoteProject as request } from '../remote-project-api.mts';
import type { RemoteProject } from '../remote-project-api.mts';
import type { InternalLayerHost, ProjectConnection } from './vscode-types.ts';

export function registerRemoteProjectIntegrations({ context, vscode, account, remoteProjects }: Pick<InternalLayerHost, 'context' | 'vscode' | 'account' | 'remoteProjects'>): void {
  if (!account || !remoteProjects) return;
  const { open, add } = remoteProjects;
  const localized = (zh: string, en: string) => vscode.env.language.toLowerCase().startsWith('zh') ? zh : en;
  const credentialDevices = new Map<string, AbortController>();
  const sameAccount = (connection: ProjectConnection) => {
    const current = account.getConnection?.();
    return current?.serverUrl === connection.serverUrl && current.accessToken === connection.accessToken;
  };
  const disconnectDevices = () => {
    for (const device of credentialDevices.values()) device.abort();
    credentialDevices.clear();
  };
  let lastConnection = account.getConnection?.();
  const listener = account.onDidChange?.(() => {
    if (!lastConnection || !sameAccount(lastConnection)) disconnectDevices();
    lastConnection = account.getConnection?.();
  });
  if (listener) context.subscriptions.push(listener);
  context.subscriptions.push({ dispose: disconnectDevices });
  const pick = async (connection: ProjectConnection, filter?: 'owner-bot' | 'bot') => {
    const all = await request<RemoteProject[]>(connection, '');
    const projects = filter ? all.filter(project => (filter !== 'owner-bot' || project.owner) && project.entries.some(entry => entry.type === 'bot')) : all;
    const selection = await vscode.window.showQuickPick?.([
      ...(!filter ? [{ label: localized('添加远程项目…', 'Add Remote Project…'), project: undefined }] : []),
      ...projects.map(project => ({ label: project.name, description: project.online ? localized('在线', 'Online') : localized('离线', 'Offline'), project })),
    ], { title: localized('远程项目', 'Remote Projects') });
    return selection;
  };
  const chooseEntry = async (project: RemoteProject) => {
    const entries = project.entries.filter(entry => entry.type === 'bot');
    return entries.length === 1 ? entries[0]?.entryId : (await vscode.window.showQuickPick?.(
      entries.map(item => ({ label: item.entryId })), { title: localized('选择 Bot 入口', 'Choose a Bot entry') },
    ))?.label;
  };
  const associate = async (connection: ProjectConnection) => {
    const project = (await pick(connection, 'bot'))?.project;
    if (!project?.definitionId) return;
    const entry = await chooseEntry(project);
    if (!entry) return;
    const scope = `${project.id}/credentials/${entry}`;
    const active = credentialDevices.get(scope);
    if (active) {
      active.abort();
      credentialDevices.delete(scope);
      await vscode.window.showInformationMessage(localized('本机已停止接收此 Bot 的凭据请求。', 'This device stopped receiving credential requests for the Bot.'));
      return;
    }
    const directory = (await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true,
      openLabel: localized('关联本机 Bot 凭据', 'Link Local Bot Credentials') }))?.[0];
    if (!directory || directory.scheme !== 'file' || !sameAccount(connection)) return;
    const device = randomUUID();
    const controller = new AbortController();
    credentialDevices.set(scope, controller);
    const life = controller.signal;
    void (async () => {
      while (!life.aborted && sameAccount(connection)) {
        let job: { id: string; use: unknown } | null;
        try { job = await request(connection, `/${scope}/poll`, { device }, AbortSignal.any([life, AbortSignal.timeout(24_000)])); }
        catch (error) {
          if ([401, 403, 409].includes((error as { status?: number }).status ?? 0)) throw error;
          await delay(1300, undefined, { signal: life });
          continue;
        }
        if (!job || life.aborted) continue;
        const work = new AbortController();
        const signal = AbortSignal.any([life, work.signal, AbortSignal.timeout(80_000)]);
        const receipt = { device, id: job.id };
        const check = setInterval(() => { void request<{ active: boolean }>(connection, `/${scope}/active`, receipt, AbortSignal.any([signal, AbortSignal.timeout(3000)]))
          .then(state => { if (!state.active) work.abort(); }, () => work.abort()); }, 1800).unref();
        try {
          const result = await vscode.commands.executeCommand('studio.internalUseRemoteProjectCredential', {
            uri: directory.toString(), projectId: project.definitionId, entryId: entry,
          }, job.use, signal).then(value => value, () => undefined);
          if (!signal.aborted) await request(connection, `/${scope}/complete`, { ...receipt, result: result ?? { status: 'failed', reason: 'storage-unavailable' } });
        } finally { clearInterval(check); work.abort(); }
      }
    })().catch(async error => {
      if (!life.aborted && sameAccount(connection)) await vscode.window.showWarningMessage(error instanceof Error ? error.message : String(error));
    }).finally(() => {
      if (credentialDevices.get(scope) === controller) credentialDevices.delete(scope);
      void request(connection, `/${scope}/disconnect`, { device }).catch(() => undefined);
    });
    await vscode.window.showInformationMessage(localized('本机已接收此 Bot 的凭据请求。再次运行命令可断开。', 'This device is listening for the Bot’s credential requests. Run the command again to disconnect.'));
  };
  const run = (operation: (connection: ProjectConnection) => Promise<unknown>) => async () => {
    try {
      const connection = account.getConnection?.() ?? await account.connect?.();
      if (connection) await operation(connection);
    } catch (error) { await vscode.window.showWarningMessage(error instanceof Error ? error.message : String(error)); }
  };
  context.subscriptions.push(
    ...(vscode.env.uiKind === 2 ? [] : [vscode.commands.registerCommand('studio.linkRemoteCredentials', run(associate))]),
    vscode.commands.registerCommand('studio.addRemoteProject', input => run(connection => add(connection, typeof input === 'string' ? input : undefined))()),
    vscode.commands.registerCommand('studio.openRemoteProjects', run(async connection => {
      const selection = await pick(connection);
      if (selection) await (selection.project ? open(connection, selection.project) : add(connection));
    })),
    vscode.commands.registerCommand('studio.addRemoteBotToIm', run(async connection => {
      const project = (await pick(connection, 'owner-bot'))?.project;
      if (!project) return;
      const entry = await chooseEntry(project);
      if (!entry || !sameAccount(connection)) return;
      const confirmed = localized('添加到 IM 通讯录', 'Add to IM contacts');
      if (await vscode.window.showWarningMessage(project.name, { modal: true, detail: localized('允许 IM 使用这个远程 Bot。', 'Allow IM to run this remote Bot.') }, confirmed) !== confirmed) return;
      if (!sameAccount(connection)) return;
      const signal = AbortSignal.timeout(12_000);
      const session = await openStudioImSession(connection, signal);
      try {
        const keyId = 'studio.remote-project.bot.' + createHash('sha256')
          .update(JSON.stringify([connection.serverUrl, session.userId, project.id, entry])).digest('hex');
        let key = await context.secrets.get(keyId);
        if (!key) { key = randomBytes(32).toString('hex'); await context.secrets.store(keyId, key); }
        if (!sameAccount(connection)) return;
        const response = await fetch(`${session.binding.apiBaseUrl}/im/bots/bind`, {
          method: 'POST', redirect: 'error', signal,
          headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json', 'X-Studio-Bot-Device': key },
          body: JSON.stringify({ name: project.name.slice(0, 80), device: localized('远程项目', 'Remote project'), remote: { projectId: project.id, entryId: entry } }),
        });
        const result = imRecord(await response.json().catch(() => undefined));
        if (!response.ok || result.errCode !== 0) throw new Error(typeof result.errMessage === 'string' ? result.errMessage : `IM HTTP ${response.status}`);
        await vscode.window.showInformationMessage(localized('已添加远程 Bot。', 'Remote Bot added to IM.'));
      } finally { await session.dispose(); }
    })),
  );
}
