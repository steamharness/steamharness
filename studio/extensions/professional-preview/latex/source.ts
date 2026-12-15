/** A complete document goes to XeTeX, while a standalone math snippet stays on the fast path. */
export function isLatexDocument(source: string): boolean {
  const uncommented = source.replace(/\\(?:\\|%)|%[^\r\n]*/g, '');
  return /\\(?:documentclass\b|documentstyle\b|begin\s*\{document\})/.test(uncommented);
}
