/** Normalize CRLF line endings to LF. */
export function toLf(content: string): string {
  return content.replace(/\r\n/g, "\n");
}

/**
 * Rewrite every line ending as `eol`. Input is normalized to LF first, so
 * content carrying mixed endings can never leak a mix back onto disk.
 */
export function applyEol(content: string, eol: string): string {
  const normalized = toLf(content);
  return eol === "\n" ? normalized : normalized.replace(/\n/g, eol);
}
