import { readFile, writeFile } from 'node:fs/promises';

const kernelHeader = `/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/`;

// The kernel also builds from an independent checkout, like the project details renderer.
for (const [extension, target] of [['ts', 'studioHistoryRow.ts'], ['css', 'media/studioHistoryRow.css']]) {
  const source = `cli/src/web/ui/history-row.${extension}`;
  const destination = new URL(`../upstream/vscode/src/vs/workbench/browser/${target}`, import.meta.url);
  const content = await readFile(new URL(`../../${source}`, import.meta.url), 'utf8');
  const snapshot = `${kernelHeader}\n\n/* Generated from ${source}. Run node studio/scripts/sync-history-rows.mjs --write to update. */\n${content.replaceAll('\r\n', '\n')}`;
  const current = await readFile(destination, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  if (current.replaceAll('\r\n', '\n') === snapshot) continue;
  if (!process.argv.includes('--write')) throw new Error(`${target} is out of sync. Run node studio/scripts/sync-history-rows.mjs --write.`);
  await writeFile(destination, snapshot);
}
