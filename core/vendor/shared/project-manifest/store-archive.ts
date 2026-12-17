// Studio and Server each resolve the archive codec from their own declared dependencies.
interface ArchiveCodec<Entry extends { type: string; path: string; data: Buffer }> {
  readProjectArchive(archive: Buffer): Entry[];
  archivePathKey(path: string): string;
  ProjectArchiveError: new (status: number, message: string) => Error & { status: number };
}

export function createStoreArchiveReader<Entry extends { type: string; path: string; data: Buffer }>(
  { readProjectArchive, archivePathKey, ProjectArchiveError }: ArchiveCodec<Entry>,
  ArchiveError = ProjectArchiveError,
) {
  return (archive: Buffer): Entry[] => {
    let entries: Entry[];
    try {
      entries = readProjectArchive(archive);
    } catch (error) {
      if (error instanceof ProjectArchiveError) throw new ArchiveError(error.status, error.message);
      throw error;
    }
    const seenPaths = new Set<string>();
    for (const entry of entries) {
      if (!entry.path) continue;
      // Use Studio's installation constraints on every host, including a Linux review server.
      if (entry.path.split('/').some(part => /[:*?"<>|]|[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
        || part.toLowerCase() === '.steamharness')) {
        throw new ArchiveError(422, `Invalid Store project path: ${entry.path}`);
      }
      if (entry.path === 'steamharness.json' && entry.data.length >= 2_000_000) {
        throw new ArchiveError(422, 'The Store project manifest is too large to install.');
      }
      const key = archivePathKey(entry.path);
      if (seenPaths.has(key)) {
        throw new ArchiveError(422, `The project archive contains a duplicate path: ${entry.path}`);
      }
      seenPaths.add(key);

      if (entry.type === "file" && hasLikelySecret(entry.data)) {
        throw new ArchiveError(422, `The project archive contains a likely secret in: ${entry.path}`);
      }
    }

    return entries;
  };
}

/** Reject credential material before installing or accepting a Store archive. */
function hasLikelySecret(data: Buffer): boolean {
  if (!data.length) return false;
  const text = data.toString("utf8");
  if (
    /-----BEGIN[^\n]+PRIVATE KEY-----/u.test(text) ||
    /\b(?:wai_|wfk_|npm_|vercel_|glpat-|gh[pousr]_|xox[baprs]-|gsk_|xai-|pplx-|hf_|r8_)[A-Za-z0-9._-]{12,}\b/iu.test(text) ||
    /\b(?:Bearer\s+|sk-(?:proj-|live-|prod-|test-)?)[A-Za-z0-9._-]{16,}\b/iu.test(text) ||
    /\bAKIA[0-9A-Z]{16}\b/u.test(text) ||
    /\b(?:eyJ[A-Za-z0-9_-]{20,}\.){2}[A-Za-z0-9_-]{20,}\b/u.test(text)
  ) {
    return true;
  }
  // Inspect literal values, not source expressions such as getConfig<T>(...).
  // Quoted JSON keys and unquoted dotenv values are both included.
  return /(?:api[_-]?key|secret(?:[_-](?:access[_-])?key)?|password|token|auth[_-]?token|access[_-]?key)["']?\s*[:=]\s*(["'])(?!replace[-_ ]?with|change[_ -]?me|placeholder|example\b|dummy\b|fake\b)[A-Za-z0-9+/_=.-]{20,}\1/iu.test(text) ||
    /^\s*(?:export\s+)?[A-Za-z0-9_]*(?:api[_-]?key|secret(?:[_-](?:access[_-])?key)?|password|token|auth[_-]?token|access[_-]?key)\s*=\s*(?!replace[-_ ]?with|change[_ -]?me|placeholder|example\b|dummy\b|fake\b)[A-Za-z0-9+/_=.-]{20,}\s*(?:#.*)?$/imu.test(text);
}
