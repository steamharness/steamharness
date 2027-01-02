function uncomment(source: string): string {
  return source.replace(/\\(?:\\|%)|%[^\r\n]*/g, '');
}

/** A complete document goes to XeTeX, while a standalone math snippet stays on the fast path. */
export function isLatexDocument(source: string): boolean {
  return /\\(?:documentclass\b|documentstyle\b|begin\s*\{document\})/.test(uncomment(source));
}

/** Hints for local resources only. The compiler still decides which dependencies are required. */
export function bundledHints(source: string): string[] {
  const preamble = uncomment(source).split(/\\begin\s*\{document\}/, 1)[0];
  const names = new Set<string>();
  for (const [, command, list] of preamble.matchAll(/\\(documentclass|usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{([^{}]+)\}/g)) {
    for (const name of list.split(',')) names.add(name.trim() + (command === 'documentclass' ? '.cls' : '.sty'));
  }
  for (const [name] of preamble.matchAll(/[\w+-]+\.(?:otf|ttf)\b/g)) names.add(name);
  return [...names];
}
