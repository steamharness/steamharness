export function desktopProfileFolderName(profile: string | undefined): string | undefined {
  if (!profile) return 'studio';
  if (/^[a-z0-9][a-z0-9-]{0,31}$/u.test(profile)) return `studio-${profile}`;
}
