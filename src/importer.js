// Merges JSON exports collected from a real browser.
import { readdir, readFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import path from 'node:path';
import { alignBoard } from './config.js';
import { log, saveTopicPage } from './crawler.js';
import { PageError, cleanText, extractFields, isChallengeHtml, parseTopicPage } from './parser.js';
import { normalizeImageUrl, parsePageUrl, toInt, topicUrl } from './urls.js';

const WRAPPERS = ['posts', 'topics', 'results', 'items', 'records', 'data'];

/** Accepts an array, a single object, a wrapper object ({ results: [...] }) or NDJSON. */
export function parseRecords(content) {
  const text = content.replace(/^\ufeff/, '').trim();
  if (!text) return [];
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return text.split(/\r?\n/).filter((line) => line.trim()).map((line, i) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`neither valid JSON nor NDJSON (line ${i + 1})`);
      }
    });
  }
  if (Array.isArray(value)) return value;
  const wrapper = WRAPPERS.find((key) => Array.isArray(value?.[key]));
  return wrapper ? value[wrapper] : [value];
}

const str = (value) => (value === null || value === undefined ? null : cleanText(value) || null);

/** Converts a browser record to a post, or null if it cannot be identified. */
function toPost(record, page, cfg) {
  const text = str(record.text ?? record.content);
  const derived = text ? extractFields(text) : {};
  const firstLine = str(record.firstLine ?? record.first_line) ?? derived.firstLine ?? null;
  if (page.topicId === null && !firstLine) return null;
  const list = Array.isArray(record.images) ? record.images : [];
  const images = list
    .map((image) => (typeof image === 'string' ? image : image?.url ?? image?.src))
    .filter((raw) => typeof raw === 'string' && !/^\s*data:/i.test(raw))
    .map((raw) => normalizeImageUrl(raw, page.url ?? page.board ?? undefined))
    .filter(Boolean);
  return {
    board: page.board,
    forumId: page.forumId,
    topicId: page.topicId,
    start: page.start,
    url: page.url,
    postId: toInt(String(record.postId ?? record.post_id ?? '').replace(/^p/, '')),
    postIndex: toInt(record.postIndex ?? record.post_index) ?? (cfg.onlyFirstPost ? 0 : null),
    author: str(record.author),
    firstLine,
    aka: str(record.aka) ?? derived.aka ?? null,
    born: str(record.born) ?? derived.born ?? null,
    images,
    text,
  };
}

function locate(record, cfg) {
  const fromUrl = typeof record.url === 'string' ? parsePageUrl(record.url, cfg.baseUrl ?? undefined) : null;
  const topicId = toInt(record.topicId ?? record.topic_id) ?? fromUrl?.topicId ?? null;
  const board = fromUrl ? alignBoard(fromUrl.board, cfg.baseUrl) : cfg.baseUrl;
  const start = toInt(record.start) ?? fromUrl?.start ?? 0;
  return {
    board,
    topicId: board ? topicId : null,
    forumId: toInt(record.forumId ?? record.forum_id) ?? fromUrl?.forumId ?? null,
    start,
    url: topicId !== null && board ? topicUrl(board, topicId, start) : null,
  };
}

export function importRecords(records, { cfg, store }) {
  const stats = { added: 0, merged: 0, skipped: 0 };
  store.transaction(() => {
    for (const record of records) {
      if (record === null || typeof record !== 'object') {
        stats.skipped++;
        continue;
      }
      const page = locate(record, cfg);

      // Raw page { url, html }: same extraction as when crawling.
      if (typeof record.html === 'string') {
        if (page.topicId === null || isChallengeHtml(record.html) || (cfg.onlyFirstPost && page.start > 0)) {
          stats.skipped++;
          continue;
        }
        let parsed;
        try {
          parsed = parseTopicPage(record.html, { url: page.url, start: page.start, onlyFirstPost: cfg.onlyFirstPost, ...cfg.parser });
        } catch (err) {
          if (!(err instanceof PageError)) throw err;
          stats.skipped++;
          continue;
        }
        store.addTopicPage(page);
        const row = { board: page.board, forum_id: page.forumId, topic_id: page.topicId, start: page.start, url: page.url };
        for (const result of saveTopicPage(store, cfg, row, parsed, 'import')) stats[result]++;
        store.markTopicDone(page.board, page.topicId, page.start);
        continue;
      }

      const post = toPost(record, page, cfg);
      if (!post || (cfg.onlyFirstPost && post.postIndex > 0)) {
        stats.skipped++;
        continue;
      }
      stats[store.savePost(post, 'import')]++;
      if (page.topicId !== null) {
        store.addTopicPage({ ...page, start: 0 });
        // A single post does not prove the whole topic is collected, unless only the first one matters.
        if (cfg.onlyFirstPost) store.markTopicDone(page.board, page.topicId);
      }
    }
  });
  return stats;
}

export async function importJson({ cfg, store, paths }) {
  const files = [];
  for (const target of paths.length ? paths : [cfg.transport.importDir]) {
    const abs = path.resolve(target);
    const stat = statSync(abs, { throwIfNoEntry: false });
    if (!stat) throw new Error(`not found: ${abs}`);
    if (!stat.isDirectory()) files.push(abs);
    else for (const name of (await readdir(abs)).sort()) if (/\.(?:json|ndjson|jsonl)$/i.test(name)) files.push(path.join(abs, name));
  }
  const total = { added: 0, merged: 0, skipped: 0, errors: 0 };
  for (const file of files) {
    try {
      const stats = importRecords(parseRecords(await readFile(file, 'utf8')), { cfg, store });
      for (const key of Object.keys(stats)) total[key] += stats[key];
      log(`${path.basename(file)}: ${stats.added} added, ${stats.merged} merged, ${stats.skipped} skipped`);
    } catch (err) {
      total.errors++;
      log(`${path.basename(file)}: error, file skipped (${err.message})`);
    }
  }
  return { ...total, files: files.length };
}
