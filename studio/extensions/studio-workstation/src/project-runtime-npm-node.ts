import { gtr, lt, prerelease, rcompare, satisfies, valid, validRange } from 'semver';
import type { projectRuntimePackages } from '../../../vendor/project-templates/project-runtime-packages';

type RuntimePackageName = typeof projectRuntimePackages[number]['name'];

export async function commonNpmRuntimeVersion(signal?: AbortSignal, request: typeof fetch = fetch): Promise<string> {
  const timeout = AbortSignal.timeout(15_000);
  const versions = async (name: RuntimePackageName) => {
    const response = await request(`https://registry.npmjs.org/${encodeURIComponent(name)}`, {
      headers: { Accept: 'application/vnd.npm.install-v1+json' }, credentials: 'omit', redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) throw new Error(`npm HTTP ${response.status}`);
    const data = await response.json();
    if (data?.name !== name || !data.versions) throw new Error('Invalid npm metadata.');
    return new Set(Object.keys(data.versions).filter(version => valid(version) === version && !prerelease(version)
      && data.versions[version]?.version === version));
  };
  try {
    const [core, cli] = await Promise.all([versions('steamharness'), versions('@steamharness/cli')]);
    const latest = [...core].filter(version => cli.has(version)).sort(rcompare)[0];
    if (!latest) throw new Error('No shared stable version.');
    return latest;
  } catch (cause) {
    signal?.throwIfAborted();
    throw Object.assign(new Error('Could not find a common stable Core and CLI version on npm. Check your connection and retry.', { cause }), { code: 'npm-runtime-unavailable' });
  }
}
export type RuntimeNpmLatest = (name: RuntimePackageName) => Promise<string | undefined>;

export interface RuntimeNpmUpdate {
  name: RuntimePackageName;
  group: string;
  spec: string;
  installedVersion?: string;
  latestVersion: string;
  kind: 'declaration' | 'installation';
}

export function runtimeNpmRange(spec: string): string | undefined {
  if (spec.trim() && spec.length <= 1024) return validRange(spec) ?? undefined;
}

export function runtimeNpmUpdate(range: string, latestVersion: string, installedVersion?: string): RuntimeNpmUpdate['kind'] | undefined {
  if (gtr(latestVersion, range)) return 'declaration';
  if (installedVersion && lt(installedVersion, latestVersion) && satisfies(latestVersion, range)) return 'installation';
}

export function createRuntimeNpmLatest(lifetime: AbortSignal, request?: typeof fetch, now = Date.now): RuntimeNpmLatest {
  const cache = new Map<RuntimePackageName, { expires: number; result: Promise<string | undefined> }>();
  const fetchLatest = async (name: RuntimePackageName) => {
    try {
      // Only the two public runtime package names are sent; project registry settings are not involved.
      const response = await (request ?? fetch)(`https://registry.npmjs.org/${encodeURIComponent(name)}/latest`, {
        signal: AbortSignal.any([lifetime, AbortSignal.timeout(4_000)]), credentials: 'omit', redirect: 'error',
      });
      if (!response.ok) return;
      const metadata = await response.json();
      if (metadata?.name !== name || typeof metadata.version !== 'string') return;
      const version = valid(metadata.version);
      if (version && !prerelease(version)) return version;
    } catch { /* Unavailable registry metadata must not block editing or suggest an upgrade. */ }
  };
  return name => {
    if (lifetime.aborted) return Promise.resolve(undefined);
    const previous = cache.get(name);
    if (previous && previous.expires > now()) return previous.result;
    const entry = { expires: Infinity, result: fetchLatest(name) };
    cache.set(name, entry);
    void entry.result.then(version => { entry.expires = now() + (version ? 15 * 60_000 : 60_000); });
    return entry.result;
  };
}
