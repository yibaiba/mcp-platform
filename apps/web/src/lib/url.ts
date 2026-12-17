/**
 * Validates that an external link uses an explicit http(s) URL without embedded credentials,
 * preventing `javascript:`, `data:`, or `file:` URL injection in rendered `<a href>` elements.
 */
export function safeHttpUrl(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    parsed.username = '';
    parsed.password = '';
    return parsed.href;
  } catch {
    return undefined;
  }
}
