// phpBB URL normalization. No I/O here.

const TRACKING_PARAM = /^(sid|__cf_.*|cf_chl_.*|utm_.*|fbclid|gclid)$/i;
const PAGE_PARAMS = new Set(['f', 't', 'p', 'start']);
const PAGE_SCRIPT = /\/(viewforum|viewtopic)\.php$/i;

/** Absolute URL without session tokens or Cloudflare parameters, or null if unusable. */
export function normalizeUrl(raw, base) {
  let url;
  try {
    url = new URL(String(raw).trim(), base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  url.hash = '';
  const isPage = PAGE_SCRIPT.test(url.pathname);
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_PARAM.test(key) || (isPage && !PAGE_PARAMS.has(key))) url.searchParams.delete(key);
  }
  if (isPage && !(toInt(url.searchParams.get('start')) > 0)) url.searchParams.delete('start');
  return url.href;
}

/** Like normalizeUrl, but reduces attachment variants (thumbnail, mode) to `file.php?id=N`. */
export function normalizeImageUrl(raw, base) {
  const href = normalizeUrl(raw, base);
  if (!href) return null;
  const url = new URL(href);
  const id = url.searchParams.get('id');
  if (/\/file\.php$/i.test(url.pathname) && id) url.search = `?id=${encodeURIComponent(id)}`;
  return url.href;
}

/** Parses a viewforum/viewtopic URL; null for any other URL. */
export function parsePageUrl(raw, base) {
  const href = normalizeUrl(raw, base);
  if (!href) return null;
  const url = new URL(href);
  const script = url.pathname.match(PAGE_SCRIPT);
  if (!script) return null;
  const q = url.searchParams;
  return {
    kind: script[1].toLowerCase() === 'viewforum' ? 'forum' : 'topic',
    board: boardUrl(url.origin + url.pathname),
    forumId: toInt(q.get('f')),
    topicId: toInt(q.get('t')),
    start: toInt(q.get('start')) ?? 0,
  };
}

/** Board root (ends with `/`) from a page or directory URL. */
export function boardUrl(raw) {
  const url = new URL(raw);
  let path = url.pathname;
  if (/\.php$/i.test(path)) path = path.slice(0, path.lastIndexOf('/') + 1);
  if (!path.endsWith('/')) path += '/';
  return url.origin + path;
}

export const forumUrl = (board, forumId, start = 0) =>
  `${board}viewforum.php?f=${forumId}${start > 0 ? `&start=${start}` : ''}`;

export const topicUrl = (board, topicId, start = 0) =>
  `${board}viewtopic.php?t=${topicId}${start > 0 ? `&start=${start}` : ''}`;

/** Key that ignores http/https and www differences. */
export const looseKey = (url) => url.replace(/^https?:\/\/(www\.)?/i, '').toLowerCase();

export function toInt(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return /^\d{1,15}$/.test(text) ? Number(text) : null;
}
