/**
 * Returns the absolute URL for an `open_url` action, or `null` when the link
 * must not open. Only http and https are allowed, so a scenario cannot launch
 * a `javascript:` or `data:` URL. Call this after template interpolation.
 */
export function safeWebUrl(raw: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    return null
  }
  return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null
}
