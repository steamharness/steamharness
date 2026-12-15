/** A local extension feed never replaces account, project, or authenticated Store requests. */
export function developmentExtensionSource(server: string, env: NodeJS.ProcessEnv = process.env) {
  if (env.STEAMHARNESS_SERVICE_CHANNEL !== 'dev' || !env.STEAMHARNESS_STORE_DEV_EXTENSION_URL || !env.STEAMHARNESS_STORE_DEV_VERIFY_KEY) return;
  const local = (url: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!local(new URL(server))) return;
  const url = new URL(env.STEAMHARNESS_STORE_DEV_EXTENSION_URL);
  if (!local(url) || !['https:', 'http:'].includes(url.protocol) || url.href !== `${url.origin}/`) {
    throw new Error('Invalid development extension Store origin');
  }
  return { server: url.origin, key: env.STEAMHARNESS_STORE_DEV_VERIFY_KEY };
}
