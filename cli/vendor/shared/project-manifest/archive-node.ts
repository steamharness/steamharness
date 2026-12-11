import { gunzipSync } from "node:zlib";

export class ProjectArchiveError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
export const MAX_ARCHIVE_EXPANDED_BYTES = 512 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = 100_000;

const BLOCK_SIZE = 512;
const TYPE_FILE = "0";
const TYPE_ALT_FILE = "\0";
const TYPE_DIRECTORY = "5";
const TYPE_PAX = "x";
const TYPE_GLOBAL_PAX = "g";
const TYPE_LONG_NAME = "L";
/** PAX 扩展头里允许出现的键。其余（size、GNU.sparse.* 等）可以改变归档的
 * 实际语义，审查结果就不能代表真实内容，因此全部拒绝。 */
const ALLOWED_PAX_KEYS = new Set([
  "path",
  "mtime",
  "atime",
  "ctime",
  "charset",
  "hdrcharset",
  "comment",
  "uid",
  "gid",
  "uname",
  "gname",
]);

export interface TarEntry {
  path: string;
  type: "file" | "directory";
  data: Buffer;
}

export function readProjectArchive(archive: Buffer): TarEntry[] {
  if (!Buffer.isBuffer(archive) || archive.length === 0) {
    throw new ProjectArchiveError(422, "The project archive is empty or invalid.");
  }
  if (archive.length > MAX_ARCHIVE_BYTES) {
    throw new ProjectArchiveError(413, "The project archive is too large for the local store.");
  }

  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: MAX_ARCHIVE_EXPANDED_BYTES });
  } catch {
    throw new ProjectArchiveError(422, "The project archive is not a valid gzip tar archive.");
  }

  const entries = parseTarEntries(tar);
  if (!entries.some((entry) => entry.type === "file")) {
    throw new ProjectArchiveError(422, "The project archive has no files.");
  }

  for (const entry of entries) {
    if (entry.path && isPrivateArchivePath(entry.path.toLocaleLowerCase())) {
      throw new ProjectArchiveError(422, `The project archive contains a private file or runtime path: ${entry.path}`);
    }
  }
  return entries;
}

function parseTarEntries(tar: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  const seenPaths = new Set<string>();
  let offset = 0;
  let zeroBlocks = 0;
  let expandedSize = 0;
  let pendingPax: Record<string, string> | undefined;
  let pendingLongName: string | undefined;

  while (offset + BLOCK_SIZE <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK_SIZE);
    offset += BLOCK_SIZE;

    if (header.every((byte) => byte === 0)) {
      zeroBlocks += 1;
      if (zeroBlocks >= 2) break;
      continue;
    }
    if (zeroBlocks === 1) {
      throw new ProjectArchiveError(422, "The project archive contains data after an incomplete tar footer.");
    }
    zeroBlocks = 0;

    validateTarHeader(header);
    const size = readTarOctal(header, 124, 12);
    const paddedSize = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    if (!Number.isSafeInteger(size) || size < 0 || offset + paddedSize > tar.length) {
      throw new ProjectArchiveError(422, "The project archive contains a truncated tar entry.");
    }
    expandedSize += size;
    if (!Number.isSafeInteger(expandedSize) || expandedSize > MAX_ARCHIVE_EXPANDED_BYTES) {
      throw new ProjectArchiveError(413, "The project archive expands beyond the local store limit.");
    }

    const data = tar.subarray(offset, offset + size);
    offset += paddedSize;
    const typeFlag = String.fromCharCode(header[156] ?? 0);

    if (typeFlag === TYPE_PAX) {
      assertNoPendingMetadata(pendingPax, pendingLongName);
      pendingPax = parsePaxHeaders(data);
      continue;
    }
    if (typeFlag === TYPE_GLOBAL_PAX) {
      throw new ProjectArchiveError(422, "The project archive contains unsupported global tar metadata.");
    }
    if (typeFlag === TYPE_LONG_NAME) {
      assertNoPendingMetadata(pendingPax, pendingLongName);
      pendingLongName = readArchiveText(data).replace(/\0.*$/u, "");
      continue;
    }
    if (typeFlag !== TYPE_FILE && typeFlag !== TYPE_ALT_FILE && typeFlag !== TYPE_DIRECTORY) {
      throw new ProjectArchiveError(422, "The project archive contains an unsupported special file or link.");
    }

    assertNoPendingMetadata(pendingPax, pendingLongName);
    const headerPath = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const entryPath = pendingPax && Object.hasOwn(pendingPax, "path")
      ? pendingPax.path
      : pendingLongName ?? (prefix ? `${prefix}/${headerPath}` : headerPath);
    pendingPax = undefined;
    pendingLongName = undefined;

    const isDirectory = typeFlag === TYPE_DIRECTORY;
    const normalizedPath = normalizeArchivePath(entryPath);
    if (!normalizedPath && !isDirectory) {
      throw new ProjectArchiveError(422, "The project archive contains a file with an empty path.");
    }
    if (normalizedPath) {
      const key = archivePathKey(normalizedPath);
      if (seenPaths.has(key)) {
        throw new ProjectArchiveError(422, `The project archive contains a duplicate path: ${normalizedPath}`);
      }
      seenPaths.add(key);
    }
    entries.push({ path: normalizedPath, type: isDirectory ? "directory" : "file", data: isDirectory ? Buffer.alloc(0) : data });
    if (entries.length > MAX_ARCHIVE_ENTRIES) {
      throw new ProjectArchiveError(413, "The project archive contains too many entries.");
    }
  }

  if (zeroBlocks < 2) {
    throw new ProjectArchiveError(422, "The project archive has an incomplete tar footer.");
  }
  if (tar.subarray(offset).some((byte) => byte !== 0)) {
    throw new ProjectArchiveError(422, "The project archive contains data after its tar footer.");
  }
  if (pendingPax || pendingLongName) {
    throw new ProjectArchiveError(422, "The project archive ends with incomplete extended tar metadata.");
  }
  return entries;
}

