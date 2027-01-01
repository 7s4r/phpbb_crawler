// Work queues: topic discovery, crawling, images. Rate limiting, retries, clean stop.
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { selectPosts } from './filters.js';
import { PageError, parseForumPage, parseTopicPage } from './parser.js';
import { ChallengeError, MissingError, PermanentError, RetryableError, networkError, request } from './transport.js';

export const log = (message) => process.stderr.write(`${message}\n`);

/** Spaces request starts by a random delay, across all workers. */
export function createGate({ minDelayMs, maxDelayMs }) {
  let nextAt = 0;
  return async (signal) => {
    signal.throwIfAborted();
    const at = Math.max(Date.now(), nextAt);
    nextAt = at + minDelayMs + Math.random() * (maxDelayMs - minDelayMs);
    await delay(at - Date.now(), undefined, { signal });
  };
}

export function backoffMs(attempt, { baseMs, factor, maxMs }, retryAfterMs = 0) {
  const ceiling = Math.min(maxMs, baseMs * factor ** attempt);
  return Math.min(maxMs, Math.max(retryAfterMs, ceiling * (0.5 + Math.random() / 2)));
}

/** Runs fn with rate limiting and retries. Non-transient errors propagate as is. */
async function withRetries(fn, { gate, rateLimit, signal, onAttempt }) {
  for (let attempt = 0; ; attempt++) {
    await gate(signal);
    onAttempt();
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof RetryableError) || attempt >= rateLimit.maxRetries) throw err;
      const wait = backoffMs(attempt, rateLimit.backoff, err.retryAfterMs);
      log(`  retry ${attempt + 1}/${rateLimit.maxRetries} in ${formatDuration(wait)} (${err.message})`);
      await delay(wait, undefined, { signal });
    }
  }
}

/** Runs `handle` on tasks from `next()` with N workers, until exhausted or stopped. */
async function drain({ next, handle, concurrency, signal }) {
  const active = new Set();
  let fatal = null;
  while (true) {
    while (!fatal && !signal.aborted && active.size < concurrency) {
      const task = next();
      if (!task) break;
      const job = handle(task)
        .catch((err) => { fatal ??= err; })
        .finally(() => active.delete(job));
      active.add(job);
    }
    // A page in progress can add more (pagination): only exit once everything is done.
    if (!active.size) break;
    await Promise.race(active);
  }
  if (fatal) throw fatal;
}

function createProgress(label, counts, intervalMs = 5000) {
  const startedAt = Date.now();
  let processed = 0;
  let printedAt = startedAt;
  const line = () => {
    const c = counts();
    const minutes = (Date.now() - startedAt) / 60_000;
    const rate = processed / minutes;
    const eta = c.pending && processed ? ` | ETA ~${formatDuration((c.pending / rate) * 60_000)}` : '';
    return `[${label}] pending=${c.pending} done=${c.done} challenged=${c.challenged} failed=${c.failed}`
      + `${processed ? ` | ${rate.toFixed(1)}/min` : ''}${eta}`;
  };
  return {
    tick() {
      processed++;
      if (Date.now() - printedAt < intervalMs) return;
      printedAt = Date.now();
      log(line());
    },
    end: () => log(line()),
  };
}

