// Extraction from prosilver HTML. Pure functions: HTML in, objects out.
import * as cheerio from 'cheerio';
import { normalizeImageUrl, parsePageUrl, toInt } from './urls.js';

const CHALLENGE = /Enable JavaScript and cookies to continue|__cf_chl_|_cf_chl_opt|cf-turnstile|challenges\.cloudflare\.com|\/cdn-cgi\/challenge-platform\//i;
const FORUM_CONTENT = /class\s*=\s*["'][^"']*\b(?:postbody|topictitle)\b/i;

/**
 * Is this a Cloudflare / Turnstile challenge page? A real phpBB page can contain these markers
 * (injected Cloudflare script, link with __cf_chl_tk, quoted text), so actual forum content wins.
 */
export function isChallengeHtml(html) {
  return CHALLENGE.test(html) && !FORUM_CONTENT.test(html);
}

/** The page was read but lacks the expected content (deleted topic, restricted access…). */
export class PageError extends Error {}

function boardMessage($) {
  const text = $('#message p, #message .content, div.error, p.error').first().text().replace(/\s+/g, ' ').trim();
  if (text) return text.slice(0, 200);
  return $('form#login').length ? 'login required' : null;
}

/** start= of the next page, or null. */
function nextStart($, current) {
  const startOf = (el) => {
    const page = parsePageUrl($(el).attr('href') ?? '', current.url);
    return page && page.kind === current.kind && page.start > current.start ? page.start : null;
  };
  for (const el of $('.pagination a[rel~="next"], .pagination .next a, .pagination a.next, link[rel="next"]').toArray()) {
    const start = startOf(el);
    if (start !== null) return start;
  }
  const others = $('.pagination a[href]').toArray().map(startOf).filter((s) => s !== null);
  return others.length ? Math.min(...others) : null;
}

/** @returns {{ topics: {topicId: number}[], nextStart: number|null }} */
export function parseForumPage(html, { url, start = 0 }) {
  const $ = cheerio.load(html);
  const collect = (selector) => {
    const ids = new Set();
    for (const el of $(selector).toArray()) {
      const page = parsePageUrl($(el).attr('href') ?? '', url);
      if (page?.kind === 'topic' && page.topicId !== null) ids.add(page.topicId);
    }
    return [...ids];
  };
  let ids = collect('a.topictitle[href]');
  if (!ids.length) ids = collect('.topiclist a[href*="viewtopic.php"], .forumbg a[href*="viewtopic.php"]');
  if (!ids.length) {
    const message = boardMessage($);
    if (message) throw new PageError(message);
    if (!$('.forum-title, .topiclist, .forumbg, body.section-viewforum').length) throw new PageError('unrecognized viewforum page');
  }
  return { topics: ids.map((topicId) => ({ topicId })), nextStart: nextStart($, { kind: 'forum', url, start }) };
}

/** @returns {{ forumId: number|null, posts: object[], nextStart: number|null }} */
export function parseTopicPage(html, { url, start = 0, onlyFirstPost = true, removeBlockquotes = true, removeSignatures = true }) {
  const $ = cheerio.load(html);
  let nodes = $('.post').filter((_, el) => $(el).find('.content').length > 0).toArray();
  if (!nodes.length) throw new PageError(boardMessage($) ?? 'no post found in the page');
  if (onlyFirstPost) nodes = nodes.slice(0, 1);

  const posts = nodes.map((el, i) => {
    const $post = $(el);
    const $content = $post.find('.content').first();
    const $media = $content.add($post.find('.attachbox'));
    const removed = ['script', 'style', 'noscript', '.notice'];
    if (removeBlockquotes) removed.push('blockquote');
    if (removeSignatures) removed.push('.signature');
    $media.find(removed.join(',')).remove();

    const images = extractImages($, $media, url);
    // Attachment captions ("x.jpg (12 KiB) Viewed 3 times") are not part of the post text.
    $content.find('.attachbox, .inline-attachment, dl.file, dl.thumbnail').remove();
    const text = toText($content[0]);
    return {
      postId: toInt($post.attr('id')?.match(/^p(?:ost)?-?(\d+)$/)?.[1]) ?? toInt($post.attr('data-post-id')),
      author: extractAuthor($post),
      postIndex: start + i,
      ...extractFields(text),
      images,
      text,
    };
  });
  return { forumId: extractForumId($, url), posts, nextStart: nextStart($, { kind: 'topic', url, start }) };
}

function extractAuthor($post) {
  for (const selector of ['.postprofile .username, .postprofile .username-coloured', '.author .username, .author .username-coloured', '.author strong', '.postprofile dt a']) {
    for (const el of $post.find(selector).toArray()) {
      const name = $post.find(el).text().replace(/\s+/g, ' ').trim();
      if (name) return name; // an avatar link is empty: try the next one
    }
  }
  return null;
}

function extractForumId($, url) {
  const $trail = $('.breadcrumbs, .navlinks, #nav-breadcrumbs').first();
  const ids = $trail.find('a[href*="viewforum.php"]').toArray()
    .map((el) => parsePageUrl($(el).attr('href'), url)?.forumId ?? null)
    .filter((id) => id !== null);
  return ids.at(-1) ?? null;
}

// ---------------------------------------------------------------- text

const BLOCK = new Set(['p', 'div', 'li', 'ul', 'ol', 'blockquote', 'pre', 'dl', 'dt', 'dd', 'table', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'section', 'article']);

/** Node text: <br> and blocks become line breaks, source indentation is ignored. */
function toText(root) {
  let out = '';
  const walk = (node, pre) => {
    if (node.type === 'text') {
      out += pre ? node.data : node.data.replace(/\s+/g, ' ');
    } else if (node.name === 'br') {
      out += '\n';
    } else if (node.children) {
      const block = BLOCK.has(node.name);
      if (block) out += '\n';
      for (const child of node.children) walk(child, pre || node.name === 'pre');
      if (block) out += '\n';
    }
  };
  walk(root, false);
  return cleanText(out);
}

export function cleanText(text) {
  return String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b\u200c\u200d\u2060\ufeff]/g, '')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const labelled = (label, stop) =>
  new RegExp(`(?<![\\p{L}\\p{N}_])${label}\\s*:[^\\S\\n]*([^\\n]*?)[^\\S\\n]*(?=(?<![\\p{L}\\p{N}_])${stop}\\s*:|\\n|$)`, 'iu');
