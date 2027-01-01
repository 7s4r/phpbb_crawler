// Page access. Each transport exposes: network, seeds(), get(page, signal) → HTML.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { alignBoard } from './config.js';
import { isChallengeHtml } from './parser.js';
import { forumUrl, looseKey, parsePageUrl, topicUrl } from './urls.js';

/** Cloudflare challenge / rate limiting: no retry, stop. */
export class ChallengeError extends Error {}
/** Transient error (network, timeout, 5xx). */
export class RetryableError extends Error {
  constructor(message, retryAfterMs = 0) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}
/** Permanent error for this URL (404…). */
export class PermanentError extends Error {}
/** Page missing from the local folder: it stays pending. */
export class MissingError extends Error {}

export function createTransport(cfg) {
  if (cfg.transport.mode === 'fetch') return new FetchTransport(cfg);
  if (cfg.transport.mode === 'html-dir') return new HtmlDirTransport(cfg);
  return null; // browser-import: nothing to download
}

/** Shared GET for pages and images. Cookies and headers are only sent to the baseUrl origin. */
export async function request(url, cfg, signal, accept) {
  const { userAgent, headers, cookies, timeoutMs } = cfg.transport;
  const own = cfg.baseUrl && new URL(url).origin === new URL(cfg.baseUrl).origin;
  const timeout = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetch(url, {
      headers: { 'user-agent': userAgent, accept, ...(own ? headers : {}), ...(own && cookies ? { cookie: cookies } : {}) },
      signal: AbortSignal.any([signal, timeout]),
    });
    const { status } = response;
    if (response.ok) return response;
    const body = await response.text();
    if (status === 403 || status === 429 || response.headers.get('cf-mitigated') === 'challenge' || isChallengeHtml(body)) {
      throw new ChallengeError(`HTTP ${status}`);
    }
    if (status >= 500 || status === 408) {
      const seconds = Number(response.headers.get('retry-after'));
      throw new RetryableError(`HTTP ${status}`, seconds > 0 ? seconds * 1000 : 0);
    }
    throw new PermanentError(`HTTP ${status}`);
  } catch (err) {
    throw networkError(err, signal, timeout);
  }
}

export function networkError(err, signal, timeout) {
  if (signal.aborted) return signal.reason;
  if (err instanceof ChallengeError || err instanceof RetryableError || err instanceof PermanentError) return err;
  if (timeout?.aborted || err.name === 'TimeoutError') return new RetryableError('timed out');
  return new RetryableError(err.cause?.code ?? err.cause?.message ?? err.message);
}

class FetchTransport {
  network = true;

  constructor(cfg) {
    this.cfg = cfg;
  }

  async seeds() {
    return [];
  }

  async get(page, signal) {
    const response = await request(page.url, this.cfg, signal, 'text/html,application/xhtml+xml');
    let html;
    try {
      html = await response.text();
    } catch (err) {
      throw networkError(err, signal);
    }
    if (response.headers.get('cf-mitigated') === 'challenge' || isChallengeHtml(html)) throw new ChallengeError('Cloudflare / Turnstile challenge');
    return html;
  }
}

class HtmlDirTransport {
  network = false;
  #index = null;

  constructor(cfg) {
    this.cfg = cfg;
  }

  async #load() {
    if (this.#index) return this.#index;
    const dir = this.cfg.transport.htmlDir;
    let entries;
    try {
      entries = await readdir(dir, { recursive: true });
    } catch (err) {
      throw new Error(`cannot read HTML folder: ${dir} (${err.code})`);
    }
    this.#index = new Map();
    this.unknown = [];
    for (const name of entries.filter((n) => /\.x?html?$/i.test(n)).sort()) {
      const file = path.join(dir, name);
      const page = identifyPage(await readFile(file, 'utf8'), path.basename(name), this.cfg.baseUrl);
      if (!page) {
        this.unknown.push(name);
        continue;
      }
      page.board = alignBoard(page.board, this.cfg.baseUrl);
      const url = page.kind === 'forum' ? forumUrl(page.board, page.forumId, page.start) : topicUrl(page.board, page.topicId, page.start);
      const key = looseKey(url);
      if (!this.#index.has(key)) this.#index.set(key, { file, page });
    }
    return this.#index;
  }

  /** Topics found in the folder: lets a batch of viewtopic pages be processed without running discover. */
  async seeds() {
    return [...(await this.#load()).values()].map(({ page }) => page).filter((page) => page.kind === 'topic');
  }

  async get(page) {
    const entry = (await this.#load()).get(looseKey(page.url));
    if (!entry) throw new MissingError('missing from the HTML folder');
    const html = await readFile(entry.file, 'utf8');
    if (isChallengeHtml(html)) throw new ChallengeError(`Cloudflare challenge saved in ${path.basename(entry.file)}`);
    return html;
  }
}

/** Recovers the URL of a saved page: browser comment, canonical link, title, then file name. */
export function identifyPage(html, fileName, baseUrl) {
  const canonical = html.match(/<link\b[^>]*\brel=["']?canonical\b[^>]*>/i)?.[0].match(/\bhref=["']([^"']+)["']/i)?.[1];
  const candidates = [
    html.match(/<!--\s*saved from url=\(\d+\)(\S+)/i)?.[1],
    html.slice(0, 2000).match(/<!--[^>]*?\burl:\s*(https?:\/\/\S+)/i)?.[1], // SingleFile extension
    canonical,
    html.match(/<h2\b[^>]*>\s*<a\b[^>]*\bhref=["']([^"']*view(?:topic|forum)\.php[^"']*)["']/i)?.[1],
  ];
  for (const raw of candidates) {
    const page = raw && parsePageUrl(raw.replace(/&amp;/g, '&'), baseUrl ?? undefined);
    if (page && (page.kind === 'forum' ? page.forumId : page.topicId) !== null) return page;
  }
  // viewtopic.php?t=12&start=25.html, viewtopic_t-12.html, topic-12.html, forum_3_start_50.html…
  const name = fileName.match(/(?:view)?(topic|forum)(?:\.php)?[^a-z0-9]*(?:f[=_-]?\d+[^a-z0-9]+)?(?:[tf][=_-]?)?(\d+)(?:.*?start[=_-]?(\d+))?/i);
  if (!name || !baseUrl) return null;
  const kind = name[1].toLowerCase();
  const id = Number(name[2]);
  return { kind, board: baseUrl, forumId: kind === 'forum' ? id : null, topicId: kind === 'topic' ? id : null, start: Number(name[3] ?? 0) };
}
