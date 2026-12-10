import * as vscode from 'vscode';

// Each hosted service authenticates in the user's browser. These URLs carry no session state.
const services = {
  'studio.openImWeb': 'https://steamharensss-im.serverless.yuhe.space/',
  'studio.openStoreWeb': 'https://store.steamharness.yuhe.space/',
  'studio.openSystemAiWeb': 'https://server.steamharness.yuhe.space/settings/ai',
} as const;

export function registerHostedServices(context: vscode.ExtensionContext): void {
  for (const [command, url] of Object.entries(services)) {
    context.subscriptions.push(vscode.commands.registerCommand(command, () => vscode.env.openExternal(vscode.Uri.parse(url))));
  }
}