function assertNoPendingMetadata(pendingPax: Record<string, string> | undefined, pendingLongName: string | undefined): void {
  if (pendingPax || pendingLongName) {
    throw new ProjectArchiveError(422, "The project archive contains an invalid PAX and long-name combination.");
  }
}

function validateTarHeader(header: Buffer): void {
  const expected = readTarOctal(header, 148, 8);
  if (!Number.isSafeInteger(expected)) {
    throw new ProjectArchiveError(422, "The project archive contains an invalid tar header.");
  }
  let actual = 0;
  for (let index = 0; index < header.length; index += 1) {
    // 校验和字段本身在写入时被当作空格处理。
    actual += index >= 148 && index < 156 ? 32 : header[index];
  }
  if (actual !== expected) {
    throw new ProjectArchiveError(422, "The project archive contains a corrupt tar header.");
  }
}

function readTarOctal(buffer: Buffer, start: number, length: number): number {
  const value = readTarString(buffer, start, length).replace(/\0.*$/u, "").trim();
  if (!value) return 0;
  if (!/^[0-7]+$/u.test(value)) return Number.NaN;
  return Number.parseInt(value, 8);
}

function readTarString(buffer: Buffer, start: number, length: number): string {
  return readArchiveText(buffer.subarray(start, start + length)).replace(/\0.*$/u, "");
}

function readArchiveText(buffer: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new ProjectArchiveError(422, "The project archive contains a non-UTF-8 path or metadata entry.");
  }
}

function parsePaxHeaders(data: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space <= offset) {
      throw new ProjectArchiveError(422, "The project archive contains invalid extended tar metadata.");
    }
    const lengthText = data.subarray(offset, space).toString("ascii");
    if (!/^\d+$/u.test(lengthText)) {
      throw new ProjectArchiveError(422, "The project archive contains invalid extended tar metadata.");
    }
    const length = Number.parseInt(lengthText, 10);
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > data.length) {
      throw new ProjectArchiveError(422, "The project archive contains invalid extended tar metadata.");
    }
    const line = readArchiveText(data.subarray(space + 1, offset + length));
    const separator = line.indexOf("=");
    if (separator <= 0 || !line.endsWith("\n")) {
      throw new ProjectArchiveError(422, "The project archive contains invalid extended tar metadata.");
    }
    const key = line.slice(0, separator);
    if (!ALLOWED_PAX_KEYS.has(key)) {
      throw new ProjectArchiveError(422, `The project archive contains unsupported extended tar metadata: ${key}`);
    }
    if (Object.hasOwn(result, key)) {
      throw new ProjectArchiveError(422, "The project archive contains duplicate extended tar metadata.");
    }
    result[key] = line.slice(separator + 1, -1);
    offset += length;
  }
  return result;
}

function normalizeArchivePath(value: string): string {
  const normalized = String(value ?? "")
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/u, "")
    .replace(/\/+$/u, "");
  if (normalized === "") return "";
  if (
    normalized.startsWith("/") ||
    /^[A-Za-z]:/u.test(normalized) ||
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(normalized) ||
    normalized.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new ProjectArchiveError(422, `The project archive contains an unsafe path: ${value}`);
  }
  return normalized;
}

/** 大小写与 Unicode 归一化后必须唯一，否则不同平台上可能覆盖彼此。 */
export function archivePathKey(value: string): string {
  return value.normalize("NFC").toLowerCase();
}

function isPrivateArchivePath(pathname: string): boolean {
  const isEnvFile = /(?:^|\/)\.env(?:\.[^/]+)?$/u.test(pathname);
  const isEnvExample = /(?:^|\/)\.env(?:\.[^/]+)*\.example$/u.test(pathname);
  return (isEnvFile && !isEnvExample) ||
    /(?:^|\/)(?:\.git|node_modules|\.data|\.runtime|coverage|storage|tmp|logs?)(?:\/|$)/u.test(pathname) ||
    /(?:^|\/)(?:\.aws|\.azure|\.docker|\.kube|\.ssh|\.config\/gcloud)(?:\/|$)/u.test(pathname) ||
    /(?:^|\/)(?:\.netrc|\.npmrc|\.pypirc|\.terraformrc|docker-config\.json|credentials?(?:\.[^/]*)?)(?:$|\/)/u.test(pathname) ||
    /(?:^|\/)(?:id_(?:rsa|ed25519)|credentials?|secrets?|private[-_]?key)(?:\.[^/]*)?$/u.test(pathname) ||
    /\.(?:pem|key|p12|pfx|jks|crt|cer|der)$/u.test(pathname);
}
