export interface ReadArguments {
  path: string;
  offset?: number;
  limit?: number;
  byteOffset?: number;
}

export function isReadImagePath(file: string): boolean {
  return /\.(?:png|jpe?g|gif|webp)$/i.test(file);
}

/** Some providers fill every numeric field, even for mutually exclusive modes. */
export function textReadArguments(input: ReadArguments): ReadArguments {
  if (input.byteOffset === undefined) return input;
  const { path, byteOffset } = input;
  const offset = input.offset === 0 ? undefined : input.offset;
  const limit = input.limit === 0 ? undefined : input.limit;
  if (offset === undefined && limit === undefined) return { path, byteOffset };
  if (byteOffset !== 0) throw new Error("Use byteOffset without offset or limit.");
  return { path, offset, limit };
}
