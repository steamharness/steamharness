const avatarCache = new Map<string, string>();

// One solid contour per mark; leave room around it for the activity bar's circular crop.
const contours = [
  "M12 40C12 22 28 10 51 11C54 34 42 52 25 52C17 52 12 48 12 40Z", // leaf
  "M10 44V33A22 22 0 0 1 54 33V44Q54 52 46 52H18Q10 52 10 44Z", // arch
  "M32 8Q35 8 39 12L52 25Q59 32 52 39L39 52Q32 59 25 52L12 39Q5 32 12 25L25 12Q29 8 32 8Z", // soft diamond
  "M48 17A23 23 0 1 0 50 47C34 49 24 38 27 26C29 19 38 14 48 17Z", // crescent
  "M32 7C36 7 37 19 42 23C47 27 56 28 56 32C56 36 47 37 42 41C37 45 36 57 32 57C28 57 27 45 22 41C17 37 8 36 8 32C8 28 17 27 22 23C27 19 28 7 32 7Z", // four-point star
  "M32 8C38 8 52 27 52 36A20 20 0 0 1 12 36C12 27 26 8 32 8Z", // drop
  "M11 38C11 23 25 11 40 11C49 11 54 16 54 24C54 32 47 35 41 39C34 44 33 53 24 53C16 53 11 47 11 38Z", // pebble
  "M12 27C12 15 23 9 32 15C41 9 52 15 52 27C58 38 51 49 40 49C35 56 24 55 20 48C10 47 6 36 12 27Z", // blossom
] as const;

// Relative luminance near 0.25 keeps the same ink legible on light panels and dark rails.
const inks = ["#2d9981", "#1797a8", "#3e8ddc", "#777ef1", "#a66deb", "#da59ac",
  "#de6168", "#d26e35", "#b57f1d", "#7f9145", "#519866", "#718ca6"] as const;

function avatarSeed(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  return (hash ^ (hash >>> 13)) >>> 0;
}
export interface AvatarFallbackIdentity {
  displayName?: string | null;
  email?: string | null;
  userId?: string | null;
}

// A principal can carry its avatar in two places: the session
// payload returned by /api/auth/session (avatarUrl on the principal itself,
// available on every page) or a later profile fetch (profile.avatarUrl).
// Server Web and local clients all hit one of these shapes; this
// helper resolves the URL in the same order so the header avatar renders
// without waiting for a per-page profile request.
export interface PrincipalAvatarSource {
  userId?: string | null;
  avatarUrl?: string | null;
  profile?: { avatarUrl?: string | null; userId?: string | null } | null;
}

export function resolvePrincipalAvatarUrl(source?: PrincipalAvatarSource | null): string | undefined {
  if (!source) return undefined;
  const direct = source.avatarUrl?.trim();
  if (direct) return direct;
  const fromProfile = source.profile?.avatarUrl?.trim();
  return fromProfile || generatedAvatarUrl(source.userId || source.profile?.userId);
}

/** UUIDs give each account a stable, varied image without sending identity to an avatar service. */
export function generatedAvatarUrl(userId?: string | null): string | undefined {
  if (!userId) return undefined;
  const cached = avatarCache.get(userId);
  if (cached) return cached;
  const seed = avatarSeed(userId);
  const contour = contours[seed % contours.length];
  const ink = inks[(seed >>> 8) % inks.length];
  const rotation = ((seed >>> 16) % 8) * 45;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 64 64"><path fill="${ink}" transform="rotate(${rotation} 32 32)" d="${contour}"/></svg>`;
  const value = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  if (avatarCache.size >= 256) avatarCache.delete(avatarCache.keys().next().value!);
  avatarCache.set(userId, value);
  return value;
}

function takeGraphemes(value: string, count: number): string {
  return Array.from(value).slice(0, count).join("");
}

// User avatars without uploaded images must resolve to the same
// textual fallback across App and Web so home, detail, settings, and
// uploader summaries never show different placeholder graphics.
export function getAvatarFallbackText(
  identity?: AvatarFallbackIdentity,
  defaultText = "WF",
): string {
  const source =
    identity?.displayName?.trim() ||
    identity?.email?.trim() ||
    identity?.userId?.trim() ||
    "";

  if (!source) {
    return defaultText;
  }

  const normalized = source.includes("@") ? source.split("@")[0] ?? source : source;
  const parts = normalized
    .split(/[\s._-]+/)
    .map((part) => part.trim())
    .filter(Boolean);

  if (parts.length >= 2) {
    return `${takeGraphemes(parts[0] ?? "", 1)}${takeGraphemes(parts[1] ?? "", 1)}`.toUpperCase();
  }

  return takeGraphemes(parts[0] ?? normalized, 2).toUpperCase();
}
