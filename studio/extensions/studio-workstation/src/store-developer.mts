/** Only accept the Store's public single-line attribution, never a local author or account fallback. */
export function storeDeveloperName(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 240 || /[@\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)) return;
  const name = value.trim();
  return name && Array.from(name).length <= 120 ? name : undefined;
}
