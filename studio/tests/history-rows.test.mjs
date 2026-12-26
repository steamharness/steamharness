import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

test('Studio history rows and styles match the CLI Web source', () => {
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/sync-history-rows.mjs', import.meta.url))], { stdio: 'inherit' });
});
