export const sensitiveKey = /(?:api[-_]?key|private[-_]?key|token|password|passphrase|secret|cookie|authorization)$/i;

function maskText(text: string): string {
  return text.replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/(\b(?:set-)?cookie\s*:\s*)[^\r\n]+/gi, '$1[redacted]')
    .replace(/\b(Bearer|Basic)\s+[^\s"'<>;,]+/gi, '$1 [redacted]')
    .replace(/(\b(?:api[_-]?key|(?:access|refresh|id)?[_-]?token|password|(?:client[_-]?)?secret|cookie|authorization)["']?\s*[:=]\s*)(?:"[^"\n]*"?|'[^'\n]*'?|[^\s"'&;,<>]+)/gi,'$1[redacted]')
    .replace(/\bsk-[\w-]{10,}/g, '[redacted]');
}

// A diagnostic can contain an SDK object whose message is itself a JSON string.
// Parse complete values before masking; never mutate the conversation record.
export function maskDiagnostic(text: string, depth = 0): string {
  const array = text.trimStart().startsWith('[');
  const start = text.indexOf(array ? '[' : '{'), end = text.lastIndexOf(array ? ']' : '}');
  if (depth < 3 && start >= 0 && end > start) {
    try {
      let changed = false;
      const body = JSON.parse(text.slice(start, end + 1), (key, value) => {
        const safe = sensitiveKey.test(key) ? '[redacted]' : typeof value === 'string' ? maskDiagnostic(value, depth + 1) : value;
        if (safe !== value) changed = true;
        return safe;
      });
      const middle = changed ? JSON.stringify(body) : text.slice(start, end + 1);
      return maskText(text.slice(0, start)) + middle + maskText(text.slice(end + 1));
    } catch { /* Truncated JSON still needs text redaction. */ }
  }
  return maskText(text);
}
