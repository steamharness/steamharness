export function createTempDirectory(parent: string, prefix: string): Promise<string>;
export function sqliteFilename(file: string, options?: { immutable?: boolean }): string;
export function userHomeDirectory(): string;