export function formatDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}min${String(s % 60).padStart(2, '0')}`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
}

/**
 * Processes pending pages of a kind (`forum` or `topic`).
 * @returns {Promise<{ outcome: 'complete'|'challenged'|'interrupted', missing: number }>}
 */
async function runPages({ kind, label, cfg, store, transport, signal, limit = Infinity, onHtml }) {
  const challenge = new AbortController();
  const stop = AbortSignal.any([signal, challenge.signal]);
  const gate = transport.network ? createGate(cfg.rateLimit) : async (s) => s.throwIfAborted();
  const progress = createProgress(label, () => store.counts(kind));
  let cursor = 0;
  let taken = 0;
  let missing = 0;

  const next = () => {
    if (taken >= limit) return null;
    const page = store.nextPage(kind, cursor);
    if (page) {
      cursor = page.id;
      taken++;
    }
    return page;
  };

  // A page that crashes parsing (absurdly nested HTML…) must not block the queue.
  const parse = (page, html) => {
    try {
      return onHtml(page, html);
    } catch (err) {
      throw err instanceof PageError ? err : new PageError(`parsing failed: ${err.message}`);
    }
  };

  const handle = async (page) => {
    let attempts = 0;
    try {
      const html = await withRetries(() => transport.get(page, stop), { gate, rateLimit: cfg.rateLimit, signal: stop, onAttempt: () => attempts++ });
      const save = parse(page, html);
      store.transaction(() => {
        save();
        store.markPage(page.id, 'done', { attempts });
      });
    } catch (err) {
      if (stop.aborted && !(err instanceof ChallengeError)) return; // stays pending, resumed later
      if (err instanceof MissingError) {
        missing++;
        return;
      }
      if (err instanceof ChallengeError) {
        store.markPage(page.id, 'challenged', { error: err.message, attempts });
        log(`  challenge: ${page.url} (${err.message})`);
        if (transport.network) challenge.abort(); // locally, one bad file does not block the others
      } else if (err instanceof PageError || err instanceof PermanentError || err instanceof RetryableError) {
        store.markPage(page.id, 'failed', { error: err.message, attempts });
        log(`  failed: ${page.url} (${err.message})`);
      } else {
        throw err; // bug or full disk: do not mislabel the page
      }
    }
    progress.tick();
  };

  await drain({ next, handle, concurrency: cfg.rateLimit.concurrency, signal: stop });
  progress.end();
  const outcome = signal.aborted ? 'interrupted' : challenge.signal.aborted ? 'challenged' : 'complete';
  return { outcome, missing };
}

export async function discover({ cfg, store, transport, signal, restart = false }) {
  // Reading locally is free: always restart from the first page.
  store.prepareForums(cfg.forums, { restart: restart || !transport.network });
  const specs = new Map(cfg.forums.map((f) => [`${f.board}|${f.forumId}`, f]));
  let added = 0;

  const result = await runPages({
    kind: 'forum', label: 'discover', cfg, store, transport, signal,
    onHtml(page, html) {
      const { topics, nextStart } = parseForumPage(html, page);
      const { maxPages } = specs.get(`${page.board}|${page.forum_id}`);
      return () => {
        for (const { topicId } of topics) {
          if (store.addTopicPage({ board: page.board, topicId, forumId: page.forum_id })) added++;
        }
        if (nextStart !== null && (maxPages === null || page.depth + 1 < maxPages)) {
          store.addForumPage({ board: page.board, forumId: page.forum_id, start: nextStart, depth: page.depth + 1 });
        }
      };
    },
  });
  return { ...result, added };
}

export async function crawl({ cfg, store, transport, signal, limit, requeue = [] }) {
  if (requeue.length) log(`${store.requeue('topic', requeue)} page(s) requeued`);
  const seeds = await transport.seeds();
  store.transaction(() => {
    if (cfg.onlyFirstPost) store.dropFollowingPages(); // queue left over from a run with onlyFirstPost: false
    for (const page of seeds) if (!cfg.onlyFirstPost || page.start === 0) store.addTopicPage(page);
  });
  if (transport.unknown?.length) log(`${transport.unknown.length} HTML file(s) without an identifiable URL, skipped: ${transport.unknown.slice(0, 5).join(', ')}`);

  return runPages({
    kind: 'topic', label: 'crawl', cfg, store, transport, signal, limit,
    onHtml(page, html) {
      const parsed = parseTopicPage(html, { url: page.url, start: page.start, onlyFirstPost: cfg.onlyFirstPost, ...cfg.parser });
      return () => saveTopicPage(store, cfg, page, parsed, 'crawl');
    },
  });
}

/** Saves the posts of a topic page (and queues the next page if all posts are wanted). */
export function saveTopicPage(store, cfg, page, parsed, source) {
  const forumId = parsed.forumId ?? page.forum_id ?? null;
  const results = parsed.posts.map((post) => store.savePost({
    board: page.board, forumId, topicId: page.topic_id, start: page.start, url: page.url, ...post,
  }, source));
  if (!cfg.onlyFirstPost && parsed.nextStart !== null) {
    store.addTopicPage({ board: page.board, topicId: page.topic_id, forumId, start: parsed.nextStart });
  }
  return results;
}

// ---------------------------------------------------------------- images

const EXTENSIONS = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/bmp': 'bmp', 'image/tiff': 'tif' };

/** Second worker: downloads the images of posts kept by the filters. */
export async function downloadImages({ cfg, store, signal, requeue = [] }) {
  const dir = path.join(cfg.storageDir, 'images');
  await mkdir(dir, { recursive: true });
  store.requeueImages(requeue);
  store.transaction(() => {
    for (const post of selectPosts(store.posts(), cfg)) for (const url of post.images) store.addImage(url);
  });

  const gate = createGate(cfg.rateLimit);
  const progress = createProgress('images', () => store.counts('image'));
  const blocked = new Set(); // hosts that answered with a challenge: no further requests to them
  let cursor = 0;

  const next = () => {
    for (let image; (image = store.nextImage(cursor)); ) {
      cursor = image.id;
      if (!blocked.has(new URL(image.url).host)) return image;
    }
    return null;
  };

  const handle = async (image) => {
    const { host } = new URL(image.url);
    let attempts = 0;
    try {
      const file = await withRetries(() => {
        if (blocked.has(host)) throw new MissingError('host on hold');
        return saveImage(image.url, dir, cfg, signal);
      }, { gate, rateLimit: cfg.rateLimit, signal, onAttempt: () => attempts++ });
      store.markImage(image.id, 'done', { file, attempts });
    } catch (err) {
      if ((signal.aborted && !(err instanceof ChallengeError)) || err instanceof MissingError) return;
      if (err instanceof ChallengeError) {
        blocked.add(host);
        store.markImage(image.id, 'challenged', { error: err.message, attempts });
        log(`  challenge: ${host} put on hold (${err.message})`);
      } else if (err instanceof PermanentError || err instanceof RetryableError) {
        store.markImage(image.id, 'failed', { error: err.message, attempts });
      } else {
        throw err;
      }
    }
    progress.tick();
  };

  await drain({ next, handle, concurrency: cfg.rateLimit.concurrency, signal });
  progress.end();
  return { outcome: signal.aborted ? 'interrupted' : blocked.size ? 'challenged' : 'complete' };
}

async function saveImage(url, dir, cfg, signal) {
  const response = await request(url, cfg, signal, 'image/*');
  const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!EXTENSIONS[type]) {
    await response.body?.cancel();
    if (response.headers.get('cf-mitigated') === 'challenge') throw new ChallengeError('Cloudflare challenge');
    throw new PermanentError(`unexpected type: ${type || 'unknown'}`);
  }
  const name = `${createHash('sha1').update(url).digest('hex')}.${EXTENSIONS[type]}`;
  const partial = path.join(dir, `${name}.part`);
  const out = createWriteStream(partial);
  try {
    // The timeout set in request() also covers reading the body.
    await pipeline(Readable.fromWeb(response.body), out, { signal });
  } catch (err) {
    await rm(partial, { force: true });
    if (['ENOSPC', 'EACCES', 'EROFS', 'EDQUOT'].includes(err.code)) throw err;
    throw networkError(err, signal);
  }
  await rename(partial, path.join(dir, name));
  return name;
}
