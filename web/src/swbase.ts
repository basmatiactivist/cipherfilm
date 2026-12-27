/** The base paths the Service Worker fetches segments from (sw.ts checks a page's hand-off against this): the
 *  library's files and a shared album's (source.ts). A link source (WP5) adds its own, with its token. Kept apart so
 *  the worker's bundle doesn't take in the page's API code. */
export const SW_BASE = /^\/api\/(items|shares\/[0-9a-f]{32}\/items)$/;
