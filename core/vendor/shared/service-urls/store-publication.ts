export const storeProfileTitleLimit = 120;
export const storeProfileDescriptionLimit = 30_000;

export function storeProjectConsolePath(entryId: string): string {
  return `/store/projects/${encodeURIComponent(entryId)}`;
}

export function storeProjectEditorPath(entryId: string, prefillId?: string): string {
  const path = `${storeProjectConsolePath(entryId)}/edit`;
  return prefillId ? `${path}/${encodeURIComponent(prefillId)}` : path;
}

export function publicationUrl(base: string, segments: readonly string[]): string {
  const url = new URL(base);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid publication site URL");
  url.pathname = [url.pathname.replace(/\/$/, ""), ...segments.map(encodeURIComponent)].join("/");
  url.search = "";
  url.hash = "";
  return url.href;
}
