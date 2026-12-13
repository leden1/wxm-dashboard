/**
 * Canonical Cache API key for the public JSON routes.
 *
 * The handlers ignore every query parameter except `range`, so caching by the
 * raw URL let anyone (or any crawler) bypass the cache with `&cb=123` and force
 * an expensive D1 scan. Keep only what changes the response.
 */
export function canonicalCacheKey(rawUrl: string): string {
  const url = new URL(rawUrl);
  if (url.pathname === '/api/series') {
    const range = url.searchParams.get('range');
    return range ? `${url.origin}${url.pathname}?range=${range}` : `${url.origin}${url.pathname}`;
  }
  return `${url.origin}${url.pathname}`;
}
