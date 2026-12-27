import * as vscode from 'vscode';
import path from 'node:path';
import { configuredNodeRuntime, resetNodeRuntime } from './node-runtime-configuration';
import { nodeRuntimeEnvironment, nodeRuntimePackageEnvironment } from './node-runtime';
import { t } from './localization';

export async function activateNodeRuntime(context: vscode.ExtensionContext, { launchpad = false } = {}): Promise<void> {
  let epoch = 0;
  context.environmentVariableCollection.persistent = false;
  context.subscriptions.push(vscode.commands.registerCommand('studio.internalResolveNodeTask', async (command = 'node') => {
    const runtime = await configuredNodeRuntime(context.globalStorageUri.fsPath);
    if (runtime.source === 'host') return undefined;
    const manager = command.toLowerCase().replace(/\.(cmd|exe)$/, '');
    const cli = manager === 'pnpm' ? runtime.pnpmCli : manager === 'npx' && runtime.npmCli ? path.join(path.dirname(runtime.npmCli), 'npx-cli.js') : runtime.npmCli;
    if (manager !== 'node' && !cli) throw new Error(t('The selected Node.js has no package manager. Repair the bundled runtime or choose a local Node.js installation with npm.'));
    return { nodePath: runtime.nodePath, args: manager === 'node' ? [] : [cli!],
      env: { PATH: nodeRuntimeEnvironment(runtime).PATH, ...nodeRuntimePackageEnvironment(runtime) } };
  }));
  context.subscriptions.push(vscode.commands.registerCommand('studio.internalGetNodeRuntime', async () => {
    try {
      const runtime = await configuredNodeRuntime(context.globalStorageUri.fsPath);
      return { source: runtime.source, version: runtime.version, path: runtime.nodePath };
    } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
  }));
  const apply = async () => {
    const current = ++epoch;
    try {
      const runtime = await configuredNodeRuntime(context.globalStorageUri.fsPath);
      if (current !== epoch) return;
      context.environmentVariableCollection.clear();
      const terminalOptions = { applyAtProcessCreation: true, applyAtShellIntegration: true };
      if (runtime.pathEntries.length) context.environmentVariableCollection.prepend('PATH', runtime.pathEntries.join(path.delimiter) + path.delimiter,
        terminalOptions);
      const { NPM_CONFIG_GLOBALCONFIG } = nodeRuntimePackageEnvironment(runtime);
      if (NPM_CONFIG_GLOBALCONFIG) context.environmentVariableCollection.replace('NPM_CONFIG_GLOBALCONFIG', NPM_CONFIG_GLOBALCONFIG, terminalOptions);
    } catch (error) {
      if (current !== epoch) return;
      context.environmentVariableCollection.clear();
      const action = t('Open Settings');
      void vscode.window.showErrorMessage(String(error instanceof Error ? error.message : error), action).then(selected => {
        if (selected === action) void vscode.commands.executeCommand('studio.openSettings');
      });
    }
  };
  context.subscriptions.push({ dispose: () => { epoch++; } }, vscode.workspace.onDidChangeConfiguration(event => {
    if (!event.affectsConfiguration('studio.project.nodeSource') && !event.affectsConfiguration('studio.project.nodePath')) return;
    resetNodeRuntime(); void apply();
    void vscode.window.showInformationMessage(t('Node.js changes apply to new sessions. Restart existing project services and terminals to use the selected runtime.'));
  }));
  for (const type of ['node', 'pwa-node']) context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider(type, {
    async resolveDebugConfigurationWithSubstitutedVariables(_folder, config) {
      if (config.request !== 'launch' || config.runtimeVersion || config.runtimeExecutable && config.runtimeExecutable !== 'node') return config;
      const runtime = await configuredNodeRuntime(context.globalStorageUri.fsPath);
      if (runtime.source === 'host') return config;
      return { ...config, runtimeExecutable: runtime.nodePath, env: nodeRuntimeEnvironment(runtime, { ...process.env, ...config.env }) };
    },
  }));
  // Launchpad has no restored terminal. Its library and account commands can
  // register while the runtime is checked. Runtime consumers await the shared
  // check in configuredNodeRuntime before starting any process.
  if (launchpad) void apply();
  else await apply();
}
