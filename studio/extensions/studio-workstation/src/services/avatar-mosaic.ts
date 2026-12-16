export const MOSAIC_LIMIT = 9, MOSAIC_SIZE = 96, MOSAIC_BACKGROUND = '#e5e9ed';
export function customAvatar(value: unknown) {
  return typeof value === 'string' && value && !value.endsWith('/modules/im/static/avatarUrl.png') ? value : undefined;
}
export function mosaicMembers(rows: unknown[]) {
  return rows.slice(0, MOSAIC_LIMIT).flatMap(row => {
    const user = (row as { user_id?: { _id?: string; nickname?: string; avatar_file?: {url?: string} }[] })?.user_id?.[0];
    if (!user?._id) return [];
    return [{id: user._id, label: Array.from(user.nickname?.trim() || '?')[0], url: customAvatar(user.avatar_file?.url)}];
  });
}
export function layoutMosaic(members: ReturnType<typeof mosaicMembers>) {
  const columns = Math.ceil(Math.sqrt(members.length)), rows = Math.ceil(members.length / columns);
  const step = MOSAIC_SIZE / columns;
  const colors = ['#4279b4','#538471','#8b6498','#a46946'];
  return members.map((member, i) => {
    const row = Math.floor(i / columns), count = Math.min(columns, members.length - row * columns);
    return {...member, color: colors[i % colors.length], size: step - 4,
      x: (i % columns + (columns - count) / 2) * step + 2, y: (row + (columns - rows) / 2) * step + 2};
  });
}
export function createMosaicCache<T>() {
  const entries = new Map<string, {until: number; value: Promise<T | undefined>}>();
  return (key: string, load: () => Promise<T | undefined>) => {
    const hit = entries.get(key);
    if (hit && hit.until > Date.now()) return hit.value;
    const value = load().catch(() => undefined).then(result => {
      if (!result && entries.get(key)?.value === value) entries.delete(key);
      return result;
    });
    if (entries.size >= 256) entries.delete(entries.keys().next().value!);
    entries.set(key, {until: Date.now() + 30_000, value});
    return value;
  };
}
