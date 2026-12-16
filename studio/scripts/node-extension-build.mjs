import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';

// ssh2 falls back to JavaScript when its optional native dependencies are absent.
export const optionalNativeExternals = ['cpu-features', '*.node'];

// ssh2's Ed25519 self-test embeds a fixed test key. Keep the sign/verify
// probe, but generate its throwaway key at runtime in the bundled host.
export const sshCapabilityProbe = {
  name: 'studio-ssh-capability-probe',
  setup(builder) {
    builder.onLoad({ filter: /[\\/]ssh2[\\/]lib[\\/]protocol[\\/]constants\.js$/ }, async ({path}) => {
      const source = await readFile(path, 'utf8');
      const probe = /const key =\s*'-----BEGIN PRIVATE KEY-----[^']+'\s*\+\s*'[^']+-----END PRIVATE KEY-----';/;
      if (!probe.test(source)) throw new Error('Review the updated ssh2 Ed25519 capability probe.');
      const contents = source.replace(probe, `let key;
    try { key = crypto.generateKeyPairSync('ed25519').privateKey; } catch { return false; }`);
      return { contents, loader: 'js' };
    });
  },
};

export function buildStudioNode({ external = [], ...options }) {
  return build({ ...options, platform: 'node', external: [...external, ...optionalNativeExternals] });
}