const AKA = labelled('AKA', 'Born');
const BORN = labelled('Born', 'AKA');

/** firstLine / aka / born from already cleaned text. */
export function extractFields(text) {
  return {
    firstLine: text.split('\n').find((line) => line) ?? null,
    aka: text.match(AKA)?.[1] || null,
    born: text.match(BORN)?.[1] || null,
  };
}

// ---------------------------------------------------------------- images

const SRC_ATTRS = ['data-src', 'data-original', 'data-lazy-src', 'src'];
const IMAGE_EXT = /\.(?:jpe?g|png|gif|webp|avif|bmp|tiff?)$/i;
const ICON_PATH = /\/(?:smil(?:ies|eys?)|emoji|emoticons?)\/|\/images\/icons\/|\/styles\/[^/]+\/(?:theme|imageset)\/|\/(?:spacer|blank|pixel|transparent|loading|loader)\.(?:gif|png|svg)$|\/icon_[^/]+\.gif$/i;
// "Save complete page" rewrites images to a local folder: the original URL is lost.
const SAVED_ASSET = /^(?:\.\/)?[^/?#:]+(?:_files|_fichiers)\//i;

function extractImages($, $media, baseUrl) {
  const found = new Set();
  const add = (raw) => {
    if (!raw || /^\s*data:/i.test(raw) || SAVED_ASSET.test(raw.trim())) return;
    const url = normalizeImageUrl(raw, baseUrl);
    if (url && !ICON_PATH.test(new URL(url).pathname)) found.add(url);
  };

  for (const el of $media.find('img, a[href]').toArray()) {
    const $el = $(el);
    if (el.name === 'img') {
      if (!isIcon($el)) for (const attr of SRC_ATTRS) add($el.attr(attr));
      continue;
    }
    // Link to an image: attachment (clickable thumbnail or image file name) or direct file.
    const url = normalizeImageUrl($el.attr('href'), baseUrl);
    if (!url) continue;
    const { pathname } = new URL(url);
    const isAttachment = /\/file\.php$/i.test(pathname)
      && ($el.find('img').length > 0 || IMAGE_EXT.test($el.text().trim()));
    if (isAttachment || IMAGE_EXT.test(pathname)) add(url);
  }
  return [...found];
}

function isIcon($img) {
  if (/(?:^|\s)(?:smilies|smiley|emoji|icon)(?:\s|$)/i.test($img.attr('class') ?? '')) return true;
  const width = toInt($img.attr('width'));
  const height = toInt($img.attr('height'));
  return width !== null && height !== null && width <= 32 && height <= 32;
}
