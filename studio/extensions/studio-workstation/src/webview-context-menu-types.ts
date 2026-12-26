export const markdownMenuActions = ['open', 'copy', 'openLink', 'copyLink', 'copyLinkText', 'copyPath',
  'copyCode', 'copyFormula', 'copyMarkdown', 'selectAll'] as const;

export const webviewMenuActions = [
  ...markdownMenuActions, 'edit', 'delete', 'newKey', 'newDocument', 'refresh', 'copyKey', 'copyId',
  'copyContent', 'copyRecord', 'copyVersion', 'copyHash', 'copyReleaseNotes', 'download',
  'openSource', 'expand', 'collapse', 'signIn', 'signOut', 'editProfile', 'manageSessions', 'retry',
] as const;

export type WebviewMenuAction = typeof webviewMenuActions[number];
